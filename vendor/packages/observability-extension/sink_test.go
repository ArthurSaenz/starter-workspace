package main

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/service/firehose"
	"github.com/aws/aws-sdk-go-v2/service/firehose/types"
	"github.com/aws/smithy-go"
)

// TestChunkPacksRespectsBothCeilings pins the PutRecordBatch ceilings, which count PACKS —
// a chunk of 500 packs may carry a quarter of a million canonical records.
func TestChunkPacksRespectsBothCeilings(t *testing.T) {
	many := make([]pack, 0, maxBatchRecords+10)

	for range maxBatchRecords + 10 {
		framed := []byte("{\"a\":1}\n")
		many = append(many, pack{data: framed, records: [][]byte{framed}})
	}

	chunks := chunkPacks(many)

	if len(chunks) != 2 {
		t.Fatalf("want 2 chunks by record count, got %d", len(chunks))
	}

	if len(chunks[0]) != maxBatchRecords {
		t.Fatalf("first chunk has %d packs, want %d", len(chunks[0]), maxBatchRecords)
	}

	big := []pack{{data: make([]byte, maxBatchBytes-10)}, {data: make([]byte, 100)}}
	if got := len(chunkPacks(big)); got != 2 {
		t.Fatalf("want 2 chunks by byte ceiling, got %d", got)
	}
}

// framedRecords builds n framed records of exactly `size` bytes each (trailing newline included), so
// the packing tests can put a known number of known-sized records through the chunker.
func framedRecords(n, size int) [][]byte {
	out := make([][]byte, 0, n)

	for range n {
		// {"a":"xxx"}\n — 10 bytes of envelope plus the filler
		rec := []byte(`{"a":"` + strings.Repeat("x", size-10) + `"}` + "\n")
		out = append(out, rec)
	}

	return out
}

// TestPackingSplitsOnTheSubRecordCeiling: Firehose caps JSON deaggregation at 500 sub-records
// per record, so the 501st record must start a second pack. Drop the count bound and this fails while
// the byte bound below still passes — the two are independent.
func TestPackingSplitsOnTheSubRecordCeiling(t *testing.T) {
	packs := packRecords(framedRecords(maxSubRecordsPerPack+1, 330))

	if len(packs) != 2 {
		t.Fatalf("501 records produced %d packs, want 2", len(packs))
	}

	if len(packs[0].records) != maxSubRecordsPerPack {
		t.Fatalf("first pack carries %d sub-records, want the %d ceiling", len(packs[0].records), maxSubRecordsPerPack)
	}

	if len(packs[1].records) != 1 {
		t.Fatalf("second pack carries %d sub-records, want 1", len(packs[1].records))
	}

	// The bytes must survive the split: a pack is the concatenation of exactly its own sub-records.
	for i, p := range packs {
		want := 0
		for _, rec := range p.records {
			want += len(rec)
		}

		if len(p.data) != want {
			t.Fatalf("pack %d holds %d bytes, want %d (the concatenation of its sub-records)", i, len(p.data), want)
		}
	}
}

// TestPackingSplitsOnTheByteCeiling: the 1000 KiB per-record ceiling moved from the record to
// the PACK, so a group well under 500 sub-records must still split on bytes. Remove the byte bound and
// this fails while the count test above still passes.
func TestPackingSplitsOnTheByteCeiling(t *testing.T) {
	// 400 records x 4 KiB = 1600 KiB, over the 1000 KiB ceiling but far under 500 sub-records.
	packs := packRecords(framedRecords(400, 4*1024))

	if len(packs) != 2 {
		t.Fatalf("400 records summing to 1600 KiB produced %d packs, want 2", len(packs))
	}

	for i, p := range packs {
		if len(p.data) > maxRecordBytes {
			t.Fatalf("pack %d is %d bytes, over the %d-byte Firehose per-record ceiling", i, len(p.data), maxRecordBytes)
		}

		if len(p.records) >= maxSubRecordsPerPack {
			t.Fatalf("pack %d split on the count bound (%d sub-records), so this test is not exercising bytes",
				i, len(p.records))
		}
	}
}

