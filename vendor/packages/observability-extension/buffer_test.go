package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"sync"
	"testing"
	"time"
)

func testConfig() config {
	return config{
		streamName: "obs-telemetry",
		// read from the environment so a test that sets it exercises the real attribution path
		selfFunctionName: os.Getenv("AWS_LAMBDA_FUNCTION_NAME"),
		holdMargin:       100 * time.Millisecond,
		flushBudget:      2 * time.Second,
		maxBufferBytes:   1 << 20,
		maxBufferRecords: 100,
		maxIngressBytes:  8 << 20,
		shutdownBudget:   time.Second,

		receiverReadTimeout: defaultReceiverReadTimeout,
		receiverIdleTimeout: defaultReceiverIdleTimeout,
	}
}

// stubSink records what it was asked to deliver and can be told to fail, so tests can assert on the
// counters that are this design's only evidence of loss. failNext refuses the first N records by
// identity, not an arbitrary subset, since delivery returns which records failed, not a count. The
// mutex is load-bearing: delivery can race the test goroutine.
type stubSink struct {
	mu       sync.Mutex
	batches  [][][]byte
	failNext int
}

func (s *stubSink) deliver(_ context.Context, records [][]byte) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.batches = append(s.batches, records)

	if s.failNext > 0 {
		failed := min(s.failNext, len(records))
		s.failNext = 0

		return append([][]byte(nil), records[:failed]...)
	}

	return nil
}

func (s *stubSink) deliveredBatches() [][][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()

	return append([][][]byte(nil), s.batches...)
}

// newTestBuffer wires a buffer to a stub delivery func, driving flush through the same code path
// production uses by swapping the deliver closure.
func newTestBuffer(t *testing.T, cfg config) (*buffer, *stubSink) {
	t.Helper()

	stub := &stubSink{}
	b := newBuffer(cfg, nil)
	b.deliverFn = stub.deliver

	return b, stub
}

func TestSplitRecordsAcceptsSingleObjectAndArray(t *testing.T) {
	single, err := splitRecords([]byte(`{"a":1}`))
	if err != nil {
		t.Fatalf("single: unexpected error %v", err)
	}

	if len(single) != 1 {
		t.Fatalf("single: want 1 record, got %d", len(single))
	}

	many, err := splitRecords([]byte(`[{"a":1},{"b":2},{"c":3}]`))
	if err != nil {
		t.Fatalf("array: unexpected error %v", err)
	}

	if len(many) != 3 {
		t.Fatalf("array: want 3 records, got %d", len(many))
	}
}

// each record must be framed with exactly one trailing newline, matching what firehose.ts emits,
// since the Firehose transform is the sole delimiter owner
func TestAddFramesEachRecordWithOneNewline(t *testing.T) {
	b, stub := newTestBuffer(t, testConfig())

	if _, rejected := b.add([]byte(`[{"a":1},{"b":2}]`)); rejected != 0 {
		t.Fatalf("unexpected rejects: %d", rejected)
	}

	b.flush(context.Background(), "test")

	if len(stub.batches) != 1 {
		t.Fatalf("want 1 batch, got %d", len(stub.batches))
	}

	for _, rec := range stub.batches[0] {
		if !bytes.HasSuffix(rec, []byte("\n")) {
			t.Fatalf("record not newline-framed: %q", rec)
		}

		if bytes.Count(rec, []byte("\n")) != 1 {
			t.Fatalf("record has %d newlines, want exactly 1: %q", bytes.Count(rec, []byte("\n")), rec)
		}
	}
}

func TestAddDropsOversizeRecordAndCountsIt(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	huge := `{"a":"` + strings.Repeat("x", maxRecordBytes+10) + `"}`

	accepted, rejected := b.add([]byte(huge))

	if accepted != 0 || rejected != 1 {
		t.Fatalf("want (0,1), got (%d,%d)", accepted, rejected)
	}

	if b.droppedOversize != 1 {
		t.Fatalf("oversize not counted: %d", b.droppedOversize)
	}
}

func TestAddDropsOnOverflowAndCountsIt(t *testing.T) {
	cfg := testConfig()
	cfg.maxBufferRecords = 3

	b, _ := newTestBuffer(t, cfg)

	for i := 0; i < 5; i++ {
		b.add([]byte(`{"a":1}`))
	}

	if b.droppedOverflow != 2 {
		t.Fatalf("want 2 overflow drops, got %d", b.droppedOverflow)
	}
}

// TestSelfMetricEMFNamesTheCountersThatFiredAndOmitsZeroes covers the self-metric line: the counters are CloudWatch metrics, so a drop is alarmable.
func TestSelfMetricEMFNamesTheCountersThatFiredAndOmitsZeroes(t *testing.T) {
	setEmfNamespace(t, "AcmeObservability/Extension")

	b, _ := newTestBuffer(t, testConfig())

	raw := b.emfLine(counters{oversize: 2, overflow: 0, delivery: 5, accepted: 11}, time.Now())
	if raw == nil {
		t.Fatal("counters fired but no EMF line was produced; the loss is unalarmed")
	}

	var line map[string]any
	if err := json.Unmarshal(raw, &line); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	if got := emfSetOf(t, line)["Namespace"]; got != emfNamespace {
		t.Fatalf("EMF namespace = %v, want %q — the alarms read that literal", got, emfNamespace)
	}

	declared := emfDeclared(t, line)

	// DroppedRecords is the aggregate the dimensionless alarm reads; the reasons are the breakdown.
	for name, want := range map[string]float64{
		emfDroppedRecords:  7,
		emfDroppedOversize: 2,
		emfDroppedDelivery: 5,
		emfAcceptedRecords: 11,
	} {
		if declared[name] != want {
			t.Errorf("EMF %s = %v, want %v", name, declared[name], want)
		}
	}

	if _, ok := declared[emfDroppedOverflow]; ok {
		t.Error("a zero-valued counter was published; every declared metric is separately billed")
	}
}

