package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

// TestTheBreakerSkipsFirehoseAfterRepeatedTotalFailures: during an outage every flush must stop paying
// the retry ladder — each one holds the sandbox after the response — without spending carry attempts.
func TestTheBreakerSkipsFirehoseAfterRepeatedTotalFailures(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{err: errors.New("service unavailable")}}}
	buf := newBuffer(testConfig(), newTestSink(fake))

	for range breakerThreshold {
		buf.add([]byte(`[{"id":"a"}]`))
		buf.flushWithin(time.Second, "invoke")
	}

	calls := len(fake.attempts())

	buf.mu.Lock()
	carriesBefore := buf.consecutiveCarries
	buf.mu.Unlock()

	buf.add([]byte(`[{"id":"b"}]`))
	buf.flushWithin(time.Second, "invoke")

	if got := len(fake.attempts()); got != calls {
		t.Fatalf("an open breaker still called Firehose (%d -> %d calls)", calls, got)
	}

	buf.mu.Lock()
	defer buf.mu.Unlock()

	if buf.consecutiveCarries != carriesBefore {
		t.Fatalf("a skipped flush spent a carry attempt (%d -> %d)", carriesBefore, buf.consecutiveCarries)
	}
}

// TestShutdownFlushesThroughAnOpenBreaker: nothing comes after SHUTDOWN, so the last flush must try.
func TestShutdownFlushesThroughAnOpenBreaker(t *testing.T) {
	fake := &scriptedFirehose{}
	s := newTestSink(fake)
	s.openUntil = time.Now().Add(breakerCooldown)

	buf := newBuffer(testConfig(), s)
	buf.add([]byte(`[{"id":"last"}]`))
	buf.flushWithin(time.Second, "shutdown")

	if len(fake.attempts()) != 1 {
		t.Fatalf("the shutdown flush made %d Firehose calls through an open breaker, want 1", len(fake.attempts()))
	}
}

// TestProgressResetsTheBreaker: partial failure is the retryable case, not an outage.
func TestProgressResetsTheBreaker(t *testing.T) {
	s := newTestSink(&scriptedFirehose{})
	now := time.Now()

	for range breakerThreshold - 1 {
		s.recordOutcome(false, now, now)
	}

	s.recordOutcome(true, now, now)
	s.recordOutcome(false, now, now)

	if s.breakerOpen(now) {
		t.Fatal("the breaker opened although a delivery in the streak made progress")
	}
}

// TestTheBreakerClosesAfterItsCooldown: an outage must not end delivery for the container's lifetime.
func TestTheBreakerClosesAfterItsCooldown(t *testing.T) {
	s := newTestSink(&scriptedFirehose{})
	now := time.Now()

	for range breakerThreshold {
		s.recordOutcome(false, now, now)
	}

	if !s.breakerOpen(now) {
		t.Fatal("the breaker did not open after the threshold")
	}

	if s.breakerOpen(now.Add(breakerCooldown)) {
		t.Fatal("the breaker is still open after its cooldown")
	}
}

// TestALostRuntimeDoneEndsTheWaitSoonAfterTheLastHandover: without the grace, a lost runtimeDone holds
// the sandbox to the function's deadline — ~177s of billed hold on a 180s function.
func TestALostRuntimeDoneEndsTheWaitSoonAfterTheLastHandover(t *testing.T) {
	cfg := harnessConfig()
	cfg.handoverGrace = 100 * time.Millisecond

	dones := newRuntimeDones()
	dones.markLive()

	buf := newBuffer(cfg, nil)
	event := lifecycleEvent{EventType: "INVOKE", RequestID: "req-lost", DeadlineMs: time.Now().Add(30 * time.Second).UnixMilli()}

	go func() {
		time.Sleep(20 * time.Millisecond)
		buf.add([]byte(`[{"id":"a"}]`))
	}()

	start := time.Now()

	if waitForRuntimeDone(context.Background(), dones, buf, cfg, event) {
		t.Fatal("reported a runtimeDone that never arrived")
	}

	if took := time.Since(start); took > 2*time.Second {
		t.Fatalf("held %v for a lost runtimeDone after a handover; the grace should end it in ~120ms", took)
	}
}

