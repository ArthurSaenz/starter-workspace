package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// TestBudgetsAreClampedToTheEventDeadline covers the clamp arithmetic directly, including branches
// the pilot's 30s timeout never reached.
func TestBudgetsAreClampedToTheEventDeadline(t *testing.T) {
	cfg := testConfig()
	cfg.holdMargin = 100 * time.Millisecond

	now := time.Now()

	at := func(d time.Duration) lifecycleEvent {
		return lifecycleEvent{EventType: "INVOKE", DeadlineMs: now.Add(d).UnixMilli()}
	}

	cases := []struct {
		name  string
		event lifecycleEvent
		want  time.Duration
	}{{
		name:  "a distant deadline does not shorten the budget",
		event: at(30 * time.Second),
		want:  time.Second,
	}, {
		// 600ms left, 100ms held back: gets 500, not the full second that would run past the deadline
		name:  "a near deadline shortens the budget to what is left minus the margin",
		event: at(600 * time.Millisecond),
		want:  500 * time.Millisecond,
	}, {
		// non-positive is the signal for flushWithin to skip
		name:  "a deadline inside the margin yields a non-positive budget",
		event: at(50 * time.Millisecond),
		want:  -50 * time.Millisecond,
	}, {
		// e.g. the synthetic INVOKE for an unparseable payload — must never fall back to an expired one
		name:  "a missing deadline falls back to the configured budget",
		event: lifecycleEvent{EventType: "INVOKE"},
		want:  time.Second,
	}}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := clampToDeadline(time.Second, cfg, tc.event, now)
			// DeadlineMs is epoch millis, so the round trip truncates sub-millisecond noise
			if diff := got - tc.want; diff > 2*time.Millisecond || diff < -2*time.Millisecond {
				t.Fatalf("clamped budget = %v, want %v", got, tc.want)
			}
		})
	}
}

// TestAFlushWithNoBudgetLeftKeepsTheRecordsInsteadOfRunningPastTheDeadline pins the skip: an
// already-expired flush costs an attempt and, past maxCarryAttempts, writes off records never actually refused.
func TestAFlushWithNoBudgetLeftKeepsTheRecordsInsteadOfRunningPastTheDeadline(t *testing.T) {
	cfg := testConfig()
	buf, stub := newTestBuffer(t, cfg)

	buf.add([]byte(`[{"id":"a"},{"id":"b"}]`))

	buf.flushWithin(-1*time.Millisecond, "invoke")

	if batches := stub.deliveredBatches(); len(batches) != 0 {
		t.Fatalf("a flush ran with no budget left: %d batch(es) delivered past the deadline", len(batches))
	}

	if !buf.pending() {
		t.Fatal("the skipped flush dropped the records; they must stay buffered and ride the next flush")
	}

	// and they must actually survive to the next one, rather than having been counted as anything
	buf.flushWithin(cfg.flushBudget, "invoke")

	batches := stub.deliveredBatches()
	if len(batches) != 1 || len(batches[0]) != 2 {
		t.Fatalf("the records did not ride the next flush intact: %v", batches)
	}
}

// TestNearDeadlineInvokeFlushesInsideWhatIsLeft is the end-to-end version of the clamp: the flush
// that follows a declined wait must also respect the deadline rather than take its full configured budget.
func TestNearDeadlineInvokeFlushesInsideWhatIsLeft(t *testing.T) {
	cfg := testConfig()
	cfg.flushBudget = 5 * time.Second
	cfg.holdMargin = 100 * time.Millisecond

	buf := newBuffer(cfg, nil)

	granted := make(chan time.Duration, 1)
	buf.deliverFn = func(ctx context.Context, _ [][]byte) [][]byte {
		deadline, _ := ctx.Deadline()
		granted <- time.Until(deadline)

		return nil
	}

	buf.add([]byte(`[{"id":"a"}]`))

	now := time.Now()
	event := lifecycleEvent{EventType: "INVOKE", DeadlineMs: now.Add(400 * time.Millisecond).UnixMilli()}

	buf.flushWithin(clampToDeadline(cfg.flushBudget, cfg, event, now), "invoke")

	if got := <-granted; got > 350*time.Millisecond {
		t.Fatalf("the flush was granted %v with only 400ms left before the deadline; it would still be "+
			"running when the runtime times out, turning telemetry pressure into a failed request", got)
	}
}

