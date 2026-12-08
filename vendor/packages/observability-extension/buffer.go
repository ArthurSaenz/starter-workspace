package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"sync"
	"time"
)

// maxRecordBytes is Firehose's per-record ceiling (1000 KiB before base64). The
// billed unit is the PACK, so this bounds a pack; it is still checked per record at add() because a
// single record over the ceiling can never be delivered in any pack, so it's dropped and counted
// rather than riding a pack that Firehose would reject whole.
const maxRecordBytes = 1000 * 1024

// maxSubRecordsPerPack is Firehose's deaggregation cap: "Record deaggregation by JSON or by delimiter
// is capped at 500 per record." It is a DIFFERENT limit on a different axis from sink.go's
// maxBatchRecords (entries per PutRecordBatch call) that happens to carry the same number — moving
// one does not move the other.
const maxSubRecordsPerPack = 500

// maxCarryAttempts bounds how many consecutive flushes a batch may ride before it's written off as
// delivery loss, so a Firehose outage doesn't get reported as a buffer-size problem.
const maxCarryAttempts = 5

// buffer holds accepted records until a flush delivers them. Records are stored already framed
// (json + '\n') so the flush path does no per-record work.
type buffer struct {
	cfg config

	// deliverFn is injected rather than calling *sink directly so delivery failure is testable; it
	// returns the records it could NOT deliver.
	deliverFn func(context.Context, [][]byte) [][]byte

	// sink is retained only to ask whether delivery is possible at all.
	sink *sink

	mu      sync.Mutex
	records [][]byte
	bytes   int

	// inflightBytes/inflightRecords are batches a flush has taken but not yet settled. They count
	// against the caps, or new records refill the buffer while a failing batch is carried back and the
	// real footprint grows to a multiple of maxBufferBytes.
	inflightBytes   int
	inflightRecords int

	// consecutiveCarries counts flushes that ended with something undelivered, reset by a clean one;
	// bounds how long a batch may ride a sink that's nominally ready but persistently failing.
	consecutiveCarries int

	// Counters are the ONLY evidence of loss — nothing throws, since the handler that produced the
	// records is gone by delivery time. Reported as CloudWatch EMF on stdout at the next flush,
	// NOT as lake records: an alarm can read a CloudWatch metric, and nothing can alarm on a row in S3.
	droppedOversize  int
	droppedOverflow  int
	droppedDelivery  int
	droppedMalformed int
	// droppedIngress counts BODIES refused at the ingress ceiling, not records: the body was never
	// parsed, so how many records it held is unknowable. One body is at least one record lost.
	droppedIngress int
	accepted       int

	// degradedPending marks that the receiver could not bind and this hasn't been reported yet;
	// emitted ONCE since the state never changes back.
	degradedPending bool
	degradedReason  string

	// functionVersion and accountID come from the Extensions API register response, set once after
	// registration — there's no env var equivalent loadConfig could have read at construction time.
	functionVersion string
	accountID       string

	// selfFlushDone is non-nil while a high-water flush is in flight and closed when it ends; every
	// other flush waits on it, so a carry-back can never interleave with the runtimeDone flush.
	selfFlushDone chan struct{}

	// handedOver is an edge notification (depth 1) that a POST arrived; the runtimeDone wait reads it
	// as "the handler has finished emitting" and stops holding for a runtimeDone that may never come.
	handedOver chan struct{}
}

func newBuffer(cfg config, s *sink) *buffer {
	b := &buffer{cfg: cfg, records: make([][]byte, 0, 64), handedOver: make(chan struct{}, 1)}

	if s != nil {
		b.sink = s
		b.deliverFn = s.deliver
	}

	return b
}

