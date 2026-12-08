package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"
)

// harness wires the real event loop, records receiver and telemetry receiver to a fake Extensions
// API, so a test plays the roles of the runtime (hands over, finishes) and of the Telemetry API
// (delivers platform events) against the production code paths.
type harness struct {
	t           *testing.T
	api         *fakeExtensionsAPI
	buf         *buffer
	cfg         config
	recordsAddr string
	// telemetryAddr is the listener the subscription's destination points at.
	telemetryAddr string
	done          chan struct{}
}

func harnessConfig() config {
	cfg := testConfig()
	cfg.flushBudget = 50 * time.Millisecond
	cfg.holdMargin = 50 * time.Millisecond
	cfg.telemetryListen = "127.0.0.1:0"
	cfg.telemetryProbeWindow = 150 * time.Millisecond

	return cfg
}

// startHarness registers, subscribes and starts the loop. subscribeStatus 0 means a working subscription.
func startHarness(t *testing.T, cfg config, subscribeStatus int) *harness {
	t.Helper()

	api := newFakeExtensionsAPI(t)
	api.subscribeStatus = subscribeStatus
	t.Setenv("AWS_LAMBDA_RUNTIME_API", api.host())

	h := &harness{t: t, api: api, cfg: cfg, done: make(chan struct{})}

	var delivered int

	h.buf = newBuffer(cfg, nil)
	h.buf.deliverFn = recordingSink(api, &delivered)

	recordsListener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("bind records receiver: %v", err)
	}

	t.Cleanup(func() { _ = recordsListener.Close() })

	go serve(recordsListener, h.buf, cfg)

	h.recordsAddr = recordsListener.Addr().String()

	client := newExtensionsClient()

	id, _, err := client.register(context.Background(), "observability-extension")
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	dones := startTelemetry(context.Background(), client, id, cfg, h.buf)

	if subscribeStatus == 0 {
		if dones == nil {
			t.Fatal("startTelemetry failed against a working Telemetry API")
		}

		h.telemetryAddr = h.destinationAddr()
	}

	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)

	go func() {
		defer close(h.done)

		run(ctx, client, id, h.buf, dones, cfg)
	}()

	return h
}

// destinationAddr is where the fake Telemetry API would POST: the subscription's port on loopback
// (the production hostname, sandbox.localdomain, only resolves inside Lambda).
func (h *harness) destinationAddr() string {
	h.t.Helper()

	h.api.mu.Lock()
	body := h.api.subscribeBody
	h.api.mu.Unlock()

	var sub struct {
		Destination struct {
			URI string `json:"URI"`
		} `json:"destination"`
	}

	if err := json.Unmarshal(body, &sub); err != nil {
		h.t.Fatalf("subscription body is not JSON: %v", err)
	}

	parsed, err := url.Parse(sub.Destination.URI)
	if err != nil {
		h.t.Fatalf("destination URI %q: %v", sub.Destination.URI, err)
	}

	return "127.0.0.1:" + parsed.Port()
}

func (h *harness) invoke(requestID string, deadline time.Duration) {
	h.api.release <- lifecycleEvent{
		EventType:  "INVOKE",
		RequestID:  requestID,
		DeadlineMs: time.Now().Add(deadline).UnixMilli(),
	}
}

// handOver is the SDK's finally-block handover.
func (h *harness) handOver(body string) {
	h.t.Helper()

	if status, _ := postRecords(h.t, h.recordsAddr, body); status != http.StatusOK {
		h.t.Fatalf("handover refused with %d", status)
	}
}

func platformEvent(eventType, requestID string) string {
	return fmt.Sprintf(`{"time":"2026-10-13T00:00:00.000Z","type":%q,"record":{"requestId":%q,"status":"success"}}`,
		eventType, requestID)
}

// telemetry delivers one batch the way the Telemetry API does: a POST of a JSON array of events.
func (h *harness) telemetry(events ...string) {
	h.t.Helper()

	resp, err := http.Post("http://"+h.telemetryAddr+"/", "application/json",
		strings.NewReader("["+strings.Join(events, ",")+"]"))
	if err != nil {
		h.t.Fatalf("POST telemetry: %v", err)
	}

	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		h.t.Fatalf("telemetry batch answered %d, want 200 (Lambda retries anything else)", resp.StatusCode)
	}
}

func (h *harness) deliveredRecords() int {
	h.api.mu.Lock()
	defer h.api.mu.Unlock()

	var n int

	for _, e := range h.api.events {
		if e == "deliver" {
			n++
		}
	}

	return n
}

