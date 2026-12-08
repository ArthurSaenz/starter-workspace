// Command observability-extension is the first-party Lambda extension that ships telemetry to
// Firehose after the handler has already returned, so a slow sink never adds request latency.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

const (
	// listenAddrEnv overrides the loopback address the SDK posts to.
	listenAddrEnv = "OBS_EXTENSION_LISTEN"

	// defaultListenAddr is loopback-only: must never be reachable from outside the sandbox.
	defaultListenAddr = "127.0.0.1:9009"

	// registerTimeout bounds the Extensions API handshake, retries included.
	registerTimeout = 5 * time.Second

	maxRegisterAttempts = 3
	registerRetryDelay  = 100 * time.Millisecond

	// maxNextBackoffShift caps the /next retry ladder at base<<5, ~6s on the default 200ms.
	maxNextBackoffShift = 5

	// An invocation reserves at most 1/flushBudgetDivisor of its time for the flush and
	// 1/holdMarginDivisor for the margin. At the fixed 2s + 0.5s, a function with a timeout of 3s or
	// less flushed before its handler had handed anything over; 10s and up keeps the fixed values.
	flushBudgetDivisor = 4
	holdMarginDivisor  = 10
)

// exitProcess is a variable only so a test can observe the exit code.
var exitProcess = os.Exit

// containMainPanic exits non-zero on a panic in main. Staying alive helps no state: Lambda fails Init
// while a launched extension has not registered (an Init timeout, then every invoke runs to the function
// timeout), and after registration it ends no invocation until the extension calls /next again. Exiting
// is the fastest and clearest failure — Extension.Crash in ~0.5s; measured on arthur 2026-10-14.
func containMainPanic(r any) {
	logf("PANIC in main: %v — exiting", r)
	exitProcess(1)
}

func main() {
	defer func() {
		if r := recover(); r != nil {
			containMainPanic(r)
		}
	}()

	// Must match the executable's filename under /opt/extensions/, or Lambda rejects registration.
	name := filepath.Base(os.Args[0])

	addr := os.Getenv(listenAddrEnv)
	if addr == "" {
		addr = defaultListenAddr
	}

	cfg := loadConfig()
	obsSink := newSink(cfg)
	buf := newBuffer(cfg, obsSink)

	// Warm the connection during Init so the first delivery doesn't pay for DNS/TLS/credentials. Off the
	// critical path: Init waits on register, and an unreachable Firehose would add warmTimeout to every cold start.
	go obsSink.warm()

	// Bind before registering: binding first guarantees the very first invocation's POST cannot be
	// refused, since Lambda holds the function until every extension has registered.
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		logf("could not bind %s (%v) — continuing without a receiver; telemetry will be dropped by the SDK", addr, err)
		buf.markDegraded("bind-failed")
	} else {
		go serve(listener, buf, cfg)
		logf("listening on %s", addr)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()

	client := newExtensionsClient()

	id, identity, err := registerWithRetry(ctx, client, name)
	if err != nil {
		// The function cannot run past this either way (see containMainPanic); exiting fails it fast and by
		// name. The publish smoke (Makefile) keeps such a layer out of SSM.
		logf("register failed (%v) — exiting; Lambda fails Init for an extension that never registers", err)
		exitProcess(1)

		return
	}

	// The register response is the only place the account id exists in the sandbox.
	buf.setIdentity(identity.FunctionVersion, identity.AccountID)

	logf("registered as %q (id=%s, version=%q, account=%q)", name, id, identity.FunctionVersion, identity.AccountID)

	dones := startTelemetry(ctx, client, id, cfg, buf)

	// No periodic flush: a frozen sandbox runs no timers, so delivery is lifecycle-driven (see run).
	// A ticker would realistically only fire on the thaw before spindown, competing with SHUTDOWN's
	// shared ~2s SIGKILL budget for a cold Firehose call — do not add a "safety net" one.
	run(ctx, client, id, buf, dones, cfg)
}

// registerWithRetry retries a failed handshake within registerTimeout in total: Init cannot complete
// while a launched extension has not registered, so a transient refusal must not become a dead function.
func registerWithRetry(ctx context.Context, client *extensionsClient, name string) (string, registerResponse, error) {
	budgetCtx, cancel := context.WithTimeout(ctx, registerTimeout)
	defer cancel()

	var lastErr error

	for attempt := range maxRegisterAttempts {
		if attempt > 0 {
			sleepCtx(budgetCtx, registerRetryDelay<<(attempt-1))
		}

		if budgetCtx.Err() != nil {
			break
		}

		id, identity, err := client.register(budgetCtx, name)
		if err == nil {
			return id, identity, nil
		}

		lastErr = err
		logf("register attempt %d/%d failed: %v", attempt+1, maxRegisterAttempts, err)
	}

	if lastErr == nil {
		lastErr = budgetCtx.Err()
	}

	return "", registerResponse{}, lastErr
}