// add ingests one POSTed payload, either a single canonical record or an array of them. Returns
// (accepted, rejected) so the ack can carry counts for the SDK to reconcile against what it emitted.
func (b *buffer) add(body []byte) (int, int) {
	records, err := splitRecords(body)
	if err != nil {
		// Own counter, not droppedOversize — "not JSON" and "too big to send" have different fixes.
		b.mu.Lock()
		b.droppedMalformed++
		b.mu.Unlock()

		return 0, 1
	}

	var accepted, rejected int

	b.mu.Lock()

	// Asked once, at the first cap drop: a buffer filling while the breaker skips delivery is an
	// outage, not a sizing problem, and booking it as overflow would point triage at the caps.
	breakerChecked, breakerOpen := false, false

	for _, rec := range records {
		// Only an object is a record: JSON deaggregation splits consecutive objects, so a bare null,
		// number, string or nested array would corrupt the pack it rides in.
		if len(rec) == 0 || rec[0] != '{' {
			b.droppedMalformed++
			rejected++

			continue
		}

		framed := append(append([]byte{}, rec...), '\n')

		if len(framed) > maxRecordBytes {
			b.droppedOversize++
			rejected++

			continue
		}

		// A pathological producer must not OOM the sandbox and take the function with it.
		if b.bytes+b.inflightBytes+len(framed) > b.cfg.maxBufferBytes ||
			len(b.records)+b.inflightRecords >= b.cfg.maxBufferRecords {
			if !breakerChecked {
				breakerChecked, breakerOpen = true, b.sink.breakerOpen(time.Now())
			}

			if breakerOpen {
				b.droppedDelivery++
			} else {
				b.droppedOverflow++
			}

			rejected++

			continue
		}

		b.records = append(b.records, framed)
		b.bytes += len(framed)
		b.accepted++
		accepted++
	}

	var selfFlush chan struct{}
	if b.selfFlushDone == nil && b.aboveHighWaterLocked() {
		selfFlush = make(chan struct{})
		b.selfFlushDone = selfFlush
	}

	b.mu.Unlock()

	// Never inline: the ack must not wait on Firehose.
	if selfFlush != nil {
		go b.flushHighWater(selfFlush)
	}

	b.notifyHandover()

	return accepted, rejected
}

// flushReasonHighWater names the mid-invocation flush; see highWaterDivisor.
const flushReasonHighWater = "high-water"

func (b *buffer) aboveHighWaterLocked() bool {
	return (b.cfg.highWaterRecords > 0 && len(b.records) >= b.cfg.highWaterRecords) ||
		(b.cfg.highWaterBytes > 0 && b.bytes >= b.cfg.highWaterBytes)
}

// flushHighWater runs one flush under the configured budget and releases the single in-flight slot.
func (b *buffer) flushHighWater(done chan struct{}) {
	defer func() {
		b.mu.Lock()
		b.selfFlushDone = nil
		b.mu.Unlock()
		close(done)
	}()

	b.flushWithin(b.cfg.flushBudget, flushReasonHighWater)
}

// awaitSelfFlush waits out an in-flight high-water flush, at most until ctx ends.
func (b *buffer) awaitSelfFlush(ctx context.Context) {
	b.mu.Lock()
	done := b.selfFlushDone
	b.mu.Unlock()

	if done == nil {
		return
	}

	select {
	case <-done:
	case <-ctx.Done():
	}
}

func (b *buffer) notifyHandover() {
	select {
	case b.handedOver <- struct{}{}:
	default:
	}
}

// clearHandover drops a notification left by an earlier invocation's late POST.
func (b *buffer) clearHandover() {
	select {
	case <-b.handedOver:
	default:
	}
}

// countIngressRefusal books a body refused at the ingress ceiling; without it the DroppedRecords
// alarm could not see the loss.
func (b *buffer) countIngressRefusal() {
	b.mu.Lock()
	b.droppedIngress++
	b.mu.Unlock()
}

// markDegraded records that this process cannot do its job, so the next flush can say so.
func (b *buffer) markDegraded(reason string) {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.degradedPending = true
	b.degradedReason = reason
}