// TestSelfMetricEMFCarriesBothDimensionSets pins the shape obs-lake-extension-dropped-records-*
// depends on: the dimensionless aggregate set is the ONLY way one alarm can cover the whole fleet,
// since CloudWatch metric alarms reject SEARCH() and Metrics Insights accepts a single `=`.
func TestSelfMetricEMFCarriesBothDimensionSets(t *testing.T) {
	cfg := testConfig()
	cfg.selfFunctionName = "acme-dev-searchFlights"

	b, _ := newTestBuffer(t, cfg)

	var line map[string]any
	if err := json.Unmarshal(b.emfLine(counters{oversize: 1}, time.Now()), &line); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	dims, ok := emfSetOf(t, line)["Dimensions"].([]any)
	if !ok || len(dims) != 2 {
		t.Fatalf("want 2 dimension sets ([FunctionName] and the aggregate []), got %v", emfSetOf(t, line)["Dimensions"])
	}

	var sawFunctionName, sawAggregate bool

	for _, set := range dims {
		keys, _ := set.([]any)

		switch {
		case len(keys) == 0:
			sawAggregate = true
		case len(keys) == 1 && keys[0] == emfFunctionDimension:
			sawFunctionName = true
		}
	}

	if !sawAggregate {
		t.Error("no dimensionless metric set; one alarm then cannot read the fleet without naming every function")
	}

	if !sawFunctionName {
		t.Error("no FunctionName metric set; a drop cannot be attributed to one of the ~160 functions")
	}

	if line[emfFunctionDimension] != "acme-dev-searchFlights" {
		t.Errorf("FunctionName = %v, want the configured function name", line[emfFunctionDimension])
	}
}

func TestInitReportEMFDeclaresInitDurationByInitTypeOnly(t *testing.T) {
	setEmfNamespace(t, "AcmeObservability/Extension")

	cfg := testConfig()
	cfg.selfFunctionName = "acme-dev-searchFlights"

	b, _ := newTestBuffer(t, cfg)
	captured := emfLines(t)

	report := initReport{InitializationType: "on-demand", Phase: "init", Status: "success"}
	report.Metrics.DurationMs = 2280.5

	b.setIdentity("$LATEST", "123456789012")
	b.emitInitReport(report)

	lines := captured()
	if len(lines) != 1 {
		t.Fatalf("want one EMF line per Init, got %d", len(lines))
	}

	line := lines[0]
	set := emfSetOf(t, line)

	if set["Namespace"] != emfNamespace {
		t.Errorf("Namespace = %v; the alarm reads %q", set["Namespace"], emfNamespace)
	}

	dims, _ := set["Dimensions"].([]any)
	if len(dims) != 1 || fmt.Sprint(dims[0]) != fmt.Sprint([]any{emfInitTypeDimension}) {
		t.Fatalf("Dimensions = %v; want only [InitType] — a FunctionName set is a billed metric per function", dims)
	}

	metrics, _ := set["Metrics"].([]any)
	if len(metrics) != 1 || metrics[0].(map[string]any)["Name"] != emfInitDuration || metrics[0].(map[string]any)["Unit"] != emfUnitMilliseconds {
		t.Fatalf("Metrics = %v, want InitDuration in Milliseconds", metrics)
	}

	if line[emfInitDuration] != 2280.5 || line[emfInitTypeDimension] != "on-demand" {
		t.Errorf("value/dimension = %v/%v", line[emfInitDuration], line[emfInitTypeDimension])
	}

	for key, want := range map[string]string{emfFunctionDimension: "acme-dev-searchFlights", "FunctionVersion": "$LATEST", "Phase": "init", "Status": "success"} {
		if line[key] != want {
			t.Errorf("%s = %v, want %q", key, line[key], want)
		}
	}

	if _, ok := line["ErrorType"]; ok {
		t.Error("an empty ErrorType was written; empty properties are noise on every successful Init")
	}
}

func TestInitReportEMFWithoutAnInitTypeFallsBackToTheAggregateSet(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	report := initReport{}
	report.Metrics.DurationMs = 100

	var line map[string]any
	if err := json.Unmarshal(b.initReportLine(report, "", time.Now()), &line); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	dims, _ := emfSetOf(t, line)["Dimensions"].([]any)
	if len(dims) != 1 || len(dims[0].([]any)) != 0 {
		t.Fatalf("Dimensions = %v; an empty InitType value would invalidate the whole line", dims)
	}

	if _, ok := line[emfInitTypeDimension]; ok {
		t.Error("an empty InitType was written as a dimension value")
	}
}

// TestACleanFlushEmitsOnlyItsDuration guards the cost side: a clean invoke flush reports the hold it
// cost and nothing else — every further metric would be one more billed custom metric per function.
func TestACleanFlushEmitsOnlyItsDuration(t *testing.T) {
	lines := emfLines(t)

	b, stub := newTestBuffer(t, testConfig())

	b.add([]byte(`[{"id":"a"},{"id":"b"}]`))
	b.flush(context.Background(), "invoke")

	got := lines()
	if len(got) != 1 {
		t.Fatalf("a clean invoke flush published %d EMF line(s), want 1: %v", len(got), got)
	}

	if declared := emfDeclared(t, got[0]); len(declared) != 1 || declared[emfFlushDuration] <= 0 {
		t.Fatalf("a flush that lost nothing declared %v, want only a positive %s", declared, emfFlushDuration)
	}

	if batches := stub.deliveredBatches(); len(batches) != 1 || len(batches[0]) != 2 {
		t.Fatalf("the real records did not reach the sink intact: %v", batches)
	}
}

func TestFlushIsFreeWhenIdle(t *testing.T) {
	b, stub := newTestBuffer(t, testConfig())

	b.flush(context.Background(), "idle")

	if len(stub.batches) != 0 {
		t.Fatalf("idle flush delivered %d batches, want 0", len(stub.batches))
	}
}

