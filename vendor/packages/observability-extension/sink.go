package main

import (
	"context"
	"errors"
	"math/rand/v2"
	"os"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	awsconfig "github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/service/firehose"
	"github.com/aws/aws-sdk-go-v2/service/firehose/types"
	"github.com/aws/smithy-go"
)

const (
	// Firehose PutRecordBatch ceilings, counted in API records (i.e. in PACKS); the chunker
	// plans against both. Distinct from buffer.go's maxSubRecordsPerPack, which caps deaggregation
	// INSIDE one API record.
	maxBatchRecords = 500
	// The 4 MiB request ceiling is not documented as raw or encoded, and the JSON request carries each
	// record base64'd (4/3 the size): 3 MiB raw stays under 4 MiB either way, less headroom for the envelope.
	maxBatchBytes = 3*1024*1024 - 64*1024

	maxDeliveryAttempts = 4
	baseBackoff         = 20 * time.Millisecond

	// After breakerThreshold consecutive unhealthy deliveries, skip the network for breakerCooldown.
	// Each attempt during an outage holds the sandbox up to flushBudget after the response, so under
	// load an outage becomes extra concurrency and 429s on business endpoints.
	breakerThreshold = 3
	breakerCooldown  = 60 * time.Second
	// The cooldown is wall-clock and runs on while the sandbox is frozen, so a function invoked less
	// than once a cooldown finds it expired on every thaw. Each failed half-open probe therefore
	// reopens at once, for breakerCooldownGrowth times longer, up to breakerMaxCooldown.
	breakerCooldownGrowth = 2
	breakerMaxCooldown    = 10 * time.Minute

	// A delivery is unhealthy when it placed nothing, but ALSO when it placed under minHealthyPlacedRatio
	// or took over 1/slowDeliveryDivisor of the flush budget: a slow or mostly-throttling Firehose still
	// "progresses", and resetting on that alone held every sandbox ~2s before /next indefinitely.
	minHealthyPlacedRatio = 0.5
	slowDeliveryDivisor   = 2

	// warmTimeout bounds the Init-time DescribeDeliveryStream.
	warmTimeout = 2 * time.Second
)

const (
	// Margin kept in hand before an invocation's own deadline.
	defaultHoldMargin = 500 * time.Millisecond

	// Reserved for delivery, not inherited from holdMargin — a cold PutRecordBatch doesn't reliably
	// fit in it. Reserved before the wait runs, never floored after, so the wait can never spend the
	// flush's budget.
	defaultFlushBudget = 2000 * time.Millisecond

	// Hard ceilings so a runaway producer can't OOM the sandbox. The ingress one applies BEFORE the
	// body is read into memory; the per-record/per-buffer ones apply only after parsing.
	defaultMaxBufferBytes   = 8 * 1024 * 1024
	defaultMaxBufferRecords = 10000
	defaultMaxIngressBytes  = 8 * 1024 * 1024

	// A long invocation hands over in slices (the SDK sends <= 5,000 records / 4 MiB each) and only
	// runtimeDone flushes, so a third slice met full caps and the tail — its final ERROR included — was
	// refused. At half either cap the buffer delivers mid-invocation, which costs no post-invoke hold.
	highWaterDivisor = 2

	// SHUTDOWN grants ~2s before SIGKILL.
	defaultShutdownBudget = 1500 * time.Millisecond
	defaultNextRetryDelay = 200 * time.Millisecond

	// How long the runtimeDone wait holds after the last handover. The wrapper and the layer's
	// forceFlush hand over as the handler returns, so runtimeDone follows within milliseconds; past
	// this, it was lost, and holding to the deadline would bill up to the whole function timeout.
	defaultHandoverGrace = 2 * time.Second

	defaultReceiverReadTimeout = 5 * time.Second
	// Longer than any freeze a sandbox survives between invocations, so the SDK's pooled connection
	// is never closed underneath it; see the IdleTimeout note in serve.
	defaultReceiverIdleTimeout = 15 * time.Minute
)

