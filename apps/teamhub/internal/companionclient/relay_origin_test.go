package companionclient

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
)

type relayDiscoveryTransport struct {
	info      CloudRelayInfo
	requests  int
	onRequest func()
}

func (d *relayDiscoveryTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	d.requests++
	if r.URL.Path == "/v1/auth/login" && d.onRequest != nil {
		d.onRequest()
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(`{"token":"synthetic"}`)), Header: make(http.Header), Request: r}, nil
	}
	if r.URL.Path != "/v1/relay/info" || r.Header.Get("Authorization") != "" || r.Method != http.MethodGet {
		return nil, errors.New("unexpected discovery request or credential")
	}
	if d.onRequest != nil {
		d.onRequest()
	}
	raw, err := json.Marshal(d.info)
	if err != nil {
		return nil, err
	}
	return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(string(raw))), Header: make(http.Header), Request: r}, nil
}

func TestCompanionRelayOriginAndReconfiguration(t *testing.T) {
	ctx := context.Background()
	const key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
	const issuer = "https://companion.example"
	const same = "wss://companion.example"
	repo := NewMemoryRepository()
	tr := &relayDiscoveryTransport{info: CloudRelayInfo{RelayURL: same, StaticPublicKey: key, SPKIPins: []string{key}}}
	svc := NewService(repo, testBox(t), Options{HTTPTransport: tr})
	update := func(input UpdateConfigInput) {
		t.Helper()
		if _, err := svc.UpdateConfig(ctx, "tenant", "account", input); err != nil {
			t.Fatal(err)
		}
	}
	refresh := func(want error) {
		t.Helper()
		_, err := svc.RelayStatus(ctx, "tenant", "account", true)
		if !errors.Is(err, want) {
			t.Fatalf("refresh error %v, expected %v", err, want)
		}
	}
	active := func(url, token string) {
		t.Helper()
		got, err := svc.ActiveRelayNodes(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if url == "" {
			if len(got) != 0 {
				t.Fatal("unexpected active relay")
			}
			return
		}
		if len(got) != 1 || got[0].URL != url || got[0].AuthToken != token || got[0].StaticPublicKey != key || len(got[0].SPKIPins) != 1 || got[0].SPKIPins[0] != key {
			t.Fatalf("incorrect route, pins or credential scope for %s", url)
		}
	}
	active("", "")
	refresh(ErrNotConfigured)
	if tr.requests != 0 {
		t.Fatal("unconfigured discovery attempted network access")
	}
	update(UpdateConfigInput{EndpointURL: strPtr(issuer), RelayEnabled: boolPtr(true)})
	refresh(nil)
	active(same, "")
	state, _, err := repo.GetClientState(ctx, "tenant", "account")
	if err != nil {
		t.Fatal(err)
	}
	state.AuthTokenSealed, err = sealStateSecret(svc.box, "tenant", "account", "auth_token", []byte("synthetic-session"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err = repo.UpsertClientState(ctx, state); err != nil {
		t.Fatal(err)
	}
	active(same, "synthetic-session")
	tr.info.RelayURL = "wss://Companion.EXAMPLE:443/"
	refresh(nil)
	active(same, "synthetic-session")
	state, _, _ = repo.GetClientState(ctx, "tenant", "account")
	state.EndpointURL = "https://COMPANION.example:443"
	if _, err = repo.UpsertClientState(ctx, state); err != nil {
		t.Fatal(err)
	}
	active(same, "synthetic-session")
	for _, url := range []string{"wss://companion.example:444", "wss://separate.example"} {
		tr.info.RelayURL = url
		refresh(nil)
		active(url, "")
	}
	update(UpdateConfigInput{RelayEnabled: boolPtr(false)})
	active("", "")
	update(UpdateConfigInput{RelayEnabled: boolPtr(true), EndpointURL: strPtr("https://next.example")})
	active("", "")
	state, _, err = repo.GetClientState(ctx, "tenant", "account")
	if err != nil || len(state.AuthTokenSealed) != 0 || state.RelayURL != "" || len(state.RelaySPKIPins) != 0 || state.RelayStaticPublicKey != "" {
		t.Fatal("endpoint change retained old session or discovery")
	}
	for _, bad := range []string{"ws://next.example", "wss://120.26.232.218:7787", "wss://relay.heylinger.com", "wss://next.example/path", "wss://127.0.0.1"} {
		tr.info.RelayURL = bad
		refresh(ErrInvalidConfig)
		active("", "")
	}
	tr.info.RelayURL = "wss://next.example"
	tr.info.StaticPublicKey = ""
	refresh(ErrInvalidConfig)
	active("", "")
	tr.info.StaticPublicKey = key
	refresh(nil)
	active(tr.info.RelayURL, "")
	tr.onRequest = func() { update(UpdateConfigInput{EndpointURL: strPtr("https://changed.example")}) }
	refresh(ErrNotConfigured)
	active("", "")
	tr.onRequest = func() { update(UpdateConfigInput{EndpointURL: strPtr("https://new.example")}) }
	_, err = svc.Authenticate(ctx, "tenant", "account", AuthInput{Action: "login", Email: "test@example.com", Password: "synthetic"})
	if !errors.Is(err, ErrNotConfigured) {
		t.Fatalf("stale session after endpoint change: %v", err)
	}
	state, _, err = repo.GetClientState(ctx, "tenant", "account")
	if err != nil || state.EndpointURL != "https://new.example" || len(state.AuthTokenSealed) != 0 {
		t.Fatal("late login replaced destination or credentials")
	}
	tr.onRequest = nil
	before := tr.requests
	update(UpdateConfigInput{AirGapped: boolPtr(true)})
	refresh(ErrAirGapped)
	active("", "")
	update(UpdateConfigInput{AirGapped: boolPtr(false), EndpointURL: strPtr("http://next.example")})
	refresh(ErrInvalidConfig)
	update(UpdateConfigInput{EndpointURL: strPtr("https://relay.heylinger.com")})
	refresh(ErrInvalidConfig)
	update(UpdateConfigInput{EndpointURL: strPtr("")})
	refresh(ErrNotConfigured)
	if tr.requests != before {
		t.Fatal("blocked settings made discovery request")
	}
}

func TestCompanionRelayOriginFirstLoginInterruptedByFlightMode(t *testing.T) {
	repo := NewMemoryRepository()
	blocked := false
	tr := &relayDiscoveryTransport{onRequest: func() { blocked = true }}
	svc := NewService(repo, testBox(t), Options{DefaultEndpoint: "https://companion.example", HTTPTransport: tr,
		ExternalAirGapChecker: func(context.Context, string, string) bool { return blocked }})
	_, err := svc.Authenticate(t.Context(), "tenant", "new-account", AuthInput{Action: "login", Email: "test@example.com", Password: "synthetic"})
	if !errors.Is(err, ErrAirGapped) {
		t.Fatalf("first login committed after flight mode: %v", err)
	}
	if state, _, err := repo.GetClientState(t.Context(), "tenant", "new-account"); err != nil || len(state.AuthTokenSealed) > 0 || tr.requests != 1 {
		t.Fatal("flight mode allowed a new session or follow-up request")
	}
}