// emfLines captures the extension's EMF stream for the duration of a test and returns the parsed
// lines. emfOut is package-level, so the swap is restored on cleanup and read back under the same
// mutex the writer holds.
func emfLines(t *testing.T) func() []map[string]any {
	t.Helper()

	sink := &bytes.Buffer{}

	emfMu.Lock()
	previous := emfOut
	emfOut = sink
	emfMu.Unlock()

	t.Cleanup(func() {
		emfMu.Lock()
		emfOut = previous
		emfMu.Unlock()
	})

	return func() []map[string]any {
		t.Helper()

		emfMu.Lock()
		raw := append([]byte(nil), sink.Bytes()...)
		emfMu.Unlock()

		var out []map[string]any

		for _, entry := range bytes.Split(raw, []byte("\n")) {
			if len(bytes.TrimSpace(entry)) == 0 {
				continue
			}

			var line map[string]any
			if err := json.Unmarshal(entry, &line); err != nil {
				t.Fatalf("EMF line is not valid JSON (%v): %q", err, entry)
			}

			out = append(out, line)
		}

		return out
	}
}

// emfSetOf returns the line's single CloudWatch metric set.
func emfSetOf(t *testing.T, line map[string]any) map[string]any {
	t.Helper()

	directive, ok := line["_aws"].(map[string]any)
	if !ok {
		t.Fatalf("EMF line carries no _aws directive, so CloudWatch extracts nothing from it: %v", line)
	}

	sets, ok := directive["CloudWatchMetrics"].([]any)
	if !ok || len(sets) == 0 {
		t.Fatalf("EMF line declares no CloudWatchMetrics: %v", directive)
	}

	set, ok := sets[0].(map[string]any)
	if !ok {
		t.Fatalf("EMF metric set is not an object: %v", sets[0])
	}

	return set
}

// emfDeclared returns the name -> value pairs the line publishes, failing when a declared metric
// carries no value on the same line — CloudWatch publishes nothing for such a declaration.
func emfDeclared(t *testing.T, line map[string]any) map[string]float64 {
	t.Helper()

	out := map[string]float64{}

	for _, entry := range emfDefsOf(t, line) {
		def, ok := entry.(map[string]any)
		if !ok {
			t.Fatalf("EMF metric definition is not an object: %v", entry)
		}

		name, _ := def["Name"].(string)

		value, ok := line[name].(float64)
		if !ok {
			t.Fatalf("EMF declares metric %q but the line carries no numeric value for it: %v", name, line[name])
		}

		out[name] = value
	}

	return out
}

// emfDefsOf returns the metric definitions of EVERY set on the line, each tagged with its set's
// dimensions under "Dimensions" — FlushDuration rides a directive of its own.
func emfDefsOf(t *testing.T, line map[string]any) []any {
	t.Helper()

	emfSetOf(t, line)

	var out []any

	for _, entry := range line["_aws"].(map[string]any)["CloudWatchMetrics"].([]any) {
		set, _ := entry.(map[string]any)

		defs, ok := set["Metrics"].([]any)
		if !ok || len(defs) == 0 {
			t.Fatalf("EMF metric set declares no Metrics: %v", line)
		}

		for _, def := range defs {
			tagged := map[string]any{"Dimensions": fmt.Sprint(set["Dimensions"])}
			for key, value := range def.(map[string]any) {
				tagged[key] = value
			}

			out = append(out, tagged)
		}
	}

	return out
}

// degradedLines keeps the lines that report a degraded transition.
func degradedLines(lines []map[string]any) []map[string]any {
	var out []map[string]any

	for _, line := range lines {
		if _, ok := line[emfDegraded]; ok {
			out = append(out, line)
		}
	}

	return out
}

// TestNoSinkCountersDoNotSelfFeed pins termination of the no-usable-sink path: booking the
// synthesised counter records themselves as delivery loss would re-arm the counters, minting fresh
// ones from the count of the previous ones — a fixed point that never terminated.
func TestNoSinkCountersDoNotSelfFeed(t *testing.T) {
	b := newBuffer(testConfig(), nil)
	b.deliverFn = nil // no usable sink — the misconfiguration case

	// arm the counters with a genuine loss, exactly as an oversize record would
	b.mu.Lock()
	b.droppedOversize = 1
	b.mu.Unlock()

	b.flush(context.Background(), "probe")

	b.mu.Lock()
	pendingAfterFirst := b.hasCountersLocked()
	dd := b.droppedDelivery
	b.mu.Unlock()

	if pendingAfterFirst {
		t.Fatalf("counters still armed after the first flush (droppedDelivery=%d) — the self-feeding cycle is back", dd)
	}

	for i := 0; i < 3; i++ {
		b.flush(context.Background(), "probe")

		b.mu.Lock()
		armed := b.hasCountersLocked()
		b.mu.Unlock()

		if armed {
			t.Fatalf("counters re-armed on follow-up flush %d with no new input", i)
		}
	}
}

// TestNoSinkStillCountsRealRecordLoss is the positive control: silencing the self-feed must not also
// silence genuine delivery loss.
func TestNoSinkStillCountsRealRecordLoss(t *testing.T) {
	b := newBuffer(testConfig(), nil)
	b.deliverFn = nil

	if accepted, rejected := b.add([]byte(`{"service":"probe","signal":"logs"}`)); accepted != 1 || rejected != 0 {
		t.Fatalf("add: accepted=%d rejected=%d, want 1/0", accepted, rejected)
	}

	b.flush(context.Background(), "probe")

	b.mu.Lock()
	dd := b.droppedDelivery
	b.mu.Unlock()

	if dd != 1 {
		t.Fatalf("droppedDelivery = %d, want 1 — a real undeliverable record must still be counted", dd)
	}
}

