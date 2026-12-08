package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"sync"
	"testing"
)

// startReceiver boots the real serve() on an ephemeral port, exactly as main() does, and returns the
// address plus the buffer behind it — the only way the TS<->Go contract gets tested at all.
func startReceiver(t *testing.T, cfg config) (string, *buffer, *stubSink) {
	t.Helper()

	stub := &stubSink{}
	buf := newBuffer(cfg, nil)
	buf.deliverFn = stub.deliver

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("could not bind an ephemeral port: %v", err)
	}

	go serve(listener, buf, cfg)

	t.Cleanup(func() {
		_ = listener.Close()
	})

	return listener.Addr().String(), buf, stub
}

func postRecords(t *testing.T, addr string, body string) (int, map[string]int) {
	t.Helper()

	req, err := http.NewRequest(http.MethodPost, "http://"+addr+"/records", strings.NewReader(body))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}

	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /records failed: %v", err)
	}
	defer func() { _ = resp.Body.Close() }()

	var ack map[string]int
	_ = json.NewDecoder(resp.Body).Decode(&ack)

	return resp.StatusCode, ack
}

// the exact payload shape lib-core's handOverRecords sends: a JSON array of already-stamped
// canonical records, pinned here from the Go end
const canonicalPayload = `[
  {"_v":"1","service":"checkAvailability.js","origin":"backend","eventId":"e1","ingestTs":"2026-07-27T00:00:00.000Z","ts":"2026-07-27T00:00:00.000Z","level":"INFO","message":"handler ran","traceId":"4bf92f3577b34da6a3ce929d0e0e4736"},
  {"_v":"1","service":"checkAvailability.js","origin":"backend","eventId":"e2","ingestTs":"2026-07-27T00:00:00.000Z","timestamp":"2026-07-27T00:00:00.000Z","namespace":"acme","name":"successfulBooking","value":1,"unit":"Count"},
  {"_v":"1","service":"checkAvailability.js","origin":"backend","eventId":"e3","ingestTs":"2026-07-27T00:00:00.000Z","spanId":"00f067aa0ba902b7","name":"MongoConnector - findOne","startTime":"2026-07-27T00:00:00.000Z","endTime":"2026-07-27T00:00:00.100Z","durationMs":100,"status":"OK"}
]`

// end-to-end over the real socket: three signals in one handover arrive, get framed, and reach the
// sink one Firehose record per canonical record
func TestReceiverDeliversAllThreeSignalsOneRecordEach(t *testing.T) {
	addr, buf, stub := startReceiver(t, testConfig())

	status, ack := postRecords(t, addr, canonicalPayload)

	if status != http.StatusOK {
		t.Fatalf("want 200, got %d", status)
	}

	if ack["accepted"] != 3 || ack["rejected"] != 0 {
		t.Fatalf("want ack accepted=3 rejected=0, got %v", ack)
	}

	buf.flush(context.Background(), "test")

	if len(stub.batches) != 1 {
		t.Fatalf("want 1 delivered batch, got %d", len(stub.batches))
	}

	if len(stub.batches[0]) != 3 {
		t.Fatalf("want 3 records (1:1 with canonical records), got %d", len(stub.batches[0]))
	}

	// each must be independently parseable — the transform reads them as newline-delimited JSON
	for _, rec := range stub.batches[0] {
		var parsed map[string]any
		if err := json.Unmarshal(bytes.TrimSpace(rec), &parsed); err != nil {
			t.Fatalf("record is not standalone JSON: %v (%q)", err, rec)
		}

		if parsed["service"] != "checkAvailability.js" {
			t.Fatalf("service field lost in transit: %v", parsed["service"])
		}
	}
}

// the ack is the SDK's only way to learn records were lost — no exception, no callback
func TestAckReportsRejectionsHonestly(t *testing.T) {
	cfg := testConfig()
	cfg.maxBufferRecords = 2

	addr, _, _ := startReceiver(t, cfg)

	_, ack := postRecords(t, addr, `[{"a":1},{"b":2},{"c":3},{"d":4}]`)

	if ack["accepted"] != 2 || ack["rejected"] != 2 {
		t.Fatalf("want accepted=2 rejected=2, got %v", ack)
	}
}

// a dead extension process is an extension failure on Lambda, so a malformed body must not take the
// receiver down
func TestReceiverSurvivesMalformedBody(t *testing.T) {
	addr, _, _ := startReceiver(t, testConfig())

	if status, _ := postRecords(t, addr, `{"broken`); status != http.StatusOK {
		t.Fatalf("malformed body should still return 200 with a rejection count, got %d", status)
	}

	status, ack := postRecords(t, addr, `[{"a":1}]`)

	if status != http.StatusOK || ack["accepted"] != 1 {
		t.Fatalf("receiver did not survive a malformed body: status=%d ack=%v", status, ack)
	}
}

// a handler can hand over from several async paths at once; losing a record here would be invisible
// in production
func TestConcurrentHandoversDoNotLoseRecords(t *testing.T) {
	cfg := testConfig()
	cfg.maxBufferRecords = 10000

	addr, buf, stub := startReceiver(t, cfg)

	const senders, perSender = 8, 25

	var wg sync.WaitGroup

	for s := 0; s < senders; s++ {
		wg.Add(1)

		go func(sender int) {
			defer wg.Done()

			for i := 0; i < perSender; i++ {
				body := fmt.Sprintf(`[{"_v":"1","service":"s","origin":"backend","eventId":"e-%d-%d"}]`, sender, i)
				resp, err := http.Post("http://"+addr+"/records", "application/json", strings.NewReader(body))
				if err == nil {
					_ = resp.Body.Close()
				}
			}
		}(s)
	}

	wg.Wait()
	buf.flush(context.Background(), "test")

	var delivered int
	for _, batch := range stub.batches {
		delivered += len(batch)
	}

	if delivered != senders*perSender {
		t.Fatalf("want %d records delivered, got %d", senders*perSender, delivered)
	}
}