func (h *harness) nextCalls() int {
	h.api.mu.Lock()
	defer h.api.mu.Unlock()

	return h.api.nextCalls
}

func (h *harness) waitFor(what string, cond func() bool) {
	h.t.Helper()

	deadline := time.After(2 * time.Second)

	for !cond() {
		select {
		case <-deadline:
			h.t.Fatalf("timed out waiting for %s; sequence: %v", what, h.api.snapshot())
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// assertHolding checks the loop neither delivered nor asked for the next event: the invocation is
// still held open.
func (h *harness) assertHolding(grace time.Duration) {
	h.t.Helper()

	time.Sleep(grace)

	if got := h.deliveredRecords(); got != 0 {
		h.t.Fatalf("delivered %d time(s) before runtimeDone; sequence: %v", got, h.api.snapshot())
	}

	if got := h.nextCalls(); got != 1 {
		h.t.Fatalf("asked for the next event (%d /next calls) while the invocation was still running — "+
			"the sandbox can freeze here with the records unflushed; sequence: %v", got, h.api.snapshot())
	}
}

// the normal path: the handler hands over, the runtime finishes, THEN the flush, THEN /next.
func TestRuntimeDoneReleasesTheInvocationOnlyAfterTheFlush(t *testing.T) {
	h := startHarness(t, harnessConfig(), 0)

	h.invoke("req-1", 10*time.Second)
	h.telemetry(platformEvent("platform.start", "req-1"))
	h.handOver(canonicalPayload)

	h.assertHolding(250 * time.Millisecond)

	h.telemetry(platformEvent("platform.runtimeDone", "req-1"))
	h.waitFor("the second /next", func() bool { return h.nextCalls() >= 2 })

	events := h.api.snapshot()

	if deliverAt, nextAt := indexOf(events, "deliver"), nthIndexOf(events, "next", 2); deliverAt < 0 || deliverAt > nextAt {
		t.Fatalf("delivery must precede the second /next; sequence: %v", events)
	}
}

// a handler that never hands anything over (unwrapped) costs one runtimeDone round trip, not a hold.
func TestAnUnwrappedHandlerIsReleasedByRuntimeDoneAlone(t *testing.T) {
	h := startHarness(t, harnessConfig(), 0)

	h.invoke("req-bare", 10*time.Second)
	h.telemetry(platformEvent("platform.start", "req-bare"))
	h.assertHolding(100 * time.Millisecond)

	start := time.Now()

	h.telemetry(platformEvent("platform.runtimeDone", "req-bare"))
	h.waitFor("the second /next", func() bool { return h.nextCalls() >= 2 })

	if took := time.Since(start); took > time.Second {
		t.Fatalf("an invocation with nothing to flush took %v after runtimeDone", took)
	}
}

// runtimeDone can reach the extension before the loop reaches its wait; the wake that announced it is
// already spent, so the id must be remembered.
func TestRuntimeDoneArrivingBeforeTheWaitStartsIsNotLost(t *testing.T) {
	h := startHarness(t, harnessConfig(), 0)

	h.handOver(canonicalPayload)
	h.telemetry(platformEvent("platform.runtimeDone", "req-fast"))
	h.invoke("req-fast", 10*time.Second)

	h.waitFor("delivery without waiting out the deadline", func() bool { return h.deliveredRecords() > 0 })
}

// the Telemetry API batches events across invocations, so another request's runtimeDone is routine.
func TestAnotherInvocationsRuntimeDoneDoesNotRelease(t *testing.T) {
	h := startHarness(t, harnessConfig(), 0)

	h.invoke("req-mine", 10*time.Second)
	h.handOver(canonicalPayload)
	h.telemetry(platformEvent("platform.runtimeDone", "req-theirs"))

	h.assertHolding(250 * time.Millisecond)

	h.telemetry(platformEvent("platform.runtimeDone", "req-mine"))
	h.waitFor("delivery", func() bool { return h.deliveredRecords() > 0 })
}

// the deadline path: a live channel that never reports this invocation done must not hold the
// invocation past what the deadline leaves for the flush.
func TestAMissingRuntimeDoneEndsTheWaitAtTheDeadline(t *testing.T) {
	cfg := harnessConfig()
	h := startHarness(t, cfg, 0)

	// wait budget = 500ms - holdMargin - flushBudget = 400ms
	h.invoke("req-lost", 500*time.Millisecond)
	h.telemetry(platformEvent("platform.start", "req-lost"))
	h.handOver(canonicalPayload)

	start := time.Now()

	h.assertHolding(200 * time.Millisecond)
	h.waitFor("the flush at the deadline", func() bool { return h.deliveredRecords() > 0 })

	if took := time.Since(start); took < 350*time.Millisecond || took > 900*time.Millisecond {
		t.Fatalf("the wait ended after %v, want about 400ms (the deadline less the margin and the flush reserve)", took)
	}
}

// the last invocation's runtimeDone may arrive after SHUTDOWN or never; nothing waits for it.
func TestShutdownFlushesWhatWasHandedOverWithoutWaitingForRuntimeDone(t *testing.T) {
	h := startHarness(t, harnessConfig(), 0)

	h.handOver(canonicalPayload)

	start := time.Now()

	h.api.release <- lifecycleEvent{EventType: "SHUTDOWN", ShutdownReason: "spindown"}

	select {
	case <-h.done:
	case <-time.After(2 * time.Second):
		t.Fatal("the loop did not return from SHUTDOWN")
	}

	if h.deliveredRecords() != 1 {
		t.Fatalf("SHUTDOWN did not flush the handed-over records; sequence: %v", h.api.snapshot())
	}

	if took := time.Since(start); took > time.Second {
		t.Fatalf("SHUTDOWN took %v; it must not wait on a runtimeDone that may never come", took)
	}
}

// runUntilShutdown drives the real loop into SHUTDOWN with a sink that never answers, and reports how
// long the loop took to return.
func runUntilShutdown(t *testing.T, cfg config, event lifecycleEvent) time.Duration {
	t.Helper()

	api := newFakeExtensionsAPI(t)
	t.Setenv("AWS_LAMBDA_RUNTIME_API", api.host())

	buf := newBuffer(cfg, nil)
	buf.deliverFn = func(ctx context.Context, records [][]byte) [][]byte {
		<-ctx.Done()

		return records
	}

	buf.add([]byte(`[{"id":"still-buffered"}]`))

	client := newExtensionsClient()

	id, _, err := client.register(context.Background(), "observability-extension")
	if err != nil {
		t.Fatalf("register against the fake API: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan struct{})

	go func() {
		defer close(done)

		run(ctx, client, id, buf, nil, cfg)
	}()

	start := time.Now()
	api.release <- event

	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the event loop never returned from SHUTDOWN")
	}

	return time.Since(start)
}

func TestShutdownSpendsAtMostTheShutdownBudget(t *testing.T) {
	cfg := testConfig()
	cfg.shutdownBudget = 400 * time.Millisecond

	spent := runUntilShutdown(t, cfg, lifecycleEvent{EventType: "SHUTDOWN", ShutdownReason: "spindown"})

	if spent > cfg.shutdownBudget+300*time.Millisecond {
		t.Fatalf("shutdown spent %v against a budget of %v", spent, cfg.shutdownBudget)
	}
}

// a configured budget larger than what Lambda actually grants must not be what gets spent.
func TestShutdownHonoursTheDeadlineOnTheEvent(t *testing.T) {
	cfg := testConfig()
	cfg.shutdownBudget = 5 * time.Second
	cfg.holdMargin = 50 * time.Millisecond

	spent := runUntilShutdown(t, cfg, lifecycleEvent{
		EventType:      "SHUTDOWN",
		ShutdownReason: "spindown",
		DeadlineMs:     time.Now().Add(400 * time.Millisecond).UnixMilli(),
	})

	if spent > time.Second {
		t.Fatalf("shutdown spent %v although the event granted 400ms; it is still delivering when SIGKILL arrives", spent)
	}
}

// Telemetry API unavailable: no hold, the previous invocation's records go out on the next INVOKE,
// and the degraded gauge says why.
func TestASubscriptionFailureFlushesOnTheNextEventAndReportsDegraded(t *testing.T) {
	lines := emfLines(t)

	h := startHarness(t, harnessConfig(), http.StatusForbidden)

	h.handOver(canonicalPayload)

	start := time.Now()

	h.invoke("req-nosub", 10*time.Second)
	h.waitFor("the flush on INVOKE", func() bool { return h.deliveredRecords() > 0 })

	if took := time.Since(start); took > time.Second {
		t.Fatalf("flush took %v; without a subscription nothing may be held", took)
	}

	got := lines()
	if len(got) != 1 || got[0]["DegradedReason"] != "telemetry-unavailable" {
		t.Fatalf("want one degraded EMF line with reason telemetry-unavailable, got %v", got)
	}
}

func TestABindFailureIsASubscriptionFailure(t *testing.T) {
	taken, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("bind: %v", err)
	}

	defer func() { _ = taken.Close() }()

	api := newFakeExtensionsAPI(t)
	t.Setenv("AWS_LAMBDA_RUNTIME_API", api.host())

	cfg := harnessConfig()
	cfg.telemetryListen = taken.Addr().String()

	buf := newBuffer(cfg, nil)

	if dones := startTelemetry(context.Background(), newExtensionsClient(), "id", cfg, buf); dones != nil {
		t.Fatal("startTelemetry succeeded on a port that is already bound")
	}

	if !buf.pending() {
		t.Fatal("the failure was not recorded for the next flush's self-metric")
	}
}

// pins the request against the documented API: platform events only, the minimum buffering timeout,
// and the sandbox.localdomain destination Lambda requires.
func TestTheSubscriptionRequestMatchesTheDocumentedShape(t *testing.T) {
	h := startHarness(t, harnessConfig(), 0)

	h.api.mu.Lock()
	body, id := h.api.subscribeBody, h.api.subscribeID
	h.api.mu.Unlock()

	var sub struct {
		SchemaVersion string   `json:"schemaVersion"`
		Types         []string `json:"types"`
		Buffering     struct {
			MaxItems  int `json:"maxItems"`
			MaxBytes  int `json:"maxBytes"`
			TimeoutMs int `json:"timeoutMs"`
		} `json:"buffering"`
		Destination struct {
			Protocol string `json:"protocol"`
			URI      string `json:"URI"`
		} `json:"destination"`
	}

	if err := json.Unmarshal(body, &sub); err != nil {
		t.Fatalf("subscription body: %v", err)
	}

	if id != "test-extension-id" {
		t.Errorf("subscribe sent identifier %q, want the one register returned", id)
	}

	if sub.SchemaVersion != "2025-01-29" || len(sub.Types) != 1 || sub.Types[0] != "platform" {
		t.Errorf("schemaVersion/types = %q/%v, want 2025-01-29/[platform]", sub.SchemaVersion, sub.Types)
	}

	// API limits: timeoutMs >= 25, maxBytes >= 262144, maxItems >= 1000
	if sub.Buffering.TimeoutMs != 25 || sub.Buffering.MaxBytes < 262144 || sub.Buffering.MaxItems < 1000 {
		t.Errorf("buffering %+v is outside the API's documented limits", sub.Buffering)
	}

	if sub.Destination.Protocol != "HTTP" || !strings.HasPrefix(sub.Destination.URI, "http://sandbox.localdomain:") {
		t.Errorf("destination %+v, want HTTP to sandbox.localdomain", sub.Destination)
	}
}

// a channel that never delivers anything must cost one probe window, once, and then stop being held on.
func TestASilentTelemetryChannelStopsHoldingAndRecovers(t *testing.T) {
	lines := emfLines(t)

	h := startHarness(t, harnessConfig(), 0)

	h.invoke("req-a", 10*time.Second)
	h.handOver(canonicalPayload)

	start := time.Now()

	h.waitFor("the flush after the probe window", func() bool { return h.deliveredRecords() > 0 })

	if took := time.Since(start); took < 100*time.Millisecond || took > time.Second {
		t.Fatalf("flushed after %v, want about the %v probe window", took, h.cfg.telemetryProbeWindow)
	}

	// silent: the next invocation is not held at all
	h.handOver(canonicalPayload)
	h.invoke("req-b", 10*time.Second)
	h.waitFor("an unheld flush", func() bool { return h.deliveredRecords() >= 2 })

	// the channel comes good: holding resumes
	h.telemetry(platformEvent("platform.start", "req-c"))
	h.invoke("req-c", 10*time.Second)
	h.handOver(canonicalPayload)
	time.Sleep(250 * time.Millisecond)

	if got := h.deliveredRecords(); got != 2 {
		t.Fatalf("delivered %d times; a recovered channel should hold for runtimeDone again", got)
	}

	h.telemetry(platformEvent("platform.runtimeDone", "req-c"))
	h.waitFor("delivery on runtimeDone", func() bool { return h.deliveredRecords() >= 3 })

	// Every invoke flush now writes its FlushDuration; only the degraded transition must be one-shot.
	if got := degradedLines(lines()); len(got) != 1 || got[0]["DegradedReason"] != "telemetry-silent" {
		t.Fatalf("want exactly one degraded line with reason telemetry-silent, got %v", got)
	}
}

func TestAWaitWithNothingToMatchDoesNotHold(t *testing.T) {
	dones := newRuntimeDones()
	buf := newBuffer(harnessConfig(), nil)
	start := time.Now()

	noID := lifecycleEvent{EventType: "INVOKE", DeadlineMs: time.Now().Add(10 * time.Second).UnixMilli()}
	noDeadline := lifecycleEvent{EventType: "INVOKE", RequestID: "req-x"}

	for _, event := range []lifecycleEvent{noID, noDeadline} {
		if waitForRuntimeDone(context.Background(), dones, buf, harnessConfig(), event) {
			t.Fatal("reported a runtimeDone that never arrived")
		}
	}

	if took := time.Since(start); took > 50*time.Millisecond {
		t.Fatalf("waited %v with nothing to match", took)
	}
}

func TestTheTelemetryReceiverToleratesEverythingLambdaCanSend(t *testing.T) {
	dones := newRuntimeDones()

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("bind: %v", err)
	}

	t.Cleanup(func() { _ = listener.Close() })

	reports := make(chan initReport, 4)

	go serveTelemetry(listener, dones, func(r initReport) { reports <- r })

	post := func(body string) int {
		resp, err := http.Post("http://"+listener.Addr().String()+"/", "application/json", bytes.NewReader([]byte(body)))
		if err != nil {
			t.Fatalf("POST: %v", err)
		}

		_ = resp.Body.Close()

		return resp.StatusCode
	}

	// platform events of other types, a string record (function logs), and a record without an id
	mixed := `[` + platformEvent("platform.start", "r1") + `,{"time":"t","type":"function","record":"a log line"},` +
		`{"type":"platform.runtimeDone","record":{}},` + platformEvent("platform.runtimeDone", "r2") + `]`

	if status := post(mixed); status != http.StatusOK {
		t.Fatalf("mixed batch answered %d", status)
	}

	if dones.take("r1") {
		t.Error("platform.start was taken as a runtimeDone")
	}

	if !dones.take("r2") {
		t.Fatal("the runtimeDone inside a mixed batch was lost")
	}

	if dones.take("r2") {
		t.Error("a runtimeDone released a second wait; ids must be consumed")
	}

	// an initReport reaches the callback; one without a duration has nothing to measure
	inits := `[{"type":"platform.initReport","record":{"initializationType":"on-demand","phase":"init","status":"success","metrics":{"durationMs":1659.52}}},` +
		`{"type":"platform.initReport","record":{"phase":"init","status":"error"}}]`

	if status := post(inits); status != http.StatusOK {
		t.Fatalf("initReport batch answered %d", status)
	}

	select {
	case r := <-reports:
		if r.InitializationType != "on-demand" || r.Metrics.DurationMs != 1659.52 || r.Phase != "init" {
			t.Errorf("initReport parsed as %+v", r)
		}
	default:
		t.Fatal("the initReport never reached the callback")
	}

	if len(reports) != 0 {
		t.Errorf("an initReport without durationMs was forwarded: %+v", <-reports)
	}

	// garbage still proves the channel is alive and is still acknowledged
	if status := post(`not json`); status != http.StatusOK || !dones.isLive() {
		t.Fatalf("garbage answered %d, live=%v; Lambda would retry a non-200 forever", status, dones.isLive())
	}

	resp, err := http.Get("http://" + listener.Addr().String() + "/")
	if err != nil {
		t.Fatalf("GET: %v", err)
	}

	_ = resp.Body.Close()

	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("GET answered %d, want 405", resp.StatusCode)
	}
}

func TestTheRuntimeDoneSetIsBounded(t *testing.T) {
	dones := newRuntimeDones()

	var wg sync.WaitGroup

	for i := 0; i < 4*maxTrackedRuntimeDones; i++ {
		wg.Add(1)

		go func(i int) {
			defer wg.Done()

			dones.add(fmt.Sprintf("req-%d", i))
		}(i)
	}

	wg.Wait()

	dones.mu.Lock()
	size := len(dones.done)
	dones.mu.Unlock()

	if size > maxTrackedRuntimeDones {
		t.Fatalf("tracked %d ids, cap is %d", size, maxTrackedRuntimeDones)
	}
}
