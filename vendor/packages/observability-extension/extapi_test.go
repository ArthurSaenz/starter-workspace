package main

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
)

// TestRegisterReadsTheFunctionIdentity covers the wire side: the opt-in header without which Lambda
// omits the account id.
func TestRegisterReadsTheFunctionIdentity(t *testing.T) {
	var gotAcceptFeature string

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAcceptFeature = r.Header.Get(acceptFeatureHeader)

		w.Header().Set(extensionIDHeader, "test-extension-id")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"functionName":"searchFlights","functionVersion":"7","handler":"index.handler","accountId":"123456789012"}`))
	}))
	t.Cleanup(server.Close)

	t.Setenv("AWS_LAMBDA_RUNTIME_API", server.URL[len("http://"):])

	id, identity, err := newExtensionsClient().register(context.Background(), "observability-extension")
	if err != nil {
		t.Fatalf("register: %v", err)
	}

	if id != "test-extension-id" {
		t.Fatalf("extension id = %q", id)
	}

	// without this header Lambda simply omits accountId, indistinguishable from an account that has none
	if gotAcceptFeature != "accountId" {
		t.Errorf("%s = %q, want %q; without it the account id never arrives", acceptFeatureHeader, gotAcceptFeature, "accountId")
	}

	if identity.FunctionVersion != "7" || identity.AccountID != "123456789012" {
		t.Errorf("identity = %+v, want version 7 and account 123456789012", identity)
	}
}

// TestAnUnparseableRegisterResponseIsNotARegistrationFailure pins invariant 2 at this hop: failing
// registration over an unparseable identity body would trade the whole telemetry pipeline for an
// attribution nicety.
func TestAnUnparseableRegisterResponseIsNotARegistrationFailure(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set(extensionIDHeader, "test-extension-id")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`not json at all`))
	}))
	t.Cleanup(server.Close)

	t.Setenv("AWS_LAMBDA_RUNTIME_API", server.URL[len("http://"):])

	id, identity, err := newExtensionsClient().register(context.Background(), "observability-extension")
	if err != nil {
		t.Fatalf("an unparseable body failed registration (%v); the identity header is what the lifecycle "+
			"needs and it was present", err)
	}

	if id != "test-extension-id" {
		t.Fatalf("extension id = %q", id)
	}

	if identity.AccountID != "" {
		t.Fatalf("identity should be empty, got %+v", identity)
	}
}