// setIdentity attaches the function attribution the Extensions API handed back at registration.
func (b *buffer) setIdentity(functionVersion, accountID string) {
	b.mu.Lock()
	defer b.mu.Unlock()

	b.functionVersion = functionVersion
	b.accountID = accountID
}

// flushWithin flushes under an explicit budget, so a near-deadline invocation doesn't get the full
// configured budget. A non-positive budget SKIPS the flush rather
// than running past an already-expired deadline — records just ride the next flush.
func (b *buffer) flushWithin(budget time.Duration, reason string) {
	if budget <= 0 {
		if b.pending() {
			logf("flush(%s): skipped, the deadline leaves no budget — records ride the next flush", reason)
		}

		return
	}

	ctx, cancel := context.WithTimeout(context.WithValue(context.Background(), flushBudgetKey{}, budget), budget)
	defer cancel()

	b.flush(ctx, reason)
}

// pending reports whether a flush would have anything to do.
func (b *buffer) pending() bool {
	b.mu.Lock()
	defer b.mu.Unlock()

	return len(b.records) > 0 || b.hasCountersLocked()
}

// isFinalFlush names the flushes after which the environment is gone (see run).
func isFinalFlush(reason string) bool {
	switch reason {
	case "shutdown", "signal", "cancelled":
		return true
	default:
		return false
	}
}