// TestNoHandoverMeansNoGrace: a slow handler that has not handed over yet must not be cut short.
func TestNoHandoverMeansNoGrace(t *testing.T) {
	cfg := harnessConfig()
	cfg.handoverGrace = 20 * time.Millisecond

	dones := newRuntimeDones()
	dones.markLive()

	buf := newBuffer(cfg, nil)
	event := lifecycleEvent{EventType: "INVOKE", RequestID: "req-slow", DeadlineMs: time.Now().Add(30 * time.Second).UnixMilli()}

	go func() {
		time.Sleep(200 * time.Millisecond)
		dones.add("req-slow")
	}()

	if !waitForRuntimeDone(context.Background(), dones, buf, cfg, event) {
		t.Fatal("gave up on a slow handler that never handed over")
	}
}

// TestRegisterRetriesATransientRefusal: Init cannot finish while a launched extension is unregistered,
// so one 500 from the Extensions API must not end the process (and with it the function's Init).
func TestRegisterRetriesATransientRefusal(t *testing.T) {
	var calls atomic.Int32

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if calls.Add(1) == 1 {
			w.WriteHeader(http.StatusInternalServerError)

			return
		}

		w.Header().Set(extensionIDHeader, "test-extension-id")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	t.Cleanup(server.Close)

	t.Setenv("AWS_LAMBDA_RUNTIME_API", server.URL[len("http://"):])

	id, _, err := registerWithRetry(context.Background(), newExtensionsClient(), "observability-extension")
	if err != nil {
		t.Fatalf("register failed after a single transient refusal: %v", err)
	}

	if id != "test-extension-id" || calls.Load() != 2 {
		t.Fatalf("id = %q after %d calls, want the id after 2", id, calls.Load())
	}
}

// TestASlowButSuccessfulFirehoseOpensTheBreaker: every record lands, but each delivery holds the
// sandbox past half the flush budget before /next; that must count as unhealthy, not as progress.
func TestASlowButSuccessfulFirehoseOpensTheBreaker(t *testing.T) {
	fake := &scriptedFirehose{delay: 30 * time.Millisecond, script: []firehoseReply{{failedPutCount: i32(0)}}}
	s := newTestSink(fake)
	s.cfg.flushBudget = 40 * time.Millisecond

	for range breakerThreshold {
		if failed := s.deliver(context.Background(), records("a")); failed != nil {
			t.Fatalf("the slow delivery lost records: %v", ids(failed))
		}
	}

	if !s.breakerOpen(time.Now()) {
		t.Fatal("the breaker stayed closed through consecutive deliveries slower than half the flush budget")
	}
}

// TestAMostlyRejectingFirehoseOpensTheBreaker: one record of three getting through is progress, but not
// health — under minHealthyPlacedRatio placed counts toward the breaker.
func TestAMostlyRejectingFirehoseOpensTheBreaker(t *testing.T) {
	// 600 KiB each, so no two share a pack and the verdicts apply per record.
	big := framedRecords(3, 600*1024)
	fake := &scriptedFirehose{script: []firehoseReply{
		{failedPutCount: i32(2), errorCodes: verdicts(3, 1, 2)},
		{failedPutCount: i32(2), errorCodes: verdicts(2, 0, 1)},
	}}
	s := newTestSink(fake)

	// The script runs on across rounds, so later rounds may place even less; never more than one.
	for range breakerThreshold {
		if failed := s.deliver(context.Background(), big); len(failed) < 2 {
			t.Fatalf("want at least 2 records undelivered per round, got %d", len(failed))
		}
	}

	if !s.breakerOpen(time.Now()) {
		t.Fatal("the breaker stayed closed through consecutive deliveries that placed a third of the records")
	}
}

// TestAMostlyAcceptingFirehoseKeepsTheBreakerClosed is the control: a throttled minority is the
// retryable case, not an outage.
func TestAMostlyAcceptingFirehoseKeepsTheBreakerClosed(t *testing.T) {
	big := framedRecords(3, 600*1024)
	fake := &scriptedFirehose{script: []firehoseReply{
		{failedPutCount: i32(1), errorCodes: verdicts(3, 2)},
		{failedPutCount: i32(1), errorCodes: verdicts(1, 0)},
	}}
	s := newTestSink(fake)

	for range breakerThreshold {
		s.deliver(context.Background(), big)
	}

	if s.breakerOpen(time.Now()) {
		t.Fatal("the breaker opened although two thirds of every delivery landed")
	}
}

