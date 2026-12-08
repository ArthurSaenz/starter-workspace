package main

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptrace"
	"strings"
	"testing"
	"time"
)

// TestRecordsRejectsAnOversizeBody: an oversize body must be refused at ingress, not read in
// full and discarded afterward. The loss must reach the DroppedRecords aggregate the alarm sums —
// nothing else ever sees a body that was never parsed.
func TestRecordsRejectsAnOversizeBody(t *testing.T) {
	cfg := testConfig()
	cfg.maxIngressBytes = 64 * 1024

	addr, buf, _ := startReceiver(t, cfg)

	body := `[{"pad":"` + strings.Repeat("x", 4*1024*1024) + `"}]`

	req, err := http.NewRequest(http.MethodPost, "http://"+addr+"/records", strings.NewReader(body))
	if err != nil {
		t.Fatalf("build request: %v", err)
	}

	req.Header.Set("Content-Type", "application/json")

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /records failed: %v", err)
	}

	_ = resp.Body.Close()

	if resp.StatusCode == http.StatusOK {
		t.Fatal("a 4 MiB body was accepted whole; the receiver must refuse it at ingress rather than " +
			"allocate it and then discard it on the per-record ceiling")
	}

	buf.mu.Lock()
	ingress := buf.droppedIngress
	snapshot := buf.snapshotCountersLocked()
	buf.mu.Unlock()

	if ingress != 1 {
		t.Fatalf("droppedIngress = %d, want 1: an ingress refusal that no counter sees is loss the alarm cannot see", ingress)
	}

	var line map[string]any
	if err := json.Unmarshal(buf.emfLine(snapshot, time.Now()), &line); err != nil {
		t.Fatalf("the refusal produced no EMF line: %v", err)
	}

	if line[emfDroppedRecords] != float64(1) || line[emfDroppedIngress] != float64(1) {
		t.Fatalf("EMF line %v: want %s=1 (the aggregate the alarm sums) and %s=1 (the breakdown)",
			line, emfDroppedRecords, emfDroppedIngress)
	}
}

// TestReceiverKeepsAKeepAliveConnectionAcrossAnIdleGap pins the IdleTimeout: Go substitutes
// ReadTimeout when it is zero, so a pooled connection idle across a >ReadTimeout freeze/thaw was
// closed server-side while the SDK's agent still held it, and the next handover died with
// ECONNRESET. The second POST must ride the SAME connection — a fresh one would pass by accident.
func TestReceiverKeepsAKeepAliveConnectionAcrossAnIdleGap(t *testing.T) {
	cfg := testConfig()
	cfg.receiverReadTimeout = 100 * time.Millisecond

	addr, _, _ := startReceiver(t, cfg)

	client := &http.Client{Transport: &http.Transport{}}
	t.Cleanup(client.CloseIdleConnections)

	post := func() (int, bool) {
		var reused bool

		trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) { reused = info.Reused }}

		req, err := http.NewRequestWithContext(httptrace.WithClientTrace(context.Background(), trace),
			http.MethodPost, "http://"+addr+"/records", strings.NewReader(`[{"n":1}]`))
		if err != nil {
			t.Fatalf("build request: %v", err)
		}

		req.Header.Set("Content-Type", "application/json")

		resp, err := client.Do(req)
		if err != nil {
			t.Fatalf("POST /records failed: %v", err)
		}

		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()

		return resp.StatusCode, reused
	}

	if status, _ := post(); status != http.StatusOK {
		t.Fatalf("first POST: status %d", status)
	}

	time.Sleep(3 * cfg.receiverReadTimeout)

	status, reused := post()
	if status != http.StatusOK {
		t.Fatalf("second POST after the idle gap: status %d", status)
	}

	if !reused {
		t.Fatal("the second POST opened a new connection: the receiver closed the idle keep-alive one " +
			"after ReadTimeout, which is the ECONNRESET race on the handover after a freeze/thaw")
	}
}