// TestSelfMetricsCarryTheFunctionVersionAndAccountId pins the attribution the register response
// buys: without it a drop is unattributable to a function, version, or account. The account id has no
// environment-variable equivalent — discarding the register body was the only way to lose it.
func TestSelfMetricsCarryTheFunctionVersionAndAccountId(t *testing.T) {
	lines := emfLines(t)

	cfg := testConfig()
	cfg.selfFunctionName = "acme-dev-searchFlights"

	buf, _ := newTestBuffer(t, cfg)

	buf.setIdentity("42", "123456789012")
	buf.add([]byte(`{`)) // malformed, so a drop counter fires and the line is published
	buf.flushWithin(cfg.flushBudget, "invoke")

	got := lines()
	if len(got) != 1 {
		t.Fatalf("want exactly 1 EMF line for the flush, got %d", len(got))
	}

	// FunctionName is a DIMENSION, because alarms and triage slice on it. Version and account are
	// PROPERTIES: each extra dimension set is a separately billed custom metric, and these two only
	// answer "which one" once you are already reading the line.
	for key, want := range map[string]string{
		emfFunctionDimension: "acme-dev-searchFlights",
		"FunctionVersion":    "42",
		"AccountId":          "123456789012",
	} {
		if got[0][key] != want {
			t.Errorf("EMF line: %s = %v, want %q", key, got[0][key], want)
		}
	}
}

// TestInFlightRecordsCountAgainstTheCap guards memory: while a flush is out, new records may only
// fill what the batch in flight leaves of maxBufferBytes.
func TestInFlightRecordsCountAgainstTheCap(t *testing.T) {
	cfg := testConfig()
	cfg.maxBufferBytes = 100
	cfg.maxBufferRecords = 1000

	buf := newBuffer(cfg, nil)

	release := make(chan struct{})
	entered := make(chan struct{})

	buf.deliverFn = func(_ context.Context, batch [][]byte) [][]byte {
		close(entered)
		<-release

		return batch // every record fails and is carried back
	}

	record := `{"id":"` + strings.Repeat("x", 30) + `"}` // 40 bytes framed with '\n'

	if accepted, _ := buf.add([]byte("[" + record + "," + record + "]")); accepted != 2 {
		t.Fatalf("accepted %d of 2 records under the cap", accepted)
	}

	done := make(chan struct{})

	go func() {
		buf.flushWithin(time.Second, "test")
		close(done)
	}()

	<-entered

	if accepted, rejected := buf.add([]byte(record)); accepted != 0 || rejected != 1 {
		t.Fatalf("accepted %d/rejected %d while 80 of 100 bytes were in flight; the cap must count them", accepted, rejected)
	}

	close(release)
	<-done

	buf.mu.Lock()
	defer buf.mu.Unlock()

	if buf.bytes > cfg.maxBufferBytes {
		t.Fatalf("buffer holds %d bytes after the carry, cap is %d", buf.bytes, cfg.maxBufferBytes)
	}

	if buf.inflightBytes != 0 || buf.inflightRecords != 0 {
		t.Fatalf("in-flight not settled: %d bytes, %d records", buf.inflightBytes, buf.inflightRecords)
	}
}

// selectiveSink refuses a named set of records by content, so a test can assert on which records
// failed rather than just how many.
type selectiveSink struct {
	mu sync.Mutex

	// failContaining marks a record for failure when its encoding contains the substring.
	failContaining []string
	// refused is what this sink claims it could not deliver, in the order it saw them.
	refused [][]byte
}

func (s *selectiveSink) deliver(_ context.Context, records [][]byte) [][]byte {
	s.mu.Lock()
	defer s.mu.Unlock()

	s.refused = nil

	for _, rec := range records {
		for _, needle := range s.failContaining {
			if strings.Contains(string(rec), needle) {
				s.refused = append(s.refused, rec)

				break
			}
		}
	}

	return s.refused
}

// TestCarryOverHoldsTheRecordsThatActuallyFailed: carry-over must hold the records that
// actually failed, not the last N of the batch.
func TestCarryOverHoldsTheRecordsThatActuallyFailed(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	sink := &selectiveSink{failContaining: []string{`"id":"r0"`, `"id":"r1"`, `"id":"r2"`}}
	b.deliverFn = sink.deliver

	for i := range 10 {
		b.add(fmt.Appendf(nil, `{"id":"r%d"}`, i))
	}

	b.flush(context.Background(), "first")

	held := heldRecords(b)

	if len(held) != 3 {
		t.Fatalf("want exactly the 3 refused records carried, got %d: %v", len(held), held)
	}

	for _, want := range []string{`"id":"r0"`, `"id":"r1"`, `"id":"r2"`} {
		if !containsRecord(held, want) {
			t.Errorf("record %s failed delivery but was NOT carried — it is lost, and nothing counts it", want)
		}
	}

	for _, notWant := range []string{`"id":"r7"`, `"id":"r8"`, `"id":"r9"`} {
		if containsRecord(held, notWant) {
			t.Errorf("record %s was delivered successfully but is being re-sent — a duplicate the dedup key has to absorb", notWant)
		}
	}
}

// TestDeliveryFailureIncrementsItsOwnCounter: droppedDelivery must increment when the sink
// is never ready, not get misattributed to droppedOverflow.
func TestDeliveryFailureIncrementsItsOwnCounter(t *testing.T) {
	cfg := testConfig()
	cfg.maxBufferRecords = 2
	cfg.streamName = ""

	unusable := newSink(cfg) // no streamName => never ready, exactly as a gated-off environment
	b := newBuffer(cfg, unusable)

	for i := range 6 {
		b.add(fmt.Appendf(nil, `{"id":"d%d"}`, i))
		b.flush(context.Background(), "attempt")
	}

	b.mu.Lock()
	delivery, overflow, held := b.droppedDelivery, b.droppedOverflow, len(b.records)
	b.mu.Unlock()

	if delivery == 0 {
		t.Fatalf("records were permanently undeliverable and droppedDelivery stayed 0 (overflow=%d) — "+
			"the loss is either invisible or misattributed, pointing an incident at the wrong subsystem", overflow)
	}

	if held != 0 {
		t.Errorf("%d records are still being retained against a sink that can never accept them; "+
			"this grows until the buffer ceiling and then reports the wrong cause", held)
	}
}