type config struct {
	streamName string

	// selfFunctionName is the ONLY identity the extension carries: the loss counters are CloudWatch
	// EMF, so the extension knows no lake record schema at all.
	selfFunctionName string
	holdMargin       time.Duration
	flushBudget      time.Duration
	maxBufferBytes   int
	maxBufferRecords int
	maxIngressBytes  int64
	// highWaterRecords/highWaterBytes start a mid-invocation flush (see buffer.add); zero disables each.
	highWaterRecords int
	highWaterBytes   int
	shutdownBudget   time.Duration
	nextRetryDelay   time.Duration

	// telemetryListen is where the Telemetry API delivers platform events; telemetryProbeWindow is how
	// long a wait tolerates a subscription that has delivered nothing at all.
	telemetryListen      string
	telemetryProbeWindow time.Duration

	// handoverGrace: zero disables it, leaving the wait bounded by the deadline alone.
	handoverGrace time.Duration

	// Loopback receiver timeouts; fields rather than literals so a test can shorten them.
	receiverReadTimeout time.Duration
	receiverIdleTimeout time.Duration
}

// Only OBS_FIREHOSE_NAME is set by any deployment; the rest are constants that
// tests override through the struct.
func loadConfig() config {
	return config{
		streamName: os.Getenv("OBS_FIREHOSE_NAME"),

		// Needed as the EMF dimension value: without the function name, a drop can't be attributed to
		// any one of the ~160 functions that might have produced it.
		selfFunctionName: os.Getenv("AWS_LAMBDA_FUNCTION_NAME"),

		holdMargin:       defaultHoldMargin,
		flushBudget:      defaultFlushBudget,
		maxBufferBytes:   defaultMaxBufferBytes,
		maxBufferRecords: defaultMaxBufferRecords,
		maxIngressBytes:  defaultMaxIngressBytes,
		highWaterRecords: defaultMaxBufferRecords / highWaterDivisor,
		highWaterBytes:   defaultMaxBufferBytes / highWaterDivisor,
		shutdownBudget:   defaultShutdownBudget,
		nextRetryDelay:   defaultNextRetryDelay,

		telemetryListen:      telemetryListenAddr,
		telemetryProbeWindow: defaultTelemetryProbeWindow,
		handoverGrace:        defaultHandoverGrace,

		receiverReadTimeout: defaultReceiverReadTimeout,
		receiverIdleTimeout: defaultReceiverIdleTimeout,
	}
}

// firehoseAPI is the seam the retry ladder is tested through — deliberately narrow, so widening it
// is a visible decision.
type firehoseAPI interface {
	PutRecordBatch(context.Context, *firehose.PutRecordBatchInput, ...func(*firehose.Options)) (*firehose.PutRecordBatchOutput, error)
	DescribeDeliveryStream(context.Context, *firehose.DescribeDeliveryStreamInput, ...func(*firehose.Options)) (*firehose.DescribeDeliveryStreamOutput, error)
}

// sink owns delivery to Firehose. Constructed lazily and never fatally: a missing stream name or a
// client that can't be built degrades to "count everything as dropped".
type sink struct {
	cfg config
	// client is the interface, not *firehose.Client — production still assigns the real client.
	client firehoseAPI
	ready  bool

	// Breaker state; deliver runs from the event loop and a rescue goroutine at once.
	breakerMu  sync.Mutex
	failStreak int
	// openUntil stays set past its expiry until a healthy delivery: a delivery made after it is the
	// half-open probe. cooldown is the length of the last opening, grown by each failed probe.
	openUntil time.Time
	openedAt  time.Time
	cooldown  time.Duration
}

func newSink(cfg config) *sink {
	s := &sink{cfg: cfg}

	if cfg.streamName == "" {
		logf("OBS_FIREHOSE_NAME unset — delivery disabled, records will be counted as dropped")

		return s
	}

	// This extension runs its own bounded retry ladder below; the SDK's standard retryer stacking
	// underneath it would turn 4 attempts into ~12 HTTP attempts per chunk.
	opts := []func(*awsconfig.LoadOptions) error{awsconfig.WithRetryMaxAttempts(1)}

	awsCfg, err := awsconfig.LoadDefaultConfig(context.Background(), opts...)
	if err != nil {
		logf("could not load AWS config (%v) — delivery disabled", err)

		return s
	}

	s.client = firehose.NewFromConfig(awsCfg)
	s.ready = true

	return s
}

