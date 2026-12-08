package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"sync"
	"time"
)

const (
	telemetryAPIVersion = "2022-07-01"

	// The version AWS recommends for new extensions; it is also the only one Managed Instances accept.
	telemetrySchemaVersion = "2025-01-29"

	// Lambda reserves 9001, and 9009 is the records receiver.
	telemetryListenAddr = "0.0.0.0:9010"

	// Lambda only delivers to this name, not to loopback. The sandbox has no inbound network path, so
	// the wildcard bind above is not reachable from outside it.
	telemetryDestinationHost = "sandbox.localdomain"

	// The API minimum: runtimeDone is held in Lambda's buffer up to this long, and the wait sits on it.
	telemetryBufferTimeoutMs = 25

	runtimeDoneEventType = "platform.runtimeDone"
	initReportEventType  = "platform.initReport"

	// platform.start reaches a live subscriber within the buffering timeout, so this much silence means
	// the destination is unreachable; waiting on it would bill up to the function timeout per invoke.
	defaultTelemetryProbeWindow = 3 * time.Second

	// 2 * the subscribed maxBytes (256 KiB) + metadata is the documented worst-case payload.
	maxTelemetryBodyBytes = 1024 * 1024

	// A runtimeDone nobody waits for (a shed or already-flushed invocation) is never consumed, so the
	// set is bounded; ids are removed on use, and overflow just forgets old ones whose waits are long over.
	maxTrackedRuntimeDones = 64
)

// runtimeDones records which invocations the runtime has finished, as reported by the Telemetry API.
type runtimeDones struct {
	mu   sync.Mutex
	done map[string]struct{}
	// live: some telemetry has arrived, so a silent wait is a slow handler rather than a dead channel.
	live bool
	// silent: a wait gave up on a channel that never delivered anything; later waits skip the hold.
	silent bool

	// wake is an edge notification (depth 1), never a queue: waiters re-read the state after it.
	wake chan struct{}
}

func newRuntimeDones() *runtimeDones {
	return &runtimeDones{done: make(map[string]struct{}), wake: make(chan struct{}, 1)}
}

func (r *runtimeDones) notify() {
	select {
	case r.wake <- struct{}{}:
	default:
	}
}

// markLive records that the subscription works and clears a silent verdict, so a subscription that
// comes good later is held on again.
func (r *runtimeDones) markLive() {
	r.mu.Lock()
	r.live = true
	r.silent = false
	r.mu.Unlock()

	r.notify()
}

func (r *runtimeDones) add(requestID string) {
	r.mu.Lock()

	if len(r.done) >= maxTrackedRuntimeDones {
		r.done = make(map[string]struct{})
	}

	r.done[requestID] = struct{}{}
	r.mu.Unlock()

	r.notify()
}

// take consumes the id, so a repeat of the same requestId cannot release a later wait.
func (r *runtimeDones) take(requestID string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()

	_, ok := r.done[requestID]
	delete(r.done, requestID)

	return ok
}

func (r *runtimeDones) isLive() bool {
	r.mu.Lock()
	defer r.mu.Unlock()

	return r.live
}

func (r *runtimeDones) isSilent() bool {
	r.mu.Lock()
	defer r.mu.Unlock()

	return r.silent
}

// markSilent returns true on the transition, so the caller reports it once.
func (r *runtimeDones) markSilent() bool {
	r.mu.Lock()
	defer r.mu.Unlock()

	changed := !r.silent
	r.silent = true

	return changed
}

// waitForRuntimeDone blocks until the runtime reports this invocation finished, and reports whether
// it did. Bounded always: by the invocation's own deadline (less the flush reserve), and by the probe
// window while the channel has delivered nothing — a billed hold must never depend on a channel that
// is not working.
func waitForRuntimeDone(ctx context.Context, dones *runtimeDones, buf *buffer, cfg config, event lifecycleEvent) bool {
	// Before the take below, so a late POST from an earlier invocation cannot start this one's grace.
	buf.clearHandover()

	// runtimeDone may beat INVOKE to this goroutine, and the wake that announced it is already spent.
	if dones.take(event.RequestID) {
		return true
	}

	// Without an id nothing can match; without a deadline nothing bounds the hold.
	budget := deadlineBudget(cfg, event, time.Now())
	if event.RequestID == "" || budget <= 0 || dones.isSilent() {
		return false
	}

	timer := time.NewTimer(budget)
	defer timer.Stop()

	var probe <-chan time.Time

	if !dones.isLive() {
		probeTimer := time.NewTimer(min(cfg.telemetryProbeWindow, budget))
		defer probeTimer.Stop()

		probe = probeTimer.C
	}

	// Armed (and re-armed) by each handover; nil until the first, so a slow handler is never cut short.
	var grace <-chan time.Time

	var graceTimer *time.Timer

	defer func() {
		if graceTimer != nil {
			graceTimer.Stop()
		}
	}()

	for {
		select {
		case <-buf.handedOver:
			if cfg.handoverGrace <= 0 {
				continue
			}

			if graceTimer != nil {
				graceTimer.Stop()
			}

			graceTimer = time.NewTimer(cfg.handoverGrace)
			grace = graceTimer.C
		case <-grace:
			logf("no runtimeDone for %s within %s of its last handover — flushing without it", event.RequestID, cfg.handoverGrace)

			return false
		case <-dones.wake:
			if dones.take(event.RequestID) {
				return true
			}

			if dones.isLive() {
				probe = nil
			}
		case <-probe:
			if dones.isLive() {
				probe = nil

				continue
			}

			if dones.markSilent() {
				logf("the Telemetry API delivered nothing in %s — flushing without waiting on runtimeDone", cfg.telemetryProbeWindow)
				buf.markDegraded("telemetry-silent")
			}

			return false
		case <-timer.C:
			logf("no runtimeDone for %s before the invocation's deadline — flushing anyway", event.RequestID)

			return false
		case <-ctx.Done():
			return false
		}
	}
}