// TestLossCountersNeverRideTheFirehoseBatch: the counters must NOT be in the batch at all. Sending
// the only evidence of telemetry loss through the pipeline that was losing telemetry would keep the
// loss unalarmable.
func TestLossCountersNeverRideTheFirehoseBatch(t *testing.T) {
	lines := emfLines(t)

	cfg := testConfig()
	cfg.selfFunctionName = "checkAvailability"

	b, stub := newTestBuffer(t, cfg)

	b.add([]byte(`{`))            // malformed => droppedMalformed fires
	b.add([]byte(`[{"id":"a"}]`)) // one real record for the sink

	b.flush(context.Background(), "invoke")

	batches := stub.deliveredBatches()
	if len(batches) != 1 || len(batches[0]) != 1 {
		t.Fatalf("the flush delivered %v; a synthesised counter record rode the Firehose batch", batches)
	}

	got := lines()
	if len(got) != 1 {
		t.Fatalf("want exactly 1 EMF line for the flush, got %d", len(got))
	}

	declared := emfDeclared(t, got[0])

	for name, want := range map[string]float64{
		emfDroppedRecords:   1,
		emfDroppedMalformed: 1,
		emfAcceptedRecords:  1,
	} {
		if declared[name] != want {
			t.Errorf("EMF %s = %v, want %v", name, declared[name], want)
		}
	}

	if got[0][emfFunctionDimension] != "checkAvailability" {
		t.Errorf("FunctionName = %v, want checkAvailability; without it a drop cannot be attributed to "+
			"a function after widening", got[0][emfFunctionDimension])
	}
}

// TestAcceptedIsEmittedAlongsideADrop: accepted rides alongside a drop so the drop rate is
// readable, but is not emitted on a healthy flush (that would cost a record on every invocation).
func TestAcceptedIsEmittedAlongsideADrop(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	var withDrop map[string]any
	if err := json.Unmarshal(b.emfLine(counters{accepted: 7, delivery: 2}, time.Now()), &withDrop); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	if emfDeclared(t, withDrop)[emfAcceptedRecords] != 7 {
		t.Error("a drop was reported without its denominator; '2 dropped' is not actionable without " +
			"knowing whether the flush held 3 records or 30000")
	}

	if healthy := b.emfLine(counters{accepted: 7}, time.Now()); healthy != nil {
		t.Errorf("a healthy flush published an EMF line (%s); that is a custom-metric cost across the "+
			"fleet to report that nothing went wrong", healthy)
	}
}

// TestMalformedBodyCountsToItsOwnName: a malformed body must count as droppedMalformed, not
// droppedOversize.
func TestMalformedBodyCountsToItsOwnName(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	b.add([]byte(`{"unterminated":`))

	b.mu.Lock()
	oversize := b.droppedOversize
	malformed := b.droppedMalformed
	b.mu.Unlock()

	if oversize != 0 {
		t.Errorf("a malformed body was booked as droppedOversize (=%d); 'too big to send' and 'not JSON' "+
			"have different causes and different fixes", oversize)
	}

	if malformed != 1 {
		t.Errorf("want droppedMalformed=1, got %d", malformed)
	}
}

// TestBytesAccountingSurvivesACarryWithConcurrentAdd: a carry racing a concurrent add() must
// not double-count bytes and overflow the buffer early.
func TestBytesAccountingSurvivesACarryWithConcurrentAdd(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	release := make(chan struct{})
	b.deliverFn = func(_ context.Context, records [][]byte) [][]byte {
		<-release // hold the flush open, as a real PutRecordBatch does

		return records
	}

	b.add([]byte(`{"id":"first"}`))

	done := make(chan struct{})

	go func() {
		defer close(done)

		b.flush(context.Background(), "concurrent")
	}()

	// land an add() inside the flush's unlocked window
	time.Sleep(20 * time.Millisecond)
	b.add([]byte(`{"id":"second"}`))
	close(release)
	<-done

	b.mu.Lock()
	defer b.mu.Unlock()

	var want int
	for _, rec := range b.records {
		want += len(rec)
	}

	if b.bytes != want {
		t.Fatalf("b.bytes=%d but the held records total %d — the carry path double-counts, "+
			"so the buffer overflows before it is full and books real records as droppedOverflow", b.bytes, want)
	}
}

// TestPersistentDeliveryFailureIsCountedAsDeliveryLoss pins a sink that is ready but persistently
// refusing: the loss must count as droppedDelivery, not droppedOverflow once the buffer fills.
func TestPersistentDeliveryFailureIsCountedAsDeliveryLoss(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())
	b.deliverFn = func(_ context.Context, records [][]byte) [][]byte {
		return records // ready, but Firehose refuses everything
	}

	b.add([]byte(`[{"id":"outage"}]`))

	for range maxCarryAttempts + 1 {
		b.flush(context.Background(), "outage")
	}

	b.mu.Lock()
	delivery, overflow := b.droppedDelivery, b.droppedOverflow
	b.mu.Unlock()

	if delivery == 0 {
		t.Fatalf("a sustained delivery outage produced droppedDelivery=0 (overflow=%d); the loss is "+
			"attributed to buffer sizing rather than to the outage that caused it", overflow)
	}
}