// flush delivers everything currently buffered. Safe to call concurrently and from any phase.
func (b *buffer) flush(ctx context.Context, reason string) {
	defer func() {
		if r := recover(); r != nil {
			logf("PANIC contained in flush(%s): %v", reason, r)
		}
	}()

	started := time.Now()
	final := isFinalFlush(reason)

	// Inside the timed span: the invoke flush's wait on a mid-invocation delivery is billed hold too.
	if reason != flushReasonHighWater {
		b.awaitSelfFlush(ctx)

		// The wait spent this flush's whole budget: delivering now would fail on an expired context and
		// count against the breaker with no Firehose fault. The records ride the next flush.
		if !final && ctx.Err() != nil {
			return
		}
	}

	b.mu.Lock()

	if len(b.records) == 0 && !b.hasCountersLocked() {
		b.mu.Unlock()

		return
	}

	// The last flushes of the environment go out regardless — nothing comes after them to carry to.
	// A skipped flush still reports: the cooldown can run for minutes, and the loss it causes is
	// exactly what the counters exist to show.
	if !final && b.sink.breakerOpen(started) {
		if !b.hasCountersLocked() {
			b.mu.Unlock()

			return
		}

		skipped := b.snapshotCountersLocked()
		b.mu.Unlock()
		b.emitSelfMetrics(skipped)

		return
	}

	batch := b.records
	batchBytes := b.bytes
	b.records = make([][]byte, 0, 64)
	b.bytes = 0
	b.inflightBytes += batchBytes
	b.inflightRecords += len(batch)

	counters := b.snapshotCountersLocked()

	b.mu.Unlock()

	// Called with b.mu held. Settled exactly once — in the carry's own critical section, or by the
	// defer on every other exit, panic included: a leaked in-flight count would shrink the caps forever.
	settled := false
	settleInflightLocked := func() {
		if settled {
			return
		}

		settled = true
		b.inflightBytes -= batchBytes
		b.inflightRecords -= len(batch)
	}

	defer func() {
		b.mu.Lock()
		settleInflightLocked()
		b.mu.Unlock()
	}()

	// Straight to CloudWatch, never into `batch`: the counters exist to report telemetry loss, so
	// routing them through the same Firehose that just lost telemetry is the one path guaranteed to
	// lose them too. It also retires the self-feeding cycle the old code needed a selfMetricCount to
	// break — synthesised records can no longer be booked as delivery loss, because there are none.
	// Emitted AFTER delivery: a final flush has no later flush to report what it lost, and an invoke
	// flush's duration is only known once it ends.
	defer func() {
		// Only an invoke flush that carried records: it is the billed hold before /next, and the empty
		// ones (~0 ms) would only drag the percentile the hold alarm reads.
		if reason == "invoke" && len(batch) > 0 {
			counters.flushDuration = time.Since(started)
		}

		b.emitSelfMetrics(counters)
	}()

	// A counters-only flush has nothing to deliver. Returning here keeps consecutiveCarries meaning
	// "consecutive flushes that carried records", rather than letting an empty delivery reset it.
	if len(batch) == 0 {
		return
	}

	// No sink wired means nothing can be delivered — count the whole batch as lost.
	failed := batch
	if b.deliverFn != nil {
		failed = b.deliverFn(ctx, batch)
	}

	if len(failed) == 0 {
		b.mu.Lock()
		b.consecutiveCarries = 0
		b.mu.Unlock()

		return
	}

	if final {
		counters.delivery += len(failed)

		logf("flush(%s): %d records undelivered with no flush left to carry them — counted as delivery loss",
			reason, len(failed))

		return
	}

	// Carry only the records that ACTUALLY failed. A record Firehose accepted before the response was
	// lost is resent and DOES duplicate at rest; the Athena v_*_dedup views collapse it on
	// (dt, service, eventId).
	if !b.canDeliver() {
		// Every entry is a real record now that the counters ride CloudWatch instead of the batch.
		lostRecords := len(failed)

		if lostRecords > 0 {
			b.mu.Lock()
			b.droppedDelivery += lostRecords
			b.mu.Unlock()
		}

		logf("flush(%s): %d records undeliverable (no usable sink) — counted as delivery loss, not carried",
			reason, lostRecords)

		return
	}

	b.mu.Lock()

	// Reset on PROGRESS, not perfection — partial Firehose failure is the expected, retryable case
	// this ladder exists for, and the cap must fire only when NOTHING is getting through.
	if len(failed) < len(batch) {
		b.consecutiveCarries = 0
	} else {
		b.consecutiveCarries++
	}

	// A sink that's READY but persistently refusing needs its own cap, or a Firehose outage just
	// fills the buffer and books droppedOverflow — misattributing an outage to buffer sizing.
	if b.consecutiveCarries > maxCarryAttempts {
		lostRecords := len(failed)

		b.droppedDelivery += lostRecords
		b.consecutiveCarries = 0
		b.mu.Unlock()

		logf("flush(%s): %d records still undelivered after %d attempts — counted as delivery loss, not carried",
			reason, lostRecords, maxCarryAttempts)

		return
	}

	// Same critical section as the re-append, or add() briefly sees the carried bytes twice.
	settleInflightLocked()
	b.records = append(failed, b.records...)

	// Recompute from scratch — adding carried lengths to the running total would double-count
	// anything a concurrent add() appended while the flush was unlocked.
	b.bytes = 0
	for _, rec := range b.records {
		b.bytes += len(rec)
	}
	b.mu.Unlock()

	logf("flush(%s): %d/%d undelivered, carried to next flush", reason, len(failed), len(batch))
}

// canDeliver reports whether a flush has anywhere to deliver to.
func (b *buffer) canDeliver() bool {
	return b.deliverFn != nil && (b.sink == nil || b.sink.ready)
}

type counters struct {
	oversize  int
	overflow  int
	delivery  int
	malformed int
	ingress   int
	accepted  int

	degraded       bool
	degradedReason string

	// flushDuration is zero when the flush is not one the hold metric covers (see flush).
	flushDuration time.Duration

	// Carried in the snapshot, not read from the buffer at build time, so emitSelfMetrics touches
	// nothing a concurrent goroutine may be writing.
	functionVersion string
	accountID       string
}

func (b *buffer) hasCountersLocked() bool {
	return b.droppedOversize > 0 || b.droppedOverflow > 0 || b.droppedDelivery > 0 ||
		b.droppedMalformed > 0 || b.droppedIngress > 0 || b.degradedPending
}