// warm forces DNS/TLS/credential resolution during Init so the first delivery doesn't pay for them;
// best-effort, a failure here must never fail Init.
func (s *sink) warm() {
	if !s.ready {
		return
	}

	ctx, cancel := context.WithTimeout(context.Background(), warmTimeout)
	defer cancel()

	if _, err := s.client.DescribeDeliveryStream(ctx, &firehose.DescribeDeliveryStreamInput{
		DeliveryStreamName: aws.String(s.cfg.streamName),
	}); err != nil {
		logf("connection warm-up skipped (%v) — first delivery will be slower", err)
	}
}

// deliver ships every record, returning the records it could NOT deliver — an identity, not a
// count, since the tail of the batch is the wrong guess the moment a chunk fails partially.
func (s *sink) deliver(ctx context.Context, records [][]byte) [][]byte {
	if len(records) == 0 {
		return nil
	}

	if !s.ready {
		return records
	}

	var failed [][]byte

	started := time.Now()

	// The budget this flush was actually given (scaled to the function's timeout and clamped to its
	// deadline, see run), not the configured ceiling: against 2s, a 1s function's flush is never slow.
	// The whole budget, not what is left of it: time spent waiting for a high-water flush is not slowness.
	budget := s.cfg.flushBudget
	if given, ok := ctx.Value(flushBudgetKey{}).(time.Duration); ok {
		budget = given
	} else if deadline, ok := ctx.Deadline(); ok {
		budget = deadline.Sub(started)
	}

	// Pack first, then chunk: the API counts (and bills) packs, so the batch ceilings apply to them.
	chunks := chunkPacks(packRecords(records))
	for _, chunk := range chunks {
		failed = append(failed, s.sendChunk(ctx, chunk)...)
	}

	now := time.Now()
	placed := float64(len(records)-len(failed)) / float64(len(records))
	// Per chunk, not per flush: a healthy multi-chunk flush of a busy function is slow in total only
	// because its chunks go out one after another.
	slow := now.Sub(started)/time.Duration(max(len(chunks), 1)) > budget/slowDeliveryDivisor

	s.recordOutcome(placed >= minHealthyPlacedRatio && !slow, started, now)

	return failed
}

// breakerOpen is checked by the buffer BEFORE it takes a batch, so a skipped flush leaves records in
// place instead of spending their carry attempts on deliveries that never reached the network.
func (s *sink) breakerOpen(now time.Time) bool {
	if s == nil {
		return false
	}

	s.breakerMu.Lock()
	defer s.breakerMu.Unlock()

	return now.Before(s.openUntil)
}

// recordOutcome resets the streak on a healthy delivery; see minHealthyPlacedRatio for what counts.
func (s *sink) recordOutcome(healthy bool, started, now time.Time) {
	s.breakerMu.Lock()
	defer s.breakerMu.Unlock()

	if healthy {
		// Started before the breaker opened (a concurrent high-water flush): it says nothing about
		// Firehose since then, so it must not close the opening.
		if started.Before(s.openedAt) {
			return
		}

		s.failStreak = 0
		s.openUntil = time.Time{}
		s.openedAt = time.Time{}
		s.cooldown = 0

		return
	}

	if !s.openUntil.IsZero() {
		// Still inside the cooldown: a delivery that started before the breaker opened, not a probe.
		if now.Before(s.openUntil) {
			return
		}

		s.cooldown = min(max(s.cooldown, breakerCooldown)*breakerCooldownGrowth, breakerMaxCooldown)
		s.openUntil = now.Add(s.cooldown)
		s.openedAt = now
		logf("half-open probe was slow or failing — skipping Firehose for %s", s.cooldown)

		return
	}

	s.failStreak++

	if s.failStreak >= breakerThreshold {
		s.failStreak = 0
		s.cooldown = breakerCooldown
		s.openUntil = now.Add(s.cooldown)
		s.openedAt = now
		logf("%d consecutive slow or failing deliveries — skipping Firehose for %s", breakerThreshold, s.cooldown)
	}
}