// TestCleanFlushResetsTheCarryCounter guards against the cap firing on unrelated transient failures:
// a single failure every so often must not eventually be written off as an outage.
func TestCleanFlushResetsTheCarryCounter(t *testing.T) {
	b, stub := newTestBuffer(t, testConfig())

	for range maxCarryAttempts + 2 {
		b.add([]byte(`{"id":"x"}`))
		stub.failNext = 1
		b.flush(context.Background(), "transient")
		b.flush(context.Background(), "recovered") // succeeds, clearing the streak
	}

	b.mu.Lock()
	delivery := b.droppedDelivery
	b.mu.Unlock()

	if delivery != 0 {
		t.Fatalf("isolated transient failures were written off as delivery loss (droppedDelivery=%d); "+
			"the cap must count CONSECUTIVE failures, not lifetime ones", delivery)
	}
}

// TestSustainedPartialFailureIsNotWrittenOff guards the carry cap: resetting the streak only on a
// perfect flush would write off any sustained partial-failure rate as permanent loss, even though
// Firehose partial failure is the expected, retryable condition the retry ladder exists for.
func TestSustainedPartialFailureIsNotWrittenOff(t *testing.T) {
	b, _ := newTestBuffer(t, testConfig())

	// every flush delivers all but the newest record, which then succeeds next attempt; carried
	// records are prepended, so failing the last one models "what failed last time gets through this
	// time"
	b.deliverFn = func(_ context.Context, records [][]byte) [][]byte {
		if len(records) < 2 {
			return nil
		}

		return records[len(records)-1:]
	}

	// two records per round so the carry path actually runs each time
	//
	// accumulated per round, not read at the end: droppedDelivery is zeroed by the next flush that
	// emits self-metrics, so a single read afterwards would report 0 even if the cap fired repeatedly
	var delivery int

	for i := range maxCarryAttempts * 3 {
		b.add(fmt.Appendf(nil, `{"id":"p%da"}`, i))
		b.add(fmt.Appendf(nil, `{"id":"p%db"}`, i))
		b.flush(context.Background(), "throttled")

		b.mu.Lock()
		delivery += b.droppedDelivery
		b.mu.Unlock()
	}

	if delivery != 0 {
		t.Fatalf("a sink that delivered on every single flush still had %d records written off as "+
			"delivery loss; the cap must count flushes where NOTHING got through, not imperfect ones", delivery)
	}
}

func heldRecords(b *buffer) [][]byte {
	b.mu.Lock()
	defer b.mu.Unlock()

	return append([][]byte(nil), b.records...)
}

func containsRecord(records [][]byte, needle string) bool {
	for _, rec := range records {
		if strings.Contains(string(rec), needle) {
			return true
		}
	}

	return false
}

// The bind-failure state is reported once, with its reason, and never re-emitted by an idle flush.
func TestBindFailureIsReportedOnceAsADegradedGauge(t *testing.T) {
	lines := emfLines(t)

	b, _ := newTestBuffer(t, testConfig())
	b.markDegraded("bind-failed")

	b.flush(context.Background(), "first")
	b.flush(context.Background(), "second")

	got := lines()
	if len(got) != 1 {
		t.Fatalf("published %d EMF lines across two flushes, want exactly 1", len(got))
	}

	if value := emfDeclared(t, got[0])[emfDegraded]; value != 1 {
		t.Errorf("%s = %v, want the gauge to read 1", emfDegraded, value)
	}

	if got[0]["DegradedReason"] != "bind-failed" {
		t.Errorf("DegradedReason = %v, want bind-failed", got[0]["DegradedReason"])
	}
}

// TestNonObjectArrayElementsAreRejectedAsMalformed: JSON deaggregation splits consecutive OBJECTS, so a
// null, number, string or nested array must never reach a pack.
func TestNonObjectArrayElementsAreRejectedAsMalformed(t *testing.T) {
	b, stub := newTestBuffer(t, testConfig())

	accepted, rejected := b.add([]byte(`[{"id":"ok"}, null, 2, "s", [{"id":"nested"}]]`))
	single, singleRejected := b.add([]byte(` 123 `))

	if accepted != 1 || rejected != 4 || single != 0 || singleRejected != 1 {
		t.Fatalf("ack = (%d, %d) and (%d, %d), want (1, 4) and (0, 1)", accepted, rejected, single, singleRejected)
	}

	b.mu.Lock()
	malformed := b.droppedMalformed
	b.mu.Unlock()

	if malformed != 5 {
		t.Fatalf("droppedMalformed = %d, want 5", malformed)
	}

	b.flush(context.Background(), "invoke")

	batches := stub.deliveredBatches()
	if len(batches) != 1 || len(batches[0]) != 1 || string(batches[0][0]) != "{\"id\":\"ok\"}\n" {
		t.Fatalf("delivered %q, want only the object", batches)
	}
}

// TestAFinalFlushFailureIsCountedAndEmitted: after SHUTDOWN nothing carries the records on, so what the
// last delivery lost must reach the EMF line that flush writes after delivering.
func TestAFinalFlushFailureIsCountedAndEmitted(t *testing.T) {
	lines := emfLines(t)
	b, stub := newTestBuffer(t, testConfig())
	stub.failNext = 2

	b.add([]byte(`[{"id":"a"},{"id":"b"},{"id":"c"}]`))
	b.flush(context.Background(), "shutdown")

	got := lines()
	if len(got) != 1 {
		t.Fatalf("the final flush wrote %d EMF lines, want 1", len(got))
	}

	declared := emfDeclared(t, got[0])
	if declared[emfDroppedDelivery] != 2 || declared[emfDroppedRecords] != 2 {
		t.Fatalf("EMF line declares %v, want DroppedDelivery=2 and DroppedRecords=2", declared)
	}

	if held := heldRecords(b); len(held) != 0 {
		t.Fatalf("the final flush carried %d records into a process that is about to exit", len(held))
	}
}