// TestATypicalInvocationPacksIntoOneBilledRecord pins the whole point of packing: an invocation's
// ~15 records of ~330 B are one API record of ~4,950 B, inside a single 5 KB billing unit, instead of
// fifteen units of padding.
func TestATypicalInvocationPacksIntoOneBilledRecord(t *testing.T) {
	packs := packRecords(framedRecords(15, 330))

	if len(packs) != 1 {
		t.Fatalf("15 records of 330 B produced %d packs, want exactly 1", len(packs))
	}

	if len(packs[0].records) != 15 {
		t.Fatalf("the pack carries %d sub-records, want 15", len(packs[0].records))
	}

	const billingUnit = 5120
	if len(packs[0].data) > billingUnit {
		t.Fatalf("the pack is %d bytes, past the %d-byte billing unit — the saving is not what packing promises",
			len(packs[0].data), billingUnit)
	}

	// Newline framing is what RecordDeAggregation (SubRecordType = JSON) splits on; a pack that lost a
	// delimiter would be one unparseable record at rest.
	if got := bytes.Count(packs[0].data, []byte("\n")); got != 15 {
		t.Fatalf("the pack carries %d newline delimiters, want 15", got)
	}
}

// TestUnpackReturnsTheRecordsAPackCarried pins the loss-accounting contract: buffer.flush counts and
// carries CANONICAL records, so a rejected pack must hand back what it carried, not itself.
func TestUnpackReturnsTheRecordsAPackCarried(t *testing.T) {
	in := framedRecords(3, 40)

	got := unpack(packRecords(in))

	if len(got) != len(in) {
		t.Fatalf("unpack returned %d records, want %d", len(got), len(in))
	}

	for i := range in {
		if !bytes.Equal(got[i], in[i]) {
			t.Fatalf("record %d came back as %q, want %q", i, got[i], in[i])
		}
	}
}

// firehoseReply is one scripted PutRecordBatch outcome.
type firehoseReply struct {
	// err is a whole-request failure (throttle, DNS, expired credentials); takes precedence over the
	// other fields, matching the SDK contract of returning either a response or an error, never both.
	err error

	// failedPutCount is what the response CLAIMS failed — deliberately independent of errorCodes, so a
	// self-contradicting response (sink.go:222-230) can be modelled. Nil models the field being absent.
	failedPutCount *int32

	// errorCodes carries one entry per RequestResponses entry (nil = accepted); fewer entries than
	// records sent models a truncated response, which sink.go:214-215 must treat as failure.
	errorCodes []*string
}

// scriptedFirehose stands in for the real client and records what each attempt actually sent.
type scriptedFirehose struct {
	mu sync.Mutex

	// script is consumed one reply per call; once exhausted the last reply repeats.
	script []firehoseReply

	// sent is the record payloads of every call, in order.
	sent [][]string

	// delay models a slow Firehose: each call answers only after it.
	delay time.Duration
}

func (f *scriptedFirehose) PutRecordBatch(
	_ context.Context,
	in *firehose.PutRecordBatchInput,
	_ ...func(*firehose.Options),
) (*firehose.PutRecordBatchOutput, error) {
	time.Sleep(f.delay)

	f.mu.Lock()
	defer f.mu.Unlock()

	batch := make([]string, 0, len(in.Records))
	for _, rec := range in.Records {
		batch = append(batch, string(rec.Data))
	}

	f.sent = append(f.sent, batch)

	var reply firehoseReply
	if len(f.script) > 0 {
		reply = f.script[min(len(f.sent)-1, len(f.script)-1)]
	}

	if reply.err != nil {
		return nil, reply.err
	}

	out := &firehose.PutRecordBatchOutput{FailedPutCount: reply.failedPutCount}
	for _, errCode := range reply.errorCodes {
		out.RequestResponses = append(out.RequestResponses, types.PutRecordBatchResponseEntry{ErrorCode: errCode})
	}

	return out, nil
}

// DescribeDeliveryStream is only here because the seam names it; warm is best-effort by contract.
func (f *scriptedFirehose) DescribeDeliveryStream(
	_ context.Context,
	_ *firehose.DescribeDeliveryStreamInput,
	_ ...func(*firehose.Options),
) (*firehose.DescribeDeliveryStreamOutput, error) {
	return &firehose.DescribeDeliveryStreamOutput{}, nil
}

func (f *scriptedFirehose) attempts() [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()

	return append([][]string(nil), f.sent...)
}

func newTestSink(fake *scriptedFirehose) *sink {
	return &sink{cfg: config{streamName: "obs-telemetry", flushBudget: defaultFlushBudget}, client: fake, ready: true}
}

// records builds a batch whose payloads are their own identity, so a failed set can be compared by
// name rather than by position.
func records(ids ...string) [][]byte {
	out := make([][]byte, 0, len(ids))
	for _, id := range ids {
		out = append(out, fmt.Appendf(nil, `{"id":%q}`, id))
	}

	return out
}