// TestNextBackoffGrowsAndCaps pins the retry ladder: the floor matters as much as the ceiling since
// the common case is transient.
func TestNextBackoffGrowsAndCaps(t *testing.T) {
	const base = 200 * time.Millisecond

	cases := []struct {
		failures int
		want     time.Duration
	}{
		{failures: 1, want: base},
		{failures: 2, want: 2 * base},
		{failures: 4, want: 8 * base},
		{failures: 6, want: 32 * base},
		// capped from here on, so a permanently rejected id neither spins nor sleeps for minutes
		{failures: 7, want: 32 * base},
		{failures: 100, want: 32 * base},
	}

	for _, tc := range cases {
		if got := nextBackoff(base, tc.failures); got != tc.want {
			t.Errorf("nextBackoff(%v, %d) = %v, want %v", base, tc.failures, got, tc.want)
		}
	}
}

// TestARejectedNextKeepsRetryingAndNeverLeavesTheLifecycle pins the /next ladder: a registered
// extension that stops calling /next holds every later invocation open to its timeout, so a rejected
// /next must be retried on the backoff forever, never traded for the timer.
func TestARejectedNextKeepsRetryingAndNeverLeavesTheLifecycle(t *testing.T) {
	// guarded: the counter is written on the server's goroutines and read on the test's
	var (
		mu        sync.Mutex
		nextCalls int
	)

	mux := http.NewServeMux()
	mux.HandleFunc("/2020-01-01/extension/register", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(extensionIDHeader, "test-extension-id")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/2020-01-01/extension/event/next", func(w http.ResponseWriter, _ *http.Request) {
		mu.Lock()
		nextCalls++
		mu.Unlock()

		w.WriteHeader(http.StatusForbidden)
	})

	server := httptest.NewServer(mux)
	t.Cleanup(server.Close)

	t.Setenv("AWS_LAMBDA_RUNTIME_API", server.URL[len("http://"):])

	cfg := testConfig()
	cfg.nextRetryDelay = time.Millisecond

	buf, stub := newTestBuffer(t, cfg)
	buf.add([]byte(`[{"id":"a"}]`))

	client := newExtensionsClient()

	id, _, err := client.register(context.Background(), "observability-extension")
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	done := make(chan struct{})

	go func() {
		defer close(done)

		run(ctx, client, id, buf, nil, cfg)
	}()

	// past the old 3..20 give-up thresholds, yet cheap: the ladder caps at 32ms on a 1ms base
	const wantCalls = 25

	deadline := time.After(5 * time.Second)

	for {
		mu.Lock()
		calls := nextCalls
		mu.Unlock()

		if calls >= wantCalls {
			break
		}

		select {
		case <-done:
			t.Fatalf("run returned after %d rejected /next calls; it must keep retrying", calls)
		case <-deadline:
			t.Fatalf("/next was called only %d times; the loop stopped asking", calls)
		case <-time.After(5 * time.Millisecond):
		}
	}

	// a timer fallback would have flushed by now (testConfig ticks every 20ms)
	if batches := stub.deliveredBatches(); len(batches) != 0 {
		t.Fatalf("delivered %d batches while /next was failing; the loop fell back to the timer", len(batches))
	}

	cancel()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("run did not return on signal while backing off")
	}
}

// fakeExtensionsAPI stands in for the Lambda Extensions API and Telemetry API subscribe endpoint, and
// records the order of lifecycle calls, which is the only thing the tests above are about.
type fakeExtensionsAPI struct {
	server *httptest.Server

	mu        sync.Mutex
	nextCalls int
	// events is an ordered log, so assertions are about sequence rather than timing
	events []string

	// release gates each /next response so the test drives the schedule deterministically
	release chan lifecycleEvent
	// subscribeStatus is what PUT /telemetry answers; zero means 200.
	subscribeStatus int
	subscribeBody   []byte
	subscribeID     string

	// done unblocks any /next handler still parked on release when the test finishes, so
	// httptest.Server.Close() does not hang on an in-flight request
	done chan struct{}
}

func newFakeExtensionsAPI(t *testing.T) *fakeExtensionsAPI {
	t.Helper()

	api := &fakeExtensionsAPI{release: make(chan lifecycleEvent, 4), done: make(chan struct{})}

	mux := http.NewServeMux()

	mux.HandleFunc("/2020-01-01/extension/register", func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(extensionIDHeader, "test-extension-id")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	})

	mux.HandleFunc("/2022-07-01/telemetry", func(w http.ResponseWriter, r *http.Request) {
		payload, _ := io.ReadAll(r.Body)

		api.mu.Lock()
		api.subscribeBody = payload
		api.subscribeID = r.Header.Get(extensionIDHeader)
		status := api.subscribeStatus
		api.mu.Unlock()

		if r.Method != http.MethodPut {
			status = http.StatusMethodNotAllowed
		}

		if status == 0 {
			status = http.StatusOK
		}

		w.WriteHeader(status)
	})

	mux.HandleFunc("/2020-01-01/extension/event/next", func(w http.ResponseWriter, _ *http.Request) {
		api.record("next")

		var event lifecycleEvent

		select {
		case event = <-api.release:
		case <-api.done:
			// test is finishing; answer with SHUTDOWN so the extension's loop exits cleanly
			event = lifecycleEvent{EventType: "SHUTDOWN", ShutdownReason: "test-teardown"}
		}

		payload, _ := json.Marshal(event)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(payload)
	})

	api.server = httptest.NewServer(mux)

	t.Cleanup(func() {
		close(api.done)
		api.server.Close()
	})

	return api
}

