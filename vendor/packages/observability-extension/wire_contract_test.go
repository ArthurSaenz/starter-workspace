package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"
)

type wireContract struct {
	RecordsPath string `json:"recordsPath"`

	DefaultHost   string `json:"defaultHost"`
	DefaultPort   int    `json:"defaultPort"`
	ListenAddrEnv string `json:"listenAddrEnv"`

	RescueLeadMs int `json:"rescueLeadMs"`

	Ack struct {
		AcceptedField string `json:"acceptedField"`
		RejectedField string `json:"rejectedField"`
	} `json:"ack"`
}

func loadWireContract(t *testing.T) wireContract {
	t.Helper()

	raw, err := os.ReadFile("wire-contract.json")
	if err != nil {
		t.Fatalf("could not read wire-contract.json: %v", err)
	}

	var c wireContract
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatalf("wire-contract.json is not valid JSON: %v", err)
	}

	return c
}

// TestTheListenAddressMatchesTheContract pins the two constants the SDK cannot discover at runtime;
// drift here degrades to counted loss, not a failed request, so the only symptom is telemetry
// quietly going to zero.
func TestTheListenAddressMatchesTheContract(t *testing.T) {
	c := loadWireContract(t)

	if want := fmt.Sprintf("%s:%d", c.DefaultHost, c.DefaultPort); defaultListenAddr != want {
		t.Errorf("defaultListenAddr = %q, contract says %q", defaultListenAddr, want)
	}

	if listenAddrEnv != c.ListenAddrEnv {
		t.Errorf("listenAddrEnv = %q, contract says %q", listenAddrEnv, c.ListenAddrEnv)
	}
}

// TestTheAckUsesTheContractFieldNames pins the reconciliation channel: these two numbers are the
// only way a caller learns records were lost, and local-transport.ts assumes full acceptance when a
// field is missing, so a rename converts real rejections into a silent, confident zero.
func TestTheAckUsesTheContractFieldNames(t *testing.T) {
	c := loadWireContract(t)
	addr, _, _ := startReceiver(t, testConfig())

	resp, err := http.Post("http://"+addr+c.RecordsPath, "application/json", strings.NewReader(`[{"id":"a"},{"id":"b"}]`))
	if err != nil {
		t.Fatalf("POST %s: %v", c.RecordsPath, err)
	}

	defer func() { _ = resp.Body.Close() }()

	var ack map[string]int
	if err := json.NewDecoder(resp.Body).Decode(&ack); err != nil {
		t.Fatalf("ack was not decodable JSON: %v", err)
	}

	accepted, ok := ack[c.Ack.AcceptedField]
	if !ok {
		t.Fatalf("ack has no %q field; it carries %v", c.Ack.AcceptedField, ack)
	}

	if _, ok := ack[c.Ack.RejectedField]; !ok {
		t.Fatalf("ack has no %q field; it carries %v", c.Ack.RejectedField, ack)
	}

	if accepted != 2 {
		t.Errorf("ack reported %d accepted, want 2", accepted)
	}
}

// TestTheRescueLandsBeforeTheWaitEnds pins the timer ordering across the two processes: the extension
// stops waiting holdMargin + flushBudget before the deadline, so a rescue handed over later than that
// is not flushed until SHUTDOWN, which a hard timeout may never reach.
func TestTheRescueLandsBeforeTheWaitEnds(t *testing.T) {
	c := loadWireContract(t)
	reserve := defaultHoldMargin + defaultFlushBudget

	if lead := time.Duration(c.RescueLeadMs) * time.Millisecond; lead <= reserve {
		t.Errorf("rescueLeadMs = %v must exceed holdMargin + flushBudget = %v", lead, reserve)
	}
}