// packsOf wraps each record in a pack of its own, so the ladder tests keep asserting on record
// identity without also exercising the chunker. Packing itself is tested in buffer_test.go.
func packsOf(names ...string) []pack {
	out := make([]pack, 0, len(names))
	for _, rec := range records(names...) {
		out = append(out, pack{data: rec, records: [][]byte{rec}})
	}

	return out
}

func ids(records [][]byte) []string {
	out := make([]string, 0, len(records))
	for _, rec := range records {
		out = append(out, string(rec))
	}

	return out
}

func i32(v int32) *int32 { return &v }

func errCode(v string) *string { return &v }

// verdicts returns per-record entries for a batch of n records, marking the given indexes rejected.
func verdicts(n int, rejected ...int) []*string {
	out := make([]*string, n)
	for _, i := range rejected {
		out[i] = errCode("ServiceUnavailableException")
	}

	return out
}

func assertBatch(t *testing.T, what string, got []string, want ...string) {
	t.Helper()

	if len(got) != len(want) {
		t.Fatalf("%s: got %d records [%s], want %d [%s]",
			what, len(got), strings.Join(got, " "), len(want), strings.Join(want, " "))
	}

	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s: record %d is %s, want %s (full batch: [%s])",
				what, i, got[i], want[i], strings.Join(got, " "))
		}
	}
}

// TestAFullyAcceptedChunkLeavesNothingUndelivered is the positive control: without it every failure
// case below would pass vacuously against a sendChunk that returns its whole input unconditionally.
func TestAFullyAcceptedChunkLeavesNothingUndelivered(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{failedPutCount: i32(0), errorCodes: verdicts(3)}}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1", "r2"))

	if failed != nil {
		t.Fatalf("a fully accepted chunk reported %d undelivered records: %v", len(failed), ids(failed))
	}

	if got := len(fake.attempts()); got != 1 {
		t.Fatalf("a fully accepted chunk took %d attempts, want 1", got)
	}
}

// TestOnlyTheRejectedRecordsComeBackAndOnlyTheyAreRetried pins sink.go:214-220: the failed set is
// recomputed by index against the response, not sliced off the tail of the batch.
func TestOnlyTheRejectedRecordsComeBackAndOnlyTheyAreRetried(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{
		// entries 1 and 3 rejected; a tail-slicing implementation would carry r2/r3 instead
		{failedPutCount: i32(2), errorCodes: verdicts(4, 1, 3)},
		{failedPutCount: i32(2), errorCodes: verdicts(2, 0, 1)},
	}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1", "r2", "r3"))

	assertBatch(t, "returned failed set", ids(failed), `{"id":"r1"}`, `{"id":"r3"}`)

	attempts := fake.attempts()
	if len(attempts) != maxDeliveryAttempts {
		t.Fatalf("ladder ran %d attempts, want %d", len(attempts), maxDeliveryAttempts)
	}

	assertBatch(t, "first attempt", attempts[0], `{"id":"r0"}`, `{"id":"r1"}`, `{"id":"r2"}`, `{"id":"r3"}`)
	assertBatch(t, "retry input", attempts[1], `{"id":"r1"}`, `{"id":"r3"}`)
}

// TestRecordsBeyondAShortResponseAreTreatedAsFailed pins sink.go:214-215: records with no verdict at
// all (a truncated response) must be treated as failed, not assumed delivered.
func TestRecordsBeyondAShortResponseAreTreatedAsFailed(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{
		{failedPutCount: i32(1), errorCodes: verdicts(2)},
		{failedPutCount: i32(1)},
	}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1", "r2"))

	assertBatch(t, "returned failed set", ids(failed), `{"id":"r2"}`)
	assertBatch(t, "retry input", fake.attempts()[1], `{"id":"r2"}`)
}

// TestAFailureCountWithNoErrorCodesRetriesTheWholeChunk pins sink.go:222-230: a response that claims
// failures but marks every entry accepted must retry the whole pending set, not trust the optimistic half.
func TestAFailureCountWithNoErrorCodesRetriesTheWholeChunk(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{
		{failedPutCount: i32(2), errorCodes: verdicts(3)},
		{failedPutCount: i32(0), errorCodes: verdicts(3)},
	}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1", "r2"))

	if failed != nil {
		t.Fatalf("the retried chunk was accepted but %d records were still reported undelivered: %v",
			len(failed), ids(failed))
	}

	attempts := fake.attempts()
	if len(attempts) != 2 {
		t.Fatalf("self-contradicting response produced %d attempts, want 2", len(attempts))
	}

	assertBatch(t, "retry input", attempts[1], `{"id":"r0"}`, `{"id":"r1"}`, `{"id":"r2"}`)
}