func (b *buffer) snapshotCountersLocked() counters {
	c := counters{
		oversize:        b.droppedOversize,
		overflow:        b.droppedOverflow,
		delivery:        b.droppedDelivery,
		malformed:       b.droppedMalformed,
		ingress:         b.droppedIngress,
		accepted:        b.accepted,
		degraded:        b.degradedPending,
		degradedReason:  b.degradedReason,
		functionVersion: b.functionVersion,
		accountID:       b.accountID,
	}

	b.droppedOversize = 0
	b.droppedOverflow = 0
	b.droppedDelivery = 0
	b.droppedMalformed = 0
	b.droppedIngress = 0
	b.accepted = 0

	// Cleared, not the reason — consumed once, but the reason stays readable for diagnostics.
	b.degradedPending = false

	return c
}

// Self-metrics are CloudWatch metrics, not lake records. Anything the extension writes to stdout
// lands in the FUNCTION's CloudWatch log group, and CloudWatch extracts Embedded Metric Format lines
// from that log group automatically — no PutMetricData call, no extra IAM grant, and no network hop
// on the flush path. Lake rows would put the only evidence of telemetry loss into the very pipeline
// that was losing telemetry, where no alarm could read it either. It also keeps the at-rest metric
// schema out of Go entirely, so keep lake envelope literals out of this file.
const (
	// emfNamespaceFallback is what a binary built without -X main.emfNamespace emits.
	emfNamespaceFallback = "Unconfigured/Extension"

	// emfFunctionDimension attributes a drop to one of the ~160 functions. CamelCase deliberately:
	// these are CloudWatch dimension names, not Hive MAP keys, so the lower-casing rule the lake rows
	// lived under does not apply here.
	emfFunctionDimension = "FunctionName"

	emfUnitCount = "Count"
)

// emfNamespace groups these metrics in CloudWatch and has nothing to do with any lake column. The
// build injects it (-ldflags -X main.emfNamespace=…, see the Makefile); the CloudWatch alarms read
// this exact literal, so changing it silently unhooks them.
var emfNamespace string

// A hand-built binary has no namespace. Falling back instead of exiting: an exit here is read by
// Lambda as extension failure and would recycle every attached function's execution environment.
func init() {
	useEmfNamespaceFallback()
}

func useEmfNamespaceFallback() {
	if emfNamespace != "" {
		return
	}

	emfNamespace = emfNamespaceFallback

	logf("emfNamespace not set at build time, using %q", emfNamespaceFallback)
}

// Metric names. DroppedRecords is the aggregate the alarm reads; the five reasons are the breakdown
// triage needs once it fires.
const (
	emfDroppedRecords   = "DroppedRecords"
	emfDroppedOversize  = "DroppedOversize"
	emfDroppedOverflow  = "DroppedOverflow"
	emfDroppedDelivery  = "DroppedDelivery"
	emfDroppedMalformed = "DroppedMalformed"
	emfDroppedIngress   = "DroppedIngress"
	emfAcceptedRecords  = "AcceptedRecords"
	emfDegraded         = "Degraded"

	// emfFlushDuration is the post-invoke flush's wall time: what the extension holds the sandbox,
	// billed, before /next. observability-alarms.tf reads this literal.
	emfFlushDuration = "FlushDuration"

	// emfInitDuration is the cold-start Init time from platform.initReport, one datapoint per Init.
	// observability-alarms.tf reads this literal and the InitType dimension.
	emfInitDuration      = "InitDuration"
	emfInitTypeDimension = "InitType"
	emfUnitMilliseconds  = "Milliseconds"
)

type emfMetricDef struct {
	Name string `json:"Name"`
	Unit string `json:"Unit"`
}

type emfMetricSet struct {
	Namespace  string         `json:"Namespace"`
	Dimensions [][]string     `json:"Dimensions"`
	Metrics    []emfMetricDef `json:"Metrics"`
}