// TestANonFinalFlushStillCarriesItsFailures is the control: mid-life, a failure is carried, not written
// off, and no loss is reported for it.
func TestANonFinalFlushStillCarriesItsFailures(t *testing.T) {
	lines := emfLines(t)
	b, stub := newTestBuffer(t, testConfig())
	stub.failNext = 2

	b.add([]byte(`[{"id":"a"},{"id":"b"},{"id":"c"}]`))
	b.flush(context.Background(), "invoke")

	if held := heldRecords(b); len(held) != 2 {
		t.Fatalf("carried %d records, want 2", len(held))
	}

	for _, line := range lines() {
		for name := range emfDeclared(t, line) {
			if strings.HasPrefix(name, "Dropped") {
				t.Fatalf("a carried failure was reported as loss: %v", line)
			}
		}
	}
}

// emfDimensionSets renders the line's dimension sets, e.g. "[FunctionName]" and "[]".
func emfDimensionSets(t *testing.T, line map[string]any) []string {
	t.Helper()

	sets, _ := emfSetOf(t, line)["Dimensions"].([]any)
	out := make([]string, 0, len(sets))

	for _, set := range sets {
		out = append(out, fmt.Sprint(set))
	}

	return out
}

// TestDegradedSharesTheDroppedRecordsDimensionsAndFlushDurationIsFleetOnly: the fleet alarms read both
// off the dimensionless set; FlushDuration is on every invoke, so a per-function set would keep ~160
// custom metrics alive per env, while Degraded, like Dropped*, is emitted only when it fires.
func TestDegradedSharesTheDroppedRecordsDimensionsAndFlushDurationIsFleetOnly(t *testing.T) {
	lines := emfLines(t)

	cfg := testConfig()
	cfg.selfFunctionName = "acme-dev-searchFlights"

	b, _ := newTestBuffer(t, cfg)
	b.markDegraded("bind-failed")
	b.add([]byte(`{"id":"a"}`))
	b.flush(context.Background(), "invoke")

	got := lines()
	if len(got) != 1 {
		t.Fatalf("want 1 EMF line, got %d", len(got))
	}

	declared := emfDeclared(t, got[0])
	if declared[emfDegraded] != 1 || declared[emfFlushDuration] <= 0 {
		t.Fatalf("EMF declares %v, want Degraded=1 and a positive FlushDuration", declared)
	}

	defs := map[string]map[string]any{}
	for _, def := range emfDefsOf(t, got[0]) {
		defs[def.(map[string]any)["Name"].(string)] = def.(map[string]any)
	}

	for name, want := range map[string][2]string{
		emfDegraded:      {emfUnitCount, "[[FunctionName] []]"},
		emfFlushDuration: {emfUnitMilliseconds, "[[]]"},
	} {
		if defs[name]["Unit"] != want[0] || defs[name]["Dimensions"] != want[1] {
			t.Errorf("%s declared as %v, want Unit %s on dimension sets %s", name, defs[name], want[0], want[1])
		}
	}

	if got[0][emfFunctionDimension] != "acme-dev-searchFlights" {
		t.Errorf("FunctionName = %v, want it on the line for Logs Insights", got[0][emfFunctionDimension])
	}
}

// TestADurationOnlyLineCarriesNoPerFunctionSet: a clean invoke flush must not mint per-function metrics.
func TestADurationOnlyLineCarriesNoPerFunctionSet(t *testing.T) {
	cfg := testConfig()
	cfg.selfFunctionName = "acme-dev-searchFlights"

	b, _ := newTestBuffer(t, cfg)

	var line map[string]any
	if err := json.Unmarshal(b.emfLine(counters{flushDuration: time.Millisecond}, time.Now()), &line); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	defs := emfDefsOf(t, line)
	if len(defs) != 1 || defs[0].(map[string]any)["Dimensions"] != "[[]]" {
		t.Fatalf("a duration-only line declares %v, want FlushDuration on [[]] alone", defs)
	}

	cfg.streamName = ""
	smoke, _ := newTestBuffer(t, cfg)

	if got := smoke.emfLine(counters{flushDuration: time.Millisecond}, time.Now()); got != nil {
		t.Fatalf("FlushDuration was emitted without a stream: %s", got)
	}
}

// TestOnlyAnInvokeFlushThatCarriedRecordsReportsItsDuration: an empty or final flush is not the billed
// hold the FlushDuration percentile alarm reads.
func TestOnlyAnInvokeFlushThatCarriedRecordsReportsItsDuration(t *testing.T) {
	lines := emfLines(t)

	b, _ := newTestBuffer(t, testConfig())
	b.markDegraded("telemetry-unavailable")
	b.flush(context.Background(), "invoke")
	b.add([]byte(`{"id":"a"}`))
	b.flush(context.Background(), "shutdown")

	for _, line := range lines() {
		if _, ok := emfDeclared(t, line)[emfFlushDuration]; ok {
			t.Fatalf("a flush the hold metric does not cover reported FlushDuration: %v", line)
		}
	}
}

// TestNoStreamMeansNoFleetMetrics: the publish smoke runs without a stream, so its SHUTDOWN always books
// one undeliverable record — on the fleet set, every layer publish would page.
func TestNoStreamMeansNoFleetMetrics(t *testing.T) {
	cfg := testConfig()
	cfg.streamName = ""
	cfg.selfFunctionName = "observability-extension-smoke-1"

	b, _ := newTestBuffer(t, cfg)

	var line map[string]any
	if err := json.Unmarshal(b.emfLine(counters{delivery: 1}, time.Now()), &line); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	if sets := emfDimensionSets(t, line); fmt.Sprint(sets) != "[[FunctionName]]" {
		t.Fatalf("dimension sets = %v, want only [FunctionName] without a stream", sets)
	}

	report := initReport{InitializationType: "on-demand"}
	report.Metrics.DurationMs = 100

	if got := b.initReportLine(report, "", time.Now()); got != nil {
		t.Fatalf("InitDuration was emitted without a stream: %s", got)
	}

	cfg.selfFunctionName = ""
	anonymous, _ := newTestBuffer(t, cfg)

	if got := anonymous.emfLine(counters{delivery: 1}, time.Now()); got != nil {
		t.Fatalf("a line with no dimension set left was emitted: %s", got)
	}
}