// sendChunk runs the retry ladder over one PutRecordBatch worth of PACKS and returns the framed
// records the packs it could not place were carrying — an identity, not a count.
func (s *sink) sendChunk(ctx context.Context, chunk []pack) [][]byte {
	pending := chunk

	// Rejected for a reason a retry cannot fix; handed back with whatever is still pending at the end.
	var permanent []pack

	for attempt := range maxDeliveryAttempts {
		if attempt > 0 {
			select {
			case <-ctx.Done():
				return unpack(append(permanent, pending...))
			case <-time.After(jittered(baseBackoff << (attempt - 1))):
			}
		}

		input := &firehose.PutRecordBatchInput{
			DeliveryStreamName: aws.String(s.cfg.streamName),
			Records:            make([]types.Record, 0, len(pending)),
		}

		for _, p := range pending {
			input.Records = append(input.Records, types.Record{Data: p.data})
		}

		out, err := s.client.PutRecordBatch(ctx, input)
		if err != nil {
			var apiErr smithy.APIError
			if errors.As(err, &apiErr) && nonRetryable[apiErr.ErrorCode()] {
				logf("PutRecordBatch failed with %s, which no retry can fix — not retrying", apiErr.ErrorCode())

				return unpack(append(permanent, pending...))
			}

			// Whole-request failure: retry the entire pending set until the budget is spent.
			continue
		}

		if out.FailedPutCount == nil || *out.FailedPutCount == 0 {
			return unpack(permanent)
		}

		// Retry only rejected entries. `eventId` is minted per record, so resent accepted ones do NOT
		// collapse at rest (dedup happens in the Athena views) — retrying the whole chunk is not idempotent.
		// A short RequestResponses counts as failure: entries past the end have no verdict. One verdict
		// covers a whole PACK: Firehose accepts or rejects the API record, never part of one.
		retry := make([]pack, 0, *out.FailedPutCount)
		permanentBefore := len(permanent)

		for i, p := range pending {
			if i >= len(out.RequestResponses) {
				retry = append(retry, p)

				continue
			}

			if code := out.RequestResponses[i].ErrorCode; code != nil {
				if nonRetryable[*code] {
					permanent = append(permanent, p)
				} else {
					retry = append(retry, p)
				}
			}
		}

		if len(retry) == 0 && len(permanent) > permanentBefore {
			return unpack(permanent)
		}

		if len(retry) == 0 {
			// FailedPutCount says some entries failed but none carries an ErrorCode — the response
			// contradicts itself, so retry the whole pending set rather than trust the optimistic half.
			logf("PutRecordBatch reported %d failures with no per-record error codes; retrying the whole chunk",
				*out.FailedPutCount)

			continue
		}

		pending = retry
	}

	return unpack(append(permanent, pending...))
}

// nonRetryable are the error codes, whole-request and per-record alike, that mean the stream, its
// permissions or its KMS key are wrong: retrying only spends the flush budget holding the sandbox.
var nonRetryable = map[string]bool{
	"AccessDeniedException":       true,
	"AccessDenied":                true,
	"ResourceNotFoundException":   true,
	"InvalidArgumentException":    true,
	"ValidationException":         true,
	"InvalidKMSResourceException": true,
	"UnrecognizedClientException": true,
	"KMS.AccessDeniedException":   true,
	"KMS.DisabledException":       true,
	"KMS.InvalidStateException":   true,
	"KMS.NotFoundException":       true,
	"KMS.OptInRequired":           true,
}

// jittered spreads a backoff over [d/2, d], so sandboxes that failed together don't retry in lockstep.
func jittered(d time.Duration) time.Duration {
	half := d / 2

	return half + rand.N(half+1)
}

// chunkPacks plans PutRecordBatch calls against both call ceilings. Its unit is the packed record,
// because that is what the API counts — a chunk of 500 packs can legitimately carry 250,000
// canonical records.
func chunkPacks(packs []pack) [][]pack {
	var (
		out     [][]pack
		current []pack
		size    int
	)

	for _, p := range packs {
		if len(current) >= maxBatchRecords || size+len(p.data) > maxBatchBytes {
			if len(current) > 0 {
				out = append(out, current)
			}

			current = nil
			size = 0
		}

		current = append(current, p)
		size += len(p.data)
	}

	if len(current) > 0 {
		out = append(out, current)
	}

	return out
}