type emfDirective struct {
	Timestamp         int64          `json:"Timestamp"`
	CloudWatchMetrics []emfMetricSet `json:"CloudWatchMetrics"`
}

// emfOut is a variable only so tests can capture the stream; production never reassigns it. emfMu
// keeps two concurrent flushes from interleaving their lines, which would leave CloudWatch unable to
// extract either.
var (
	emfMu  sync.Mutex
	emfOut io.Writer = os.Stdout
)

// emitSelfMetrics writes one flush's counters to stdout as EMF. Stdout, not logf's stderr: both reach
// the same log group, but keeping the machine-readable line off the human-readable stream means a
// diagnostic message can never be mistaken for a metric line.
func (b *buffer) emitSelfMetrics(c counters) {
	line := b.emfLine(c, time.Now())
	if line == nil {
		return
	}

	emfMu.Lock()
	defer emfMu.Unlock()

	if _, err := emfOut.Write(append(line, '\n')); err != nil {
		logf("could not write the self-metric EMF line: %v", err)
	}
}

// emfLine renders the counters as one EMF log line, or nil when there is nothing to report. Kept pure
// and separate from the write so the shape is assertable without capturing a stream.
func (b *buffer) emfLine(c counters, at time.Time) []byte {
	// Nothing went wrong => nothing to say; `accepted` alone is deliberately not a reason to emit, and
	// the alarms read a missing datapoint as not-breaching, so silence here is not ambiguous.
	if c.oversize == 0 && c.overflow == 0 && c.delivery == 0 && c.malformed == 0 && c.ingress == 0 &&
		!c.degraded && c.flushDuration <= 0 {
		return nil
	}

	dropped := c.oversize + c.overflow + c.delivery + c.malformed + c.ingress

	line := make(map[string]any, 14)
	defs := make([]emfMetricDef, 0, 9)

	// A declared metric MUST have a value on the same line, so declaration and value move together.
	put := func(name, unit string, value int, always bool) {
		if value == 0 && !always {
			return
		}

		defs = append(defs, emfMetricDef{Name: name, Unit: unit})
		line[name] = value
	}

	put(emfDroppedRecords, emfUnitCount, dropped, false)
	put(emfDroppedOversize, emfUnitCount, c.oversize, false)
	put(emfDroppedOverflow, emfUnitCount, c.overflow, false)
	put(emfDroppedDelivery, emfUnitCount, c.delivery, false)
	put(emfDroppedMalformed, emfUnitCount, c.malformed, false)
	put(emfDroppedIngress, emfUnitCount, c.ingress, false)

	// The denominator, published whenever a drop fired INCLUDING at zero: "2 dropped" is not
	// actionable without knowing whether the flush held 3 records or 30,000, and an accepted count of
	// zero is the sharpest version of that answer.
	// Not on a duration-only line: a per-invoke AcceptedRecords would be one more billed custom metric
	// per function, answering a question no alarm asks.
	if dropped > 0 || c.degraded {
		put(emfAcceptedRecords, emfUnitCount, c.accepted, dropped > 0)
	}

	if c.degraded {
		// A count of occurrences, 1 per sandbox entering a degraded state, not 1 per flush while in it:
		// each condition is a one-shot transition (telemetry-silent can even recover), so per-flush would
		// scale the Sum with traffic and keep reporting a sandbox that is fine again.
		put(emfDegraded, emfUnitCount, 1, true)
	}

	// TWO dimension sets in ONE line, deliberately:
	//   * [FunctionName] — per-function, which is what triage needs;
	//   * []            — the fleet aggregate, which is the only thing a SINGLE alarm can read.
	// CloudWatch metric alarms reject SEARCH() and Metrics Insights accepts only a single `=`, so
	// without the dimensionless set an alarm would have to name every function in the fleet up front.
	dimensions := [][]string{{}}

	// No stream means no fleet member — the publish smoke (Makefile), whose SHUTDOWN always books its
	// one undeliverable record: the fleet set would page on every layer publish.
	if b.cfg.streamName == "" {
		dimensions = nil
	}

	if b.cfg.selfFunctionName != "" {
		// A dimension whose value is empty invalidates the whole EMF line, so the per-function set is
		// added only when there is a name to put in it.
		dimensions = append([][]string{{emfFunctionDimension}}, dimensions...)
		line[emfFunctionDimension] = b.cfg.selfFunctionName
	}

	var sets []emfMetricSet

	if len(defs) > 0 && len(dimensions) > 0 {
		sets = append(sets, emfMetricSet{Namespace: emfNamespace, Dimensions: dimensions, Metrics: defs})
	}

	// Fleet set ONLY, in its own directive: present on every invoke, a [FunctionName] set would be ~160
	// always-live custom metrics per env for a percentile only the dimensionless alarm reads. The
	// FunctionName property above still lets Logs Insights break it down per function.
	if c.flushDuration > 0 && b.cfg.streamName != "" {
		sets = append(sets, emfMetricSet{
			Namespace:  emfNamespace,
			Dimensions: [][]string{{}},
			Metrics:    []emfMetricDef{{Name: emfFlushDuration, Unit: emfUnitMilliseconds}},
		})
		line[emfFlushDuration] = float64(c.flushDuration) / float64(time.Millisecond)
	}

	if len(sets) == 0 {
		return nil
	}

	// PROPERTIES, not dimensions: every additional dimension set is a separately billed custom metric,
	// and these three answer "which one" during triage, which Logs Insights reads off the same line.
	if c.functionVersion != "" {
		line["FunctionVersion"] = c.functionVersion
	}

	if c.accountID != "" {
		line["AccountId"] = c.accountID
	}

	if c.degraded && c.degradedReason != "" {
		line["DegradedReason"] = c.degradedReason
	}

	line["_aws"] = emfDirective{Timestamp: at.UnixMilli(), CloudWatchMetrics: sets}

	encoded, err := json.Marshal(line)
	if err != nil {
		logf("could not encode the self-metric EMF line (%v) — this flush's loss counters are lost", err)

		return nil
	}

	return encoded
}