// startTelemetry subscribes to platform events and returns what the loop waits on, or nil when it
// cannot: the extension then flushes on the next INVOKE/SHUTDOWN and reports itself degraded, since
// a handler's last records would otherwise wait for a thaw that may never come.
func startTelemetry(ctx context.Context, client *extensionsClient, id string, cfg config, buf *buffer) *runtimeDones {
	dones, err := subscribe(ctx, client, id, cfg, buf.emitInitReport)
	if err != nil {
		logf("telemetry subscription failed (%v) — flushing on the next event instead of on runtimeDone", err)
		buf.markDegraded("telemetry-unavailable")

		return nil
	}

	return dones
}

// subscribe binds the listener, then subscribes: Lambda requires the destination to exist first.
func subscribe(ctx context.Context, client *extensionsClient, id string, cfg config, onInitReport func(initReport)) (*runtimeDones, error) {
	listener, err := net.Listen("tcp", cfg.telemetryListen)
	if err != nil {
		return nil, fmt.Errorf("bind %s: %w", cfg.telemetryListen, err)
	}

	tcpAddr, ok := listener.Addr().(*net.TCPAddr)
	if !ok {
		_ = listener.Close()

		return nil, errors.New("telemetry listener is not TCP")
	}

	dones := newRuntimeDones()
	destination := fmt.Sprintf("http://%s:%d/", telemetryDestinationHost, tcpAddr.Port)

	go serveTelemetry(listener, dones, onInitReport)

	if err := client.subscribeTelemetry(ctx, id, destination); err != nil {
		_ = listener.Close()

		return nil, err
	}

	logf("telemetry subscribed, listening on %s", listener.Addr())

	return dones, nil
}

// subscribeTelemetry asks for platform events only: runtimeDone is all this needs, and function and
// extension logs would add volume (and, for extension logs, a feedback loop with logf).
func (c *extensionsClient) subscribeTelemetry(ctx context.Context, id, destination string) error {
	body, err := json.Marshal(map[string]any{
		"schemaVersion": telemetrySchemaVersion,
		"types":         []string{"platform"},
		"buffering": map[string]int{
			"maxItems":  1000,
			"maxBytes":  256 * 1024,
			"timeoutMs": telemetryBufferTimeoutMs,
		},
		"destination": map[string]string{"protocol": "HTTP", "URI": destination},
	})
	if err != nil {
		return err
	}

	subscribeCtx, cancel := context.WithTimeout(ctx, registerTimeout)
	defer cancel()

	url := fmt.Sprintf("http://%s/%s/telemetry", c.runtimeAPI, telemetryAPIVersion)

	req, err := http.NewRequestWithContext(subscribeCtx, http.MethodPut, url, bytes.NewReader(body))
	if err != nil {
		return err
	}

	req.Header.Set(extensionIDHeader, id)
	req.Header.Set("Content-Type", "application/json")

	resp, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer func() { _ = resp.Body.Close() }()

	_, _ = io.Copy(io.Discard, resp.Body)

	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("subscribe returned %d", resp.StatusCode)
	}

	return nil
}

type telemetryEvent struct {
	Type   string          `json:"type"`
	Record json.RawMessage `json:"record"`
}

// initReport is the platform.initReport record: one per Init, delivered once it has finished, so it
// reaches this subscriber during the first invocation.
type initReport struct {
	InitializationType string `json:"initializationType"`
	Phase              string `json:"phase"`
	Status             string `json:"status"`
	ErrorType          string `json:"errorType"`
	Metrics            struct {
		DurationMs float64 `json:"durationMs"`
	} `json:"metrics"`
}

// serveTelemetry receives the Telemetry API's batches. It never logs per event: logging here is how
// an extension-log subscription turns into an infinite loop.
func serveTelemetry(listener net.Listener, dones *runtimeDones, onInitReport func(initReport)) {
	mux := http.NewServeMux()

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				logf("PANIC contained in telemetry receiver: %v", rec)
				w.WriteHeader(http.StatusInternalServerError)
			}
		}()

		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)

			return
		}

		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxTelemetryBodyBytes))
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)

			return
		}

		// Any delivery proves the channel, even one this cannot parse.
		dones.markLive()

		var events []telemetryEvent
		if json.Unmarshal(body, &events) == nil {
			for _, event := range events {
				switch event.Type {
				case runtimeDoneEventType:
					var record struct {
						RequestID string `json:"requestId"`
					}

					if json.Unmarshal(event.Record, &record) == nil && record.RequestID != "" {
						dones.add(record.RequestID)
					}
				case initReportEventType:
					var record initReport

					if json.Unmarshal(event.Record, &record) == nil && record.Metrics.DurationMs > 0 {
						onInitReport(record)
					}
				}
			}
		}

		w.WriteHeader(http.StatusOK)
	})

	server := &http.Server{Handler: mux, ReadHeaderTimeout: 2 * time.Second, ReadTimeout: 5 * time.Second}

	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		logf("telemetry receiver stopped: %v", err)
	}
}
