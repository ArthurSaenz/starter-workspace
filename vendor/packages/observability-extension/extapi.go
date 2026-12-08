package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"time"
)

// The Extensions API lives behind the same host the runtime uses; its absence means we're not
// running inside Lambda, handled by degrading rather than failing.
const extensionAPIVersion = "2020-01-01"

// extensionIDHeader carries the identity the API hands back at registration; every later call must
// echo it.
const extensionIDHeader = "Lambda-Extension-Identifier"

// acceptFeatureHeader opts into accountId in the register response — the only place that value
// exists in the sandbox.
const acceptFeatureHeader = "Lambda-Extension-Accept-Feature"

// registerResponse is what the Extensions API tells us about the function we're attached to; the
// version and account id have no environment-variable equivalent.
type registerResponse struct {
	FunctionName    string `json:"functionName"`
	FunctionVersion string `json:"functionVersion"`
	Handler         string `json:"handler"`
	AccountID       string `json:"accountId"`
}

type extensionsClient struct {
	baseURL string
	// runtimeAPI is the bare host:port; the Telemetry API lives behind it too, under its own version.
	runtimeAPI string
	http       *http.Client
}

func newExtensionsClient() *extensionsClient {
	runtimeAPI := os.Getenv("AWS_LAMBDA_RUNTIME_API")

	return &extensionsClient{
		baseURL:    fmt.Sprintf("http://%s/%s/extension", runtimeAPI, extensionAPIVersion),
		runtimeAPI: runtimeAPI,
		// No timeout: /next blocks until the next invocation, which may legitimately be minutes.
		http: &http.Client{},
	}
}

// register announces this extension and subscribes to INVOKE and SHUTDOWN. INVOKE fires at the start of
// each invocation; the extension then waits for that invocation's platform.runtimeDone and delivers after it.
func (c *extensionsClient) register(ctx context.Context, name string) (string, registerResponse, error) {
	var parsed registerResponse

	body, err := json.Marshal(map[string][]string{"events": {"INVOKE", "SHUTDOWN"}})
	if err != nil {
		return "", parsed, err
	}

	registerCtx, cancel := context.WithTimeout(ctx, registerTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(registerCtx, http.MethodPost, c.baseURL+"/register", bytes.NewReader(body))
	if err != nil {
		return "", parsed, err
	}

	// Must match the executable's filename under /opt/extensions/, or Lambda rejects registration.
	req.Header.Set("Lambda-Extension-Name", name)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(acceptFeatureHeader, "accountId")

	resp, err := c.http.Do(req)
	if err != nil {
		return "", parsed, err
	}
	defer func() { _ = resp.Body.Close() }()

	payload, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", parsed, err
	}

	if resp.StatusCode != http.StatusOK {
		return "", parsed, fmt.Errorf("register returned %d", resp.StatusCode)
	}

	id := resp.Header.Get(extensionIDHeader)
	if id == "" {
		return "", parsed, fmt.Errorf("register returned no %s", extensionIDHeader)
	}

	// A body we can't parse is NOT a registration failure — the identity header is what the
	// lifecycle needs; everything else here is a metric dimension.
	if err := json.Unmarshal(payload, &parsed); err != nil {
		logf("register response was not parseable (%v) — continuing without function version/account id", err)
	}

	return id, parsed, nil
}

type lifecycleEvent struct {
	EventType      string `json:"eventType"`
	ShutdownReason string `json:"shutdownReason"`
	DeadlineMs     int64  `json:"deadlineMs"`
	// RequestID is what matches the invocation to its platform.runtimeDone.
	RequestID string `json:"requestId"`
}

// next blocks until Lambda has something for us; returning is the signal that the previous
// invocation's response has already been delivered to the caller.
func (c *extensionsClient) next(ctx context.Context, id string) (lifecycleEvent, error) {
	var event lifecycleEvent

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/event/next", nil)
	if err != nil {
		return event, err
	}

	req.Header.Set(extensionIDHeader, id)

	resp, err := c.http.Do(req)
	if err != nil {
		return event, err
	}
	defer func() { _ = resp.Body.Close() }()

	payload, err := io.ReadAll(resp.Body)
	if err != nil {
		return event, err
	}

	if resp.StatusCode != http.StatusOK {
		return event, fmt.Errorf("next returned %d", resp.StatusCode)
	}

	if err := json.Unmarshal(payload, &event); err != nil {
		// Treat an unparseable event as a plain wakeup rather than ending the loop.
		return lifecycleEvent{EventType: "INVOKE"}, nil
	}

	return event, nil
}

// deadline converts the event's absolute deadline into a budget, clamped so a missing or past
// deadline never yields a negative timeout.
func (e lifecycleEvent) deadline(now time.Time) time.Duration {
	if e.DeadlineMs == 0 {
		return 0
	}

	remaining := time.UnixMilli(e.DeadlineMs).Sub(now)
	if remaining < 0 {
		return 0
	}

	return remaining
}