// TestAMultiChunkFlushOfHealthyChunksKeepsTheBreakerClosed is the control for the slow rule: each chunk
// is under half the budget, only their sum is over it, and a busy function's flush must not trip on that.
func TestAMultiChunkFlushOfHealthyChunksKeepsTheBreakerClosed(t *testing.T) {
	// 900 KiB each: one record per pack, three packs per chunk, so eight records make three chunks.
	big := framedRecords(8, 900*1024)
	fake := &scriptedFirehose{delay: 12 * time.Millisecond, script: []firehoseReply{{failedPutCount: i32(0)}}}
	s := newTestSink(fake)
	s.cfg.flushBudget = 40 * time.Millisecond

	for range breakerThreshold {
		if failed := s.deliver(context.Background(), big); failed != nil {
			t.Fatalf("the multi-chunk delivery lost records: %v", ids(failed))
		}
	}

	if calls := len(fake.attempts()); calls < 2*breakerThreshold {
		t.Fatalf("want several chunks per delivery, got %d calls over %d deliveries", calls, breakerThreshold)
	}

	if s.breakerOpen(time.Now()) {
		t.Fatal("the breaker opened on a flush whose every chunk was fast")
	}
}

// TestAFailedHalfOpenProbeReopensAtOnce: the cooldown runs on while a sandbox is frozen, so a function
// invoked less than once a cooldown would otherwise pay three fresh slow failures on every thaw.
func TestAFailedHalfOpenProbeReopensAtOnce(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{err: errors.New("service unavailable")}}}
	s := newTestSink(fake)
	buf := newBuffer(testConfig(), s)

	for range breakerThreshold {
		buf.add([]byte(`[{"id":"a"}]`))
		buf.flushWithin(time.Second, "invoke")
	}

	// The sandbox slept through the cooldown.
	s.breakerMu.Lock()
	s.openUntil = time.Now().Add(-time.Millisecond)
	s.breakerMu.Unlock()

	before := len(fake.attempts())

	buf.add([]byte(`[{"id":"probe"}]`))
	buf.flushWithin(time.Second, "invoke")

	if len(fake.attempts()) == before {
		t.Fatal("the flush after the cooldown did not probe Firehose")
	}

	if !s.breakerOpen(time.Now()) {
		t.Fatal("a failed probe left the breaker closed; the next invocations each pay the retry ladder")
	}

	probed := len(fake.attempts())

	buf.flushWithin(time.Second, "invoke")

	if got := len(fake.attempts()); got != probed {
		t.Fatalf("the reopened breaker still called Firehose (%d -> %d calls)", probed, got)
	}
}

// TestTheCooldownGrowsOnEachFailedProbeAndResetsOnHealth: a lasting outage must cost fewer probes over
// time, and a recovered Firehose must not inherit the long cooldown.
func TestTheCooldownGrowsOnEachFailedProbeAndResetsOnHealth(t *testing.T) {
	s := newTestSink(&scriptedFirehose{})
	now := time.Now()

	for range breakerThreshold {
		s.recordOutcome(false, now, now)
	}

	want := breakerCooldown
	for range 6 {
		if !s.breakerOpen(now.Add(want-time.Nanosecond)) || s.breakerOpen(now.Add(want)) {
			t.Fatalf("the breaker opened at %v is not open for exactly %v", now, want)
		}

		now = now.Add(want)
		s.recordOutcome(false, now, now)
		want = min(want*breakerCooldownGrowth, breakerMaxCooldown)
	}

	if want != breakerMaxCooldown {
		t.Fatalf("the cooldown reached %v, want it capped at %v", want, breakerMaxCooldown)
	}

	now = now.Add(want)
	s.recordOutcome(true, now, now)

	for range breakerThreshold - 1 {
		s.recordOutcome(false, now, now)
	}

	if s.breakerOpen(now) {
		t.Fatal("a healthy probe did not close the breaker fully; one failure after recovery reopened it")
	}

	s.recordOutcome(false, now, now)

	if !s.breakerOpen(now) || s.breakerOpen(now.Add(breakerCooldown)) {
		t.Fatalf("after recovery the breaker should reopen for the base %v", breakerCooldown)
	}
}