// emitInitReport writes one Init's duration to stdout as EMF, so a cold-start regression reaches an alarm
// instead of waiting for someone to read REPORT lines.
func (b *buffer) emitInitReport(r initReport) {
	b.mu.Lock()
	functionVersion := b.functionVersion
	b.mu.Unlock()

	line := b.initReportLine(r, functionVersion, time.Now())
	if line == nil {
		return
	}

	emfMu.Lock()
	defer emfMu.Unlock()

	if _, err := emfOut.Write(append(line, '\n')); err != nil {
		logf("could not write the init-duration EMF line: %v", err)
	}
}

// initReportLine renders one Init as an EMF line. InitType is the ONLY dimension: a per-function set on a
// metric emitted by every cold start would be a billed custom metric per function, and the alarm needs
// on-demand apart from provisioned Inits, which run ahead of any request. Which function is a property
// Logs Insights reads off the same line.
func (b *buffer) initReportLine(r initReport, functionVersion string, at time.Time) []byte {
	// Every set here is fleet-wide, so a function outside the fleet (no stream, see emfLine) emits none.
	if b.cfg.streamName == "" {
		return nil
	}

	line := map[string]any{emfInitDuration: r.Metrics.DurationMs}
	dimensions := [][]string{{}}

	// A dimension whose value is empty invalidates the whole EMF line.
	if r.InitializationType != "" {
		dimensions = [][]string{{emfInitTypeDimension}}
		line[emfInitTypeDimension] = r.InitializationType
	}

	for key, value := range map[string]string{
		emfFunctionDimension: b.cfg.selfFunctionName,
		"FunctionVersion":    functionVersion,
		"Phase":              r.Phase,
		"Status":             r.Status,
		"ErrorType":          r.ErrorType,
	} {
		if value != "" {
			line[key] = value
		}
	}

	line["_aws"] = emfDirective{
		Timestamp: at.UnixMilli(),
		CloudWatchMetrics: []emfMetricSet{{
			Namespace:  emfNamespace,
			Dimensions: dimensions,
			Metrics:    []emfMetricDef{{Name: emfInitDuration, Unit: emfUnitMilliseconds}},
		}},
	}

	encoded, err := json.Marshal(line)
	if err != nil {
		logf("could not encode the init-duration EMF line: %v", err)

		return nil
	}

	return encoded
}