// TestAWholeRequestErrorRetriesEverythingAndHandsItAllBackWhenTheLadderRuns pins sink.go:197-201: a
// transport-level failure carries no per-record verdicts, so nothing may be assumed delivered.
func TestAWholeRequestErrorRetriesEverythingAndHandsItAllBackWhenTheLadderRuns(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{err: errors.New("connection reset by peer")}}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1"))

	assertBatch(t, "returned failed set", ids(failed), `{"id":"r0"}`, `{"id":"r1"}`)

	attempts := fake.attempts()
	if len(attempts) != maxDeliveryAttempts {
		t.Fatalf("ladder ran %d attempts against a persistent error, want %d", len(attempts), maxDeliveryAttempts)
	}

	for i, attempt := range attempts {
		assertBatch(t, fmt.Sprintf("attempt %d", i), attempt, `{"id":"r0"}`, `{"id":"r1"}`)
	}
}

// TestACancelledContextStopsTheLadderAndHandsBackWhatIsStillPending pins sink.go:180-186: the cancel
// guard sits on the backoff wait, not the request, so one call (not zero) is the correct evidence it fired.
func TestACancelledContextStopsTheLadderAndHandsBackWhatIsStillPending(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{err: errors.New("throttled")}}}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	failed := newTestSink(fake).sendChunk(ctx, packsOf("r0", "r1"))

	assertBatch(t, "returned failed set", ids(failed), `{"id":"r0"}`, `{"id":"r1"}`)

	if got := len(fake.attempts()); got != 1 {
		t.Fatalf("cancelled ladder made %d calls, want 1 — the backoff guard did not stop it", got)
	}
}

// TestSuccessOnALaterAttemptLeavesNothingUndelivered guards the other direction: a chunk that
// eventually lands must report no loss and must not re-send what already landed.
func TestSuccessOnALaterAttemptLeavesNothingUndelivered(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{
		{failedPutCount: i32(1), errorCodes: verdicts(3, 0)},
		{failedPutCount: i32(1), errorCodes: verdicts(1, 0)},
		{failedPutCount: i32(0), errorCodes: verdicts(1)},
	}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1", "r2"))

	if failed != nil {
		t.Fatalf("a chunk that fully landed on attempt 3 reported %d undelivered records: %v",
			len(failed), ids(failed))
	}

	attempts := fake.attempts()
	if len(attempts) != 3 {
		t.Fatalf("took %d attempts, want exactly 3 — the ladder must stop the moment nothing is pending", len(attempts))
	}

	assertBatch(t, "second attempt", attempts[1], `{"id":"r0"}`)
	assertBatch(t, "third attempt", attempts[2], `{"id":"r0"}`)
}

// TestDeliverSendsOneAPIRecordPerPack pins packing end to end: whatever the chunker does internally,
// what reaches PutRecordBatch for one invocation's worth of records must be a SINGLE entry — the
// billed unit. Sending them individually is what cost 15.5x.
func TestDeliverSendsOneAPIRecordPerPack(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{failedPutCount: i32(0), errorCodes: verdicts(1)}}}

	batch := framedRecords(15, 330)

	if failed := newTestSink(fake).deliver(context.Background(), batch); failed != nil {
		t.Fatalf("an accepted delivery reported %d undelivered records", len(failed))
	}

	attempts := fake.attempts()
	if len(attempts) != 1 {
		t.Fatalf("deliver made %d PutRecordBatch calls, want 1", len(attempts))
	}

	if len(attempts[0]) != 1 {
		t.Fatalf("deliver sent %d API records for 15 canonical ones, want 1 — they were not packed",
			len(attempts[0]))
	}

	if got := strings.Count(attempts[0][0], "\n"); got != 15 {
		t.Fatalf("the sent record carries %d newline-delimited sub-records, want 15", got)
	}
}

// TestARejectedPackHandsBackTheRecordsItCarried pins the accounting seam packing opens: Firehose
// accepts or rejects a whole API record, and buffer.flush counts canonical records, so a rejected
// pack must come back as its sub-records or one rejection would be booked as one lost record.
func TestARejectedPackHandsBackTheRecordsItCarried(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{failedPutCount: i32(1), errorCodes: verdicts(1, 0)}}}

	// Three records ride one pack; the pack is rejected on every attempt, so the caller must get all
	// three records back — not the one API record that carried them.
	batch := framedRecords(3, 40)

	failed := newTestSink(fake).deliver(context.Background(), batch)

	if len(failed) != len(batch) {
		t.Fatalf("a rejected pack of %d records came back as %d records — carry accounting would undercount loss",
			len(batch), len(failed))
	}

	for i := range batch {
		if string(failed[i]) != string(batch[i]) {
			t.Fatalf("record %d came back as %q, want %q", i, failed[i], batch[i])
		}
	}
}

