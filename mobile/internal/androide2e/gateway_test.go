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

	// Verify room messages GET/POST and sidebar-organization PUT helpers.
	if gw.HasFetchedRoomMessages(SeededRoomID) {
		t.Fatal("expected HasFetchedRoomMessages=false before ListMessages")
	}
	if gw.HasPostedRoomMessage(SeededRoomID, "android-e2e-ping") {
		t.Fatal("expected HasPostedRoomMessage=false before CreateMessage")
	}
	if gw.HasSyncedSidebarOrg("running-first") {
		t.Fatal("expected HasSyncedSidebarOrg=false before UpdateSidebarOrganization")
	}

	if _, err := authed.ListMessages(ctx, SeededRoomID, 50, ""); err != nil {
		t.Fatalf("ListMessages: %v", err)
	}
	if !gw.HasFetchedRoomMessages(SeededRoomID) {
		t.Fatal("expected HasFetchedRoomMessages=true after ListMessages")
	}

	if _, err := authed.PutSidebarOrganization(ctx, pairResp.TenantID, api.RoomSidebarOrganization{
		SortMode:          "running-first",
		PinnedOrder:       []string{},
		ManualOrder:       []string{},
		CustomSections:    []api.RoomSidebarCustomSection{},
		CollapsedSections: map[string]bool{},
	}); err != nil {
		t.Fatalf("PutSidebarOrganization: %v", err)
	}
	if !gw.HasSyncedSidebarOrg("running-first") {
		t.Fatal("expected HasSyncedSidebarOrg(running-first)=true after PUT")
	}
	if gw.HasSyncedSidebarOrg("manual") {
		t.Fatal("expected HasSyncedSidebarOrg(manual)=false when running-first was stored")
	}

	const marker = "android-e2e-ping-unit"
	if _, err := authed.CreateMessage(ctx, SeededRoomID, api.CreateMessageRequest{
		RawMessage: marker,
		Segments:   []api.MessageSegment{{Type: "text", Content: marker}},
	}, "idem_unit_1"); err != nil {
		t.Fatalf("CreateMessage: %v", err)
	}
	if !gw.HasPostedRoomMessage(SeededRoomID, marker) {
		t.Fatalf("expected HasPostedRoomMessage(%q, %q)=true", SeededRoomID, marker)
	}
	if gw.HasPostedRoomMessage(SeededRoomID, "different-marker") {
		t.Fatal("expected HasPostedRoomMessage=false for unposted marker")
	}
	if gw.HasPostedRoomMessage("room_ops", marker) {
		t.Fatal("expected HasPostedRoomMessage=false for other room")
	}
}
