package androide2e

import (
	"context"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/discovery"
)

func TestGatewayTLS13PairingAndEndpoints(t *testing.T) {
	gw, err := StartGateway()
	if err != nil {
		t.Fatalf("StartGateway: %v", err)
	}
	defer gw.Close()

	parsed, err := discovery.ParsePairingURI(gw.PairingURI())
	if err != nil {
		t.Fatalf("ParsePairingURI(%q): %v", gw.PairingURI(), err)
	}
	if !parsed.TLS || parsed.Host != "127.0.0.1" || parsed.Port != gw.Port() || parsed.TLSFingerprint != gw.Fingerprint() {
		t.Fatalf("unexpected parsed pairing URI: %+v", parsed)
	}

	unauth, err := api.NewClient(api.ClientConfig{
		BaseURL:        parsed.PrimaryURL(),
		Mode:           api.AuthModeCompanion,
		TLSFingerprint: parsed.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient unauth: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	pairResp, err := unauth.Pair(ctx, api.PairRequest{
		Code:       parsed.Code,
		DeviceName: "Android E2E Unit Test",
		Platform:   "android",
		AppVersion: "0.1.0",
	})
	if err != nil {
		t.Fatalf("Pair over TLS 1.3 SPKI pin: %v", err)
	}
	if !gw.HasPaired() {
		t.Fatal("expected gw.HasPaired() to be true")
	}

	authed, err := api.NewClient(api.ClientConfig{
		BaseURL:        parsed.PrimaryURL(),
		Mode:           api.AuthModeCompanion,
		Token:          pairResp.Token,
		TLSFingerprint: parsed.TLSFingerprint,
	})
	if err != nil {
		t.Fatalf("NewClient authed: %v", err)
	}
	rooms, err := authed.ListRooms(ctx, pairResp.TenantID, 50, "")
	if err != nil {
		t.Fatalf("ListRooms: %v", err)
	}
	if len(rooms.Items) == 0 || rooms.Items[0].Name != "Product Launch" {
		t.Fatalf("expected seeded Product Launch room, got %+v", rooms.Items)
	}
	if !gw.HasFetchedRooms() {
		t.Fatal("expected gw.HasFetchedRooms() to be true")
	}

	// Open /v0/events briefly to verify SSE tracking.
	sseCtx, sseCancel := context.WithTimeout(ctx, 2*time.Second)
	defer sseCancel()
	resp, err := authed.OpenSSE(sseCtx, "/v0/events")
	if err != nil {
		t.Fatalf("OpenSSE /v0/events: %v", err)
	}
	_ = resp.Body.Close()
	if !gw.HasOpenedSSE() {
		t.Fatal("expected gw.HasOpenedSSE() to be true")
	}
}