// TestNoRecordThatSurvivesAddCanAloneExceedTheBatchByteCeiling pins that maxRecordBytes stays below
// maxBatchBytes — otherwise buffer.add could pass through a record that alone forms a chunk
// sendChunk would burn its whole retry ladder on.
func TestNoRecordThatSurvivesAddCanAloneExceedTheBatchByteCeiling(t *testing.T) {
	if maxRecordBytes >= maxBatchBytes {
		t.Fatalf("maxRecordBytes (%d) must stay below maxBatchBytes (%d), or a single accepted record "+
			"can form a chunk Firehose will reject outright", maxRecordBytes, maxBatchBytes)
	}

	b, _ := newTestBuffer(t, testConfig())

	// the largest body add will take: framed with its trailing newline it is exactly maxRecordBytes
	body := `{"a":"` + strings.Repeat("x", maxRecordBytes-9) + `"}`

	if accepted, rejected := b.add([]byte(body)); accepted != 1 || rejected != 0 {
		t.Fatalf("largest permitted record was not accepted: accepted=%d rejected=%d", accepted, rejected)
	}

	held := heldRecords(b)
	if len(held[0]) != maxRecordBytes {
		t.Fatalf("framed record is %d bytes, want exactly the %d-byte ceiling", len(held[0]), maxRecordBytes)
	}

	if got := len(chunkPacks(packRecords(held))); got != 1 {
		t.Fatalf("the largest accepted record produced %d chunks, want 1", got)
	}
}

// TestANonRetryableErrorIsNotRetried: a missing stream or a denied role answers the same on every
// attempt, so the ladder must hand everything back after one call instead of holding the sandbox.
func TestANonRetryableErrorIsNotRetried(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{err: &smithy.GenericAPIError{Code: "AccessDeniedException"}}}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1"))

	assertBatch(t, "returned failed set", ids(failed), `{"id":"r0"}`, `{"id":"r1"}`)

	if got := len(fake.attempts()); got != 1 {
		t.Fatalf("a non-retryable error was sent %d times, want 1", got)
	}
}

// TestARetryableAPIErrorIsStillRetried is the control for the test above: classification must not
// swallow throttling, the case the ladder exists for.
func TestARetryableAPIErrorIsStillRetried(t *testing.T) {
	fake := &scriptedFirehose{script: []firehoseReply{{err: &smithy.GenericAPIError{Code: "ServiceUnavailableException"}}}}

	newTestSink(fake).sendChunk(context.Background(), packsOf("r0"))

	if got := len(fake.attempts()); got != maxDeliveryAttempts {
		t.Fatalf("a retryable error was sent %d times, want %d", got, maxDeliveryAttempts)
	}
}

// TestANonRetryableRecordVerdictIsNotRetried: a KMS rejection is per record and resending gets the same
// verdict; only the throttled record may ride the next attempt.
func TestANonRetryableRecordVerdictIsNotRetried(t *testing.T) {
	codes := verdicts(3, 2)
	codes[1] = errCode("KMS.AccessDeniedException")

	fake := &scriptedFirehose{script: []firehoseReply{
		{failedPutCount: i32(2), errorCodes: codes},
		{failedPutCount: i32(0), errorCodes: verdicts(1)},
	}}

	failed := newTestSink(fake).sendChunk(context.Background(), packsOf("r0", "r1", "r2"))

	assertBatch(t, "returned failed set", ids(failed), `{"id":"r1"}`)

	attempts := fake.attempts()
	if len(attempts) != 2 {
		t.Fatalf("took %d attempts, want 2", len(attempts))
	}

	assertBatch(t, "retry input", attempts[1], `{"id":"r2"}`)
}

// TestJitterStaysWithinTheBackoff: jitter may shorten a wait, never stretch it past the ladder's step.
func TestJitterStaysWithinTheBackoff(t *testing.T) {
	const step = 40 * time.Millisecond

	for range 100 {
		if got := jittered(step); got < step/2 || got > step {
			t.Fatalf("jittered(%v) = %v, want within [%v, %v]", step, got, step/2, step)
		}
	}
}