func (f *fakeExtensionsAPI) record(what string) {
	f.mu.Lock()
	defer f.mu.Unlock()

	f.events = append(f.events, what)

	if what == "next" {
		f.nextCalls++
	}
}

func (f *fakeExtensionsAPI) snapshot() []string {
	f.mu.Lock()
	defer f.mu.Unlock()

	return append([]string(nil), f.events...)
}

// host strips the scheme, since AWS_LAMBDA_RUNTIME_API is a bare host:port.
func (f *fakeExtensionsAPI) host() string {
	return strings.TrimPrefix(f.server.URL, "http://")
}

// recordingSink logs a "deliver" event into the same ordered log as the lifecycle calls, so the test
// can assert that delivery precedes the second /next without comparing timestamps.
func recordingSink(api *fakeExtensionsAPI, delivered *int) func(context.Context, [][]byte) [][]byte {
	return func(_ context.Context, records [][]byte) [][]byte {
		api.mu.Lock()
		api.events = append(api.events, "deliver")
		*delivered += len(records)
		api.mu.Unlock()

		return nil
	}
}

func indexOf(list []string, want string) int {
	for i, v := range list {
		if v == want {
			return i
		}
	}

	return -1
}

func nthIndexOf(list []string, want string, n int) int {
	var seen int

	for i, v := range list {
		if v == want {
			seen++

			if seen == n {
				return i
			}
		}
	}

	return -1
}

// A panic in main must exit: before registration a lingering process holds Init to its timeout, after
// it Lambda waits on a /next that never comes.
func TestAPanicInMainExitsNonZero(t *testing.T) {
	var code int

	exitCalls := 0
	original := exitProcess
	exitProcess = func(c int) {
		code = c
		exitCalls++
	}

	t.Cleanup(func() { exitProcess = original })

	containMainPanic("boom")

	if exitCalls != 1 || code == 0 {
		t.Fatalf("exit called %d times with code %d, want exactly one non-zero exit", exitCalls, code)
	}
}

// TestAShortTimeoutStillWaitsForRuntimeDone: at the fixed 2s flush + 0.5s margin, a 3s function could
// wait 0.5s and a 1s one not at all, so they flushed before the handler had handed anything over.
func TestAShortTimeoutStillWaitsForRuntimeDone(t *testing.T) {
	cfg := loadConfig()
	now := time.Now()

	at := func(d time.Duration) lifecycleEvent {
		return lifecycleEvent{EventType: "INVOKE", DeadlineMs: now.Add(d).UnixMilli()}
	}

	for _, tc := range []struct {
		timeout time.Duration
		minWait time.Duration
	}{
		{timeout: time.Second, minWait: 600 * time.Millisecond},
		{timeout: 3 * time.Second, minWait: 1900 * time.Millisecond},
	} {
		scaled := scaleToDeadline(cfg, at(tc.timeout), now)

		if wait := deadlineBudget(scaled, at(tc.timeout), now); wait < tc.minWait {
			t.Errorf("a %v function may wait %v for runtimeDone, want at least %v", tc.timeout, wait, tc.minWait)
		}

		if scaled.flushBudget <= 0 || scaled.holdMargin <= 0 {
			t.Errorf("a %v function was left no flush budget (%v) or margin (%v)", tc.timeout, scaled.flushBudget, scaled.holdMargin)
		}
	}

	long := scaleToDeadline(cfg, at(30*time.Second), now)
	if long.flushBudget != cfg.flushBudget || long.holdMargin != cfg.holdMargin {
		t.Errorf("a 30s function had its budgets scaled to %v / %v, want the defaults", long.flushBudget, long.holdMargin)
	}

	if none := scaleToDeadline(cfg, lifecycleEvent{EventType: "INVOKE"}, now); none.flushBudget != cfg.flushBudget {
		t.Errorf("an event with no deadline had its flush budget scaled to %v", none.flushBudget)
	}
}