// run is the Extensions API event loop. A nil dones means the Telemetry API is unavailable, so the
// loop never holds.
func run(ctx context.Context, client *extensionsClient, id string, buf *buffer, dones *runtimeDones, cfg config) {
	nextFailures := 0

	for {
		select {
		case <-ctx.Done():
			buf.flushWithin(cfg.shutdownBudget, "signal")

			return
		default:
		}

		event, err := client.next(ctx, id)
		if err != nil {
			if errors.Is(err, context.Canceled) {
				buf.flushWithin(cfg.shutdownBudget, "cancelled")

				return
			}

			nextFailures++

			// Never give up on /next: Lambda ends an invocation only once every registered extension has
			// called it, so leaving the lifecycle would hold each later invocation to its timeout.
			logf("next failed (%d consecutive): %v", nextFailures, err)
			// Interruptible sleep, so backoff doesn't swallow SIGTERM.
			sleepCtx(ctx, nextBackoff(cfg.nextRetryDelay, nextFailures))

			continue
		}

		nextFailures = 0

		switch event.EventType {
		case "SHUTDOWN":
			// Best-effort only (~2s, not guaranteed to run). The last invocation's runtimeDone may
			// never arrive, so nothing waits for it: whatever was handed over is flushed now.
			buf.flushWithin(clampToDeadline(cfg.shutdownBudget, cfg, event, time.Now()), "shutdown")
			logf("shutdown (%s)", event.ShutdownReason)

			return
		default:
			// INVOKE fires at the START of the invocation. The handler hands its records over before it
			// returns, so they are all buffered by runtimeDone: flush then, and only then ask for the next event.
			invokeCfg := scaleToDeadline(cfg, event, time.Now())

			if dones != nil {
				waitForRuntimeDone(ctx, dones, buf, invokeCfg, event)
			}

			// Re-clamp against the current time: the wait above may have just spent seconds of budget.
			buf.flushWithin(clampToDeadline(invokeCfg.flushBudget, invokeCfg, event, time.Now()), "invoke")
		}
	}
}

// clampToDeadline caps a budget so spending it in full cannot run past the event's own deadline,
// keeping holdMargin in hand. A zero deadline means none was known, so it falls back to budget.
func clampToDeadline(budget time.Duration, cfg config, event lifecycleEvent, now time.Time) time.Duration {
	remaining := event.deadline(now)
	if remaining <= 0 {
		return budget
	}

	if usable := remaining - cfg.holdMargin; usable < budget {
		return usable
	}

	return budget
}

// scaleToDeadline shrinks the flush budget and hold margin to the invocation's own length. Read at
// INVOKE, which fires as the invocation starts, so what remains is close to the whole function timeout.
func scaleToDeadline(cfg config, event lifecycleEvent, now time.Time) config {
	remaining := event.deadline(now)
	if remaining <= 0 {
		return cfg
	}

	cfg.flushBudget = min(cfg.flushBudget, remaining/flushBudgetDivisor)
	cfg.holdMargin = min(cfg.holdMargin, remaining/holdMarginDivisor)

	return cfg
}

// nextBackoff grows the retry delay so a permanent rejection stops spinning, capped so a transient
// failure costs at most one invocation's worth of delay.
func nextBackoff(base time.Duration, failures int) time.Duration {
	shift := failures - 1
	if shift < 0 {
		shift = 0
	}

	if shift > maxNextBackoffShift {
		shift = maxNextBackoffShift
	}

	return base << shift
}

// sleepCtx waits, but gives up as soon as the context is done.
func sleepCtx(ctx context.Context, d time.Duration) {
	timer := time.NewTimer(d)
	defer timer.Stop()

	select {
	case <-ctx.Done():
	case <-timer.C:
	}
}

// deadlineBudget is the time left before the deadline minus the margin and the flush's reserve, or
// -1 when no deadline was known.
func deadlineBudget(cfg config, event lifecycleEvent, now time.Time) time.Duration {
	remaining := event.deadline(now)
	if remaining <= 0 {
		return -1
	}

	if usable := remaining - cfg.holdMargin - cfg.flushBudget; usable > 0 {
		return usable
	}

	return 0
}

// serve exposes the loopback receiver; handlers ack as soon as records are buffered, never after
// delivery, since the caller's process is frozen the moment it returns.
func serve(listener net.Listener, buf *buffer, cfg config) {
	mux := http.NewServeMux()

	mux.HandleFunc("/records", func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				logf("PANIC contained in /records: %v", rec)
				w.WriteHeader(http.StatusInternalServerError)
			}
		}()

		if r.Method != http.MethodPost {
			w.WriteHeader(http.StatusMethodNotAllowed)

			return
		}

		// Bound the read BEFORE it allocates — an OOM in this sandbox kills the function.
		reader := r.Body
		if cfg.maxIngressBytes > 0 {
			reader = http.MaxBytesReader(w, r.Body, cfg.maxIngressBytes)
		}

		body, err := io.ReadAll(reader)
		if err != nil {
			buf.countIngressRefusal()
			w.WriteHeader(http.StatusRequestEntityTooLarge)

			return
		}

		accepted, rejected := buf.add(body)

		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(map[string]int{"accepted": accepted, "rejected": rejected})
	})

	server := &http.Server{
		Handler:           mux,
		ReadHeaderTimeout: 2 * time.Second,
		// The peer is a handler on loopback; slower than this is a wedge, not a network condition.
		ReadTimeout: cfg.receiverReadTimeout,
		// Explicit, because Go falls back to ReadTimeout when IdleTimeout is zero: a keep-alive
		// connection idle across a >5 s freeze/thaw was closed on this side while Node's agent still
		// pooled it, and the next handover died with ECONNRESET. Long, since the SDK holds one
		// connection per sandbox lifetime and a frozen sandbox runs no timers to keep it warm.
		IdleTimeout: cfg.receiverIdleTimeout,
	}

	if err := server.Serve(listener); err != nil && !errors.Is(err, http.ErrServerClosed) {
		logf("receiver stopped: %v", err)
	}
}

var logMu sync.Mutex

// logf writes to stderr, deliberately not into the lake this extension feeds.
func logf(format string, args ...any) {
	logMu.Lock()
	defer logMu.Unlock()

	fmt.Fprintf(os.Stderr, "[obs-extension] "+format+"\n", args...)
}