// TestADeliveryFinishingInsideTheCooldownIsNotAProbe: a delivery that started before the breaker opened
// must not double the cooldown.
func TestADeliveryFinishingInsideTheCooldownIsNotAProbe(t *testing.T) {
	s := newTestSink(&scriptedFirehose{})
	now := time.Now()

	for range breakerThreshold + 1 {
		s.recordOutcome(false, now, now)
	}

	if s.breakerOpen(now.Add(breakerCooldown)) {
		t.Fatal("a failure inside the cooldown extended it")
	}
}

// TestASlowDeliveryIsJudgedAgainstTheFlushsOwnBudget: a 1s function gets a ~250ms flush budget
// (scaleToDeadline), so 30ms per chunk against its 40ms is slow even though it is nothing against 2s.
func TestASlowDeliveryIsJudgedAgainstTheFlushsOwnBudget(t *testing.T) {
	fake := &scriptedFirehose{delay: 30 * time.Millisecond, script: []firehoseReply{{failedPutCount: i32(0)}}}
	s := newTestSink(fake)

	for range breakerThreshold {
		ctx, cancel := context.WithTimeout(context.Background(), 40*time.Millisecond)
		s.deliver(ctx, records("a"))
		cancel()
	}

	if !s.breakerOpen(time.Now()) {
		t.Fatal("deliveries over half of their own budget were judged against the unscaled flushBudget")
	}

	control := newTestSink(fake)

	for range breakerThreshold {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		control.deliver(ctx, records("a"))
		cancel()
	}

	if control.breakerOpen(time.Now()) {
		t.Fatal("deliveries well within their budget opened the breaker")
	}
}

// TestAnOpenBreakerStillReportsAndBooksCapDropsAsDeliveryLoss: the cooldown can last minutes, and a
// buffer filling because nothing is sent is an outage, not a sizing problem.
func TestAnOpenBreakerStillReportsAndBooksCapDropsAsDeliveryLoss(t *testing.T) {
	lines := emfLines(t)

	fake := &scriptedFirehose{}
	s := newTestSink(fake)
	s.openUntil = time.Now().Add(breakerCooldown)

	cfg := testConfig()
	cfg.maxBufferRecords = 2
	buf := newBuffer(cfg, s)

	buf.add([]byte(`[{"id":"a"},{"id":"b"},{"id":"c"}]`))
	buf.flushWithin(time.Second, "invoke")

	if calls := len(fake.attempts()); calls != 0 {
		t.Fatalf("an open breaker called Firehose %d times", calls)
	}

	got := lines()
	if len(got) != 1 {
		t.Fatalf("a flush skipped by the breaker wrote %d EMF lines, want 1", len(got))
	}

	declared := emfDeclared(t, got[0])
	if declared[emfDroppedDelivery] != 1 || declared[emfDroppedRecords] != 1 {
		t.Fatalf("EMF declares %v, want DroppedDelivery=1 and DroppedRecords=1", declared)
	}

	if _, ok := declared[emfDroppedOverflow]; ok {
		t.Fatalf("a drop caused by the open breaker was booked as overflow: %v", declared)
	}

	if held := heldRecords(buf); len(held) != 2 {
		t.Fatalf("the skipped flush held %d records, want 2 left for the next flush", len(held))
	}
}

// TestAHealthyDeliveryThatStartedBeforeTheOpeningDoesNotCloseIt: a concurrent high-water flush that
// was already in flight says nothing about Firehose after the breaker tripped.
func TestAHealthyDeliveryThatStartedBeforeTheOpeningDoesNotCloseIt(t *testing.T) {
	s := newTestSink(&scriptedFirehose{})
	started := time.Now()
	now := started.Add(time.Second)

	for range breakerThreshold {
		s.recordOutcome(false, now, now)
	}

	s.recordOutcome(true, started, now.Add(time.Millisecond))

	if !s.breakerOpen(now.Add(time.Millisecond)) {
		t.Fatal("a delivery that started before the breaker opened closed it")
	}

	s.recordOutcome(true, now.Add(time.Millisecond), now.Add(2*time.Millisecond))

	if s.breakerOpen(now.Add(2 * time.Millisecond)) {
		t.Fatal("a delivery that started after the opening did not close it — control")
	}
}
