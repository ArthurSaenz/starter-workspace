package main

import (
	"context"
	"encoding/json"
	"os"
	"testing"
	"time"
)

// setEmfNamespace pins the package var for one test; a restored value keeps tests order-independent.
func setEmfNamespace(t *testing.T, value string) {
	t.Helper()

	previous := emfNamespace
	emfNamespace = value

	t.Cleanup(func() { emfNamespace = previous })
}

// TestNamespaceInjected proves the build wiring, so it only means something when run with the same
// -ldflags the Makefile passes. The flag names the package by module path because in a test binary
// the package is not "main". Without WANT_EMF_NAMESPACE it skips rather than asserting a default.
func TestNamespaceInjected(t *testing.T) {
	want := os.Getenv("WANT_EMF_NAMESPACE")
	if want == "" {
		t.Skip("WANT_EMF_NAMESPACE unset: run by the Makefile publish target with -ldflags -X <module path>.emfNamespace")
	}

	// Without a stream emfLine drops the FlushDuration set, which is the one the alarms read.
	cfg := testConfig()
	cfg.streamName = "obs-telemetry"

	b, _ := newTestBuffer(t, cfg)

	raw := b.emfLine(counters{delivery: 1, flushDuration: time.Millisecond}, time.Now())
	if raw == nil {
		t.Fatal("no EMF line produced")
	}

	var line map[string]any
	if err := json.Unmarshal(raw, &line); err != nil {
		t.Fatalf("EMF line is not valid JSON: %v", err)
	}

	sets, ok := line["_aws"].(map[string]any)["CloudWatchMetrics"].([]any)
	if !ok || len(sets) == 0 {
		t.Fatalf("EMF line declares no CloudWatchMetrics: %v", line)
	}

	for _, set := range sets {
		if got := set.(map[string]any)["Namespace"]; got != want {
			t.Errorf("Namespace = %v, want %q", got, want)
		}
	}
}

func TestEmfNamespaceFallsBackWhenUnset(t *testing.T) {
	setEmfNamespace(t, "")

	useEmfNamespaceFallback()

	if emfNamespace != emfNamespaceFallback {
		t.Fatalf("emfNamespace = %q, want the fallback %q", emfNamespace, emfNamespaceFallback)
	}
}

func TestEmfNamespaceFallbackKeepsAnInjectedValue(t *testing.T) {
	setEmfNamespace(t, "Acme/Extension")

	useEmfNamespaceFallback()

	if emfNamespace != "Acme/Extension" {
		t.Fatalf("emfNamespace = %q, the fallback overwrote an injected value", emfNamespace)
	}
}

// The publish smoke has no OBS_FIREHOSE_NAME and ends on SHUTDOWN, so its one accepted record is a delivery drop; that
// line must carry FunctionName and must not carry the fleet-only set a no-stream run would page on.
func TestNoStreamDeliveryDropEmitsFunctionNameSetWithoutFleetSet(t *testing.T) {
	setEmfNamespace(t, "Acme/Extension")

	lines := emfLines(t)

	cfg := testConfig()
	cfg.streamName = ""
	cfg.selfFunctionName = "acme-dev-searchFlights"

	b := newBuffer(cfg, newSink(cfg))

	if accepted, _ := b.add([]byte(`{"id":"a"}`)); accepted != 1 {
		t.Fatalf("accepted = %d, want 1", accepted)
	}

	b.flush(context.Background(), "shutdown")

	got := lines()
	if len(got) != 1 {
		t.Fatalf("want 1 EMF line, got %d", len(got))
	}

	if got[0][emfFunctionDimension] != "acme-dev-searchFlights" {
		t.Errorf("FunctionName = %v, want it on the delivery-drop line", got[0][emfFunctionDimension])
	}

	declared := emfDeclared(t, got[0])
	if declared[emfDroppedRecords] != 1 {
		t.Errorf("EMF declares %v, want DroppedRecords=1", declared)
	}

	if _, ok := declared[emfFlushDuration]; ok {
		t.Error("FlushDuration declared without a stream; that fleet-only set would page on every layer publish")
	}

	for _, set := range line0Sets(t, got[0]) {
		dims, _ := set.(map[string]any)["Dimensions"].([]any)
		if len(dims) != 1 || len(dims[0].([]any)) != 1 || dims[0].([]any)[0] != emfFunctionDimension {
			t.Errorf("dimension sets = %v, want only [FunctionName]", dims)
		}
	}
}

func line0Sets(t *testing.T, line map[string]any) []any {
	t.Helper()

	sets, ok := line["_aws"].(map[string]any)["CloudWatchMetrics"].([]any)
	if !ok {
		t.Fatalf("EMF line declares no CloudWatchMetrics: %v", line)
	}

	return sets
}