// waitUntil polls cond for up to a second.
func waitUntil(t *testing.T, what string, cond func() bool) {
	t.Helper()

	for deadline := time.Now().Add(time.Second); time.Now().Before(deadline); time.Sleep(time.Millisecond) {
		if cond() {
			return
		}
	}

	t.Fatalf("timed out waiting for %s", what)
}

func deliveredCount(stub *stubSink) int {
	total := 0
	for _, batch := range stub.deliveredBatches() {
		total += len(batch)
	}

	return total
}

// TestSlicesPastTheHighWaterMarkAreDeliveredBeforeRuntimeDone: a long invocation's slices must not pile
// up until the caps refuse its tail; each one past the mark goes out while the handler still runs.
func TestSlicesPastTheHighWaterMarkAreDeliveredBeforeRuntimeDone(t *testing.T) {
	lines := emfLines(t)

	cfg := testConfig()
	cfg.highWaterRecords = cfg.maxBufferRecords / highWaterDivisor

	b, stub := newTestBuffer(t, cfg)

	const slices, perSlice = 6, 30

	for i := range slices {
		var body strings.Builder

		body.WriteString("[")

		for j := range perSlice {
			if j > 0 {
				body.WriteString(",")
			}

			fmt.Fprintf(&body, `{"id":"s%d-%d"}`, i, j)
		}

		body.WriteString("]")

		if _, rejected := b.add([]byte(body.String())); rejected != 0 {
			t.Fatalf("slice %d: %d records refused at the caps", i, rejected)
		}

		// The handler works between slices; the in-flight delivery ends in that gap.
		waitUntil(t, "the high-water flush to settle", func() bool {
			b.mu.Lock()
			defer b.mu.Unlock()

			return b.selfFlushDone == nil
		})
	}

	if got := deliveredCount(stub); got < (slices-1)*perSlice {
		t.Fatalf("only %d of %d records went out before runtimeDone", got, slices*perSlice)
	}

	b.flush(context.Background(), "invoke")

	if got := deliveredCount(stub); got != slices*perSlice {
		t.Fatalf("delivered %d records in total, want %d", got, slices*perSlice)
	}

	for _, line := range lines() {
		if len(emfDeclared(t, line)) != 1 {
			t.Fatalf("a mid-invocation flush reported something other than the invoke flush's duration: %v", line)
		}
	}
}

// gatedSink holds every delivery until released, so a flush can be caught in flight.
type gatedSink struct {
	stubSink
	entered chan struct{}
	release chan struct{}
}

func (g *gatedSink) deliver(ctx context.Context, records [][]byte) [][]byte {
	select {
	case g.entered <- struct{}{}:
	default:
	}

	<-g.release

	return g.stubSink.deliver(ctx, records)
}

// TestTheRuntimeDoneFlushWaitsForAnInFlightHighWaterFlush: the two flushes must neither send a record
// twice nor let the invoke flush finish (and /next freeze the sandbox) under a delivery still running.
func TestTheRuntimeDoneFlushWaitsForAnInFlightHighWaterFlush(t *testing.T) {
	cfg := testConfig()
	cfg.highWaterRecords = 2

	gate := &gatedSink{entered: make(chan struct{}, 1), release: make(chan struct{})}
	b := newBuffer(cfg, nil)
	b.deliverFn = gate.deliver

	b.add([]byte(`[{"id":"a"},{"id":"b"}]`))
	<-gate.entered

	b.add([]byte(`{"id":"c"}`))

	invokeDone := make(chan struct{})

	go func() {
		b.flush(context.Background(), "invoke")
		close(invokeDone)
	}()

	select {
	case <-invokeDone:
		t.Fatal("the invoke flush finished while a high-water delivery was still in flight")
	case <-time.After(50 * time.Millisecond):
	}

	close(gate.release)
	<-invokeDone

	seen := map[string]int{}
	for _, batch := range gate.deliveredBatches() {
		for _, rec := range batch {
			seen[string(rec)]++
		}
	}

	if len(seen) != 3 {
		t.Fatalf("delivered %v, want a, b and c", seen)
	}

	for rec, n := range seen {
		if n != 1 {
			t.Fatalf("%q was sent %d times", rec, n)
		}
	}
}

// TestAnInvokeFlushThatWaitedOutItsBudgetLeavesTheRecords: the wait for a slow high-water flush is no
// Firehose fault — delivering on the expired context would fail and count against the breaker.
func TestAnInvokeFlushThatWaitedOutItsBudgetLeavesTheRecords(t *testing.T) {
	cfg := testConfig()
	cfg.highWaterRecords = 2

	gate := &gatedSink{entered: make(chan struct{}, 1), release: make(chan struct{})}
	b := newBuffer(cfg, nil)
	b.deliverFn = gate.deliver

	b.add([]byte(`[{"id":"a"},{"id":"b"}]`))
	<-gate.entered

	b.add([]byte(`{"id":"c"}`))

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()

	b.flush(ctx, "invoke")

	if got := len(gate.deliveredBatches()); got != 0 {
		t.Fatalf("the invoke flush delivered %d batches on an expired budget", got)
	}

	close(gate.release)
	b.flush(context.Background(), "invoke")

	seen := map[string]int{}
	for _, batch := range gate.deliveredBatches() {
		for _, rec := range batch {
			seen[string(rec)]++
		}
	}

	if len(seen) != 3 {
		t.Fatalf("delivered %v, want a, b and c once the next flush ran", seen)
	}
}