// pack is one Firehose API record: the concatenation of newline-framed sub-records the stream's
// RecordDeAggregation processor (SubRecordType = JSON) splits apart again before the transform
// Lambda, which therefore sees no change. It keeps its sub-records because loss accounting counts
// CANONICAL records, not API records: a rejected pack must hand back the records it carried.
type pack struct {
	data    []byte
	records [][]byte
}

// packRecords concatenates consecutive framed records into as few API records as the two ceilings
// allow. Firehose bills the number of records SENT TO THE SERVICE times each record's size rounded
// up to 5 KB, and deaggregation happens after that boundary, so 15 canonical records of ~330 B are
// billed as one 5 KB unit instead of fifteen.
//
// Bounded by BOTH ceilings, whichever binds first:
//   - <= maxSubRecordsPerPack sub-records, or the deaggregator silently mis-parses the record;
//   - <= maxRecordBytes bytes, the per-record ceiling that packing moves from the record to the
//     pack. At ~330 B the count usually binds first, but one large record can flip that.
//
// The wire is ALREADY newline-framed (add() frames every record as json + '\n'), so packing is
// concatenation, not reserialization. A single record over maxRecordBytes cannot appear here: add()
// drops it as droppedOversize, which is why a pack of one is always within the ceiling.
func packRecords(records [][]byte) []pack {
	if len(records) == 0 {
		return nil
	}

	out := make([]pack, 0, len(records)/maxSubRecordsPerPack+1)

	var current pack

	for _, rec := range records {
		exceeds := len(current.records) >= maxSubRecordsPerPack || len(current.data)+len(rec) > maxRecordBytes
		if len(current.records) > 0 && exceeds {
			out = append(out, current)
			current = pack{}
		}

		// Fresh backing arrays per pack (current is zeroed above), so no pack aliases another's bytes.
		current.data = append(current.data, rec...)
		current.records = append(current.records, rec)
	}

	if len(current.records) > 0 {
		out = append(out, current)
	}

	return out
}

// unpack expands packs back into the framed records they carry, so an undelivered pack is carried and
// counted as the individual records it was built from.
func unpack(packs []pack) [][]byte {
	if len(packs) == 0 {
		return nil
	}

	out := make([][]byte, 0, len(packs))
	for _, p := range packs {
		out = append(out, p.records...)
	}

	return out
}

// splitRecords accepts either a single JSON object or an array, returning each element's raw
// encoding. Each element is framed individually by add(); packRecords then decides how many share one
// Firehose API record. An ARRAY must never reach the wire: Firehose's JSON deaggregation rejects
// `[{...},{...}]` and accepts only consecutive or newline-delimited objects.
func splitRecords(body []byte) ([][]byte, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		return nil, nil
	}

	if trimmed[0] == '[' {
		var items []json.RawMessage
		if err := json.Unmarshal(trimmed, &items); err != nil {
			return nil, err
		}

		out := make([][]byte, 0, len(items))
		for _, item := range items {
			out = append(out, bytes.TrimSpace(item))
		}

		return out, nil
	}

	var single json.RawMessage
	if err := json.Unmarshal(trimmed, &single); err != nil {
		return nil, err
	}

	return [][]byte{bytes.TrimSpace(single)}, nil
}

// flushBudgetKey carries the budget flushWithin gave a flush, so deliver judges slowness against it.
type flushBudgetKey struct{}
