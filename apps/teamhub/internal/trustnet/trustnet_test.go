package trustnet_test

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/trustnet"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func testBox(t *testing.T) *secretbox.Box {
	t.Helper()
	key := make([]byte, 32)
	if _, err := rand.Read(key); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(key))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}
	return box
}

func TestNoiseXKPeerHandshakeAndRevokedPeerRejection(t *testing.T) {
	t.Parallel()

	alice, err := trustnet.GenerateStaticKeypair()
	if err != nil {
		t.Fatalf("alice keygen: %v", err)
	}
	defer alice.Zeroize()
	bob, err := trustnet.GenerateStaticKeypair()
	if err != nil {
		t.Fatalf("bob keygen: %v", err)
	}
	defer bob.Zeroize()
	mallory, err := trustnet.GenerateStaticKeypair()
	if err != nil {
		t.Fatalf("mallory keygen: %v", err)
	}
	defer mallory.Zeroize()

	initState, err := trustnet.NewNoiseInitiator(alice, bob.Public)
	if err != nil {
		t.Fatalf("NewNoiseInitiator: %v", err)
	}
	respState, err := trustnet.NewNoiseResponder(bob)
	if err != nil {
		t.Fatalf("NewNoiseResponder: %v", err)
	}

	m1, err := initState.WriteMessage1()
	if err != nil {
		t.Fatalf("WriteMessage1: %v", err)
	}
	if err := respState.ReadMessage1(m1); err != nil {
		t.Fatalf("ReadMessage1: %v", err)
	}
	m2, err := respState.WriteMessage2()
	if err != nil {
		t.Fatalf("WriteMessage2: %v", err)
	}
	if err := initState.ReadMessage2(m2); err != nil {
		t.Fatalf("ReadMessage2: %v", err)
	}
	m3, aliceSess, err := initState.WriteMessage3([]byte("hello-from-alice"))
	if err != nil {
		t.Fatalf("WriteMessage3: %v", err)
	}
	hello, bobSess, err := respState.ReadMessage3(m3, func(peerPub []byte) bool {
		return trustnet.HostIDFromPublicKey(peerPub) == trustnet.HostIDFromPublicKey(alice.Public)
	})
	if err != nil {
		t.Fatalf("ReadMessage3: %v", err)
	}
	if string(hello) != "hello-from-alice" {
		t.Fatalf("hello = %q, want hello-from-alice", string(hello))
	}

	// Bidirectional Noise_XK transport encryption works and hides plaintext on the wire.
	secretMsg := []byte(`{"protocol":"schedule_availability","free_slots":[{"start_at":"2026-12-16T09:00:00Z"}]}`)
	wire, err := aliceSess.EncryptFrame(secretMsg)
	if err != nil {
		t.Fatalf("EncryptFrame: %v", err)
	}
	if strings.Contains(string(wire), "schedule_availability") {
		t.Fatal("plaintext leaked into Noise_XK ciphertext frame")
	}
	plain, err := bobSess.DecryptFrame(wire)
	if err != nil || string(plain) != string(secretMsg) {
		t.Fatalf("DecryptFrame mismatch: %q, err=%v", string(plain), err)
	}

	// Untrusted / revoked peer (Mallory) is rejected at handshake message 3.
	mInit, _ := trustnet.NewNoiseInitiator(mallory, bob.Public)
	bResp, _ := trustnet.NewNoiseResponder(bob)
	mm1, _ := mInit.WriteMessage1()
	_ = bResp.ReadMessage1(mm1)
	mm2, _ := bResp.WriteMessage2()
	_ = mInit.ReadMessage2(mm2)
	mm3, _, _ := mInit.WriteMessage3([]byte("mallory"))
	if _, _, err := bResp.ReadMessage3(mm3, func(peerPub []byte) bool {
		return trustnet.HostIDFromPublicKey(peerPub) == trustnet.HostIDFromPublicKey(alice.Public)
	}); !errors.Is(err, trustnet.ErrPeerRevoked) {
		t.Fatalf("expected ErrPeerRevoked for untrusted peer, got %v", err)
	}
}

func TestSealedA2APacketZeroPlaintextAndSenderAuth(t *testing.T) {
	t.Parallel()

	alice, _ := trustnet.GenerateStaticKeypair()
	bob, _ := trustnet.GenerateStaticKeypair()
	eve, _ := trustnet.GenerateStaticKeypair()

	plaintext := []byte(`{"collab_item_id":"item-1","title":"Flight itinerary","status":"done"}`)
	sealed, err := trustnet.SealA2APacket(alice, bob.Public, trustnet.ProtocolTaskSync, plaintext)
	if err != nil {
		t.Fatalf("SealA2APacket: %v", err)
	}
	if strings.Contains(string(sealed), "Flight itinerary") {
		t.Fatal("plaintext leaked into sealed A2A packet")
	}

	// Bob opens with Alice's public key.
	got, err := trustnet.OpenA2APacket(bob, alice.Public, trustnet.ProtocolTaskSync, sealed)
	if err != nil || string(got) != string(plaintext) {
		t.Fatalf("OpenA2APacket: got=%q err=%v", string(got), err)
	}

	// Eve cannot decrypt; Bob rejects wrong sender key or tampered protocol AAD or flipped bit.
	if _, err := trustnet.OpenA2APacket(eve, alice.Public, trustnet.ProtocolTaskSync, sealed); !errors.Is(err, trustnet.ErrDecryptFailed) {
		t.Fatalf("expected Eve decrypt failure, got %v", err)
	}
	if _, err := trustnet.OpenA2APacket(bob, eve.Public, trustnet.ProtocolTaskSync, sealed); !errors.Is(err, trustnet.ErrDecryptFailed) {
		t.Fatalf("expected wrong sender key failure, got %v", err)
	}
	if _, err := trustnet.OpenA2APacket(bob, alice.Public, trustnet.ProtocolFileTransfer, sealed); !errors.Is(err, trustnet.ErrDecryptFailed) {
		t.Fatalf("expected protocol AAD mismatch failure, got %v", err)
	}
	tampered := append([]byte(nil), sealed...)
	tampered[len(tampered)-1] ^= 0xff
	if _, err := trustnet.OpenA2APacket(bob, alice.Public, trustnet.ProtocolTaskSync, tampered); !errors.Is(err, trustnet.ErrDecryptFailed) {
		t.Fatalf("expected tampered ciphertext failure, got %v", err)
	}
}

func TestScheduleFreeWindowsAndTitleLeakGuard(t *testing.T) {
	t.Parallel()

	dayStart := time.Date(2026, 12, 16, 9, 0, 0, 0, time.UTC)
	dayEnd := time.Date(2026, 12, 16, 17, 0, 0, 0, time.UTC)
	busy := []trustnet.BusyInterval{
		{StartAt: dayStart.Add(1 * time.Hour), EndAt: dayStart.Add(2 * time.Hour)},
		{StartAt: dayStart.Add(90 * time.Minute), EndAt: dayStart.Add(3 * time.Hour)}, // overlapping
		{StartAt: dayStart.Add(5 * time.Hour), EndAt: dayStart.Add(6 * time.Hour)},
	}
	slots := trustnet.ComputeFreeWindowsFromBusyIntervals(busy, dayStart, dayEnd, 30*time.Minute)
	if len(slots) != 3 {
		t.Fatalf("got %d free slots, want 3: %+v", len(slots), slots)
	}

	// Raw JSON containing calendar titles or attendees MUST fail closed.
	for _, leaky := range []string{
		`{"timezone":"UTC","free_slots":[],"title":"Private doctor visit"}`,
		`{"timezone":"UTC","free_slots":[{"start_at":"2026-12-16T09:00:00Z","end_at":"2026-12-16T10:00:00Z","meeting_title":"Salary review"}]}`,
		`{"timezone":"UTC","attendees":["boss@corp.example"]}`,
	} {
		if err := trustnet.RejectForbiddenCalendarFields([]byte(leaky)); !errors.Is(err, trustnet.ErrCalendarTitleLeak) {
			t.Fatalf("expected ErrCalendarTitleLeak for %s, got %v", leaky, err)
		}
	}
}

func TestMutualTrustHardPrivacyGateRevocationAndIsolatedGroupContext(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	repo := trustnet.NewMemoryRepository()
	svc := trustnet.NewService(repo, testBox(t), trustnet.Options{})
	tenantID := "ten_t10"
	aliceAcc, bobAcc := "acc_alice", "acc_bob"

	// 1. Alice creates a one-time invite + QR URI.
	inv, err := svc.CreateInvite(ctx, tenantID, aliceAcc, trustnet.CreateInviteInput{
		DisplayName: "Alice",
		Label:       "Family & Friends",
		TTLMinutes:  30,
	})
	if err != nil {
		t.Fatalf("CreateInvite: %v", err)
	}
	if !strings.HasPrefix(inv.InviteCode, trustnet.InviteCodePrefix) || !strings.HasPrefix(inv.QRURI, trustnet.InviteQRScheme) {
		t.Fatalf("unexpected invite code/QR: code=%q qr=%q", inv.InviteCode, inv.QRURI)
	}

	// 2. Bob redeems the QR URI -> peer enters pending_remote_consent (NOT active yet!).
	bobPeerForAlice, err := svc.RedeemInvite(ctx, tenantID, bobAcc, trustnet.RedeemInviteInput{
		InviteInput:      inv.QRURI,
		LocalDisplayName: "Bob",
	})
	if err != nil {
		t.Fatalf("RedeemInvite: %v", err)
	}
	if bobPeerForAlice.Status != trustnet.PeerStatusPendingRemoteConsent {
		t.Fatalf("expected pending_remote_consent before Alice approves, got %q", bobPeerForAlice.Status)
	}

	// Replay redemption of the same one-time code must fail!
	if _, err := svc.RedeemInvite(ctx, tenantID, "acc_charlie", trustnet.RedeemInviteInput{
		InviteInput:      inv.QRURI,
		LocalDisplayName: "Charlie",
	}); !errors.Is(err, trustnet.ErrInviteUsed) {
		t.Fatalf("expected ErrInviteUsed on replay, got %v", err)
	}

	// Before Alice approves, Bob cannot stage A2A exchanges.
	if _, err := svc.ProposeTaskSync(ctx, tenantID, bobAcc, bobPeerForAlice.ID, "", trustnet.TaskSyncPayload{
		CollabItemID: "t1", Title: "Plan dinner", Status: "todo", OwnerSide: "shared", Revision: 1,
	}); !errors.Is(err, trustnet.ErrPeerNotActive) {
		t.Fatalf("expected ErrPeerNotActive before mutual consent, got %v", err)
	}

	// 3. Alice explicitly approves Bob -> BOTH sides transition to active with identical safety fingerprints!
	alicePeers, err := svc.ListPeers(ctx, tenantID, aliceAcc)
	if err != nil || len(alicePeers) != 1 || alicePeers[0].Status != trustnet.PeerStatusPendingLocalConsent {
		t.Fatalf("expected 1 pending_local_consent peer on Alice, got %+v err=%v", alicePeers, err)
	}
	alicePeerForBob, err := svc.RespondPeerConsent(ctx, tenantID, aliceAcc, alicePeers[0].ID, "approve", "Bob")
	if err != nil {
		t.Fatalf("RespondPeerConsent: %v", err)
	}
	if alicePeerForBob.Status != trustnet.PeerStatusActive {
		t.Fatalf("expected active peer after mutual consent, got %q", alicePeerForBob.Status)
	}
	if alicePeerForBob.SafetyFingerprint != bobPeerForAlice.SafetyFingerprint {
		t.Fatalf("safety fingerprints disagree: alice=%q bob=%q", alicePeerForBob.SafetyFingerprint, bobPeerForAlice.SafetyFingerprint)
	}

	// 4. Hard Privacy Gate: staging a file transfer stays pending_owner_approval (0 bytes sent)
	//    and blocks raw secrets automatically!
	if _, err := svc.ProposeFileTransfer(
		ctx, tenantID, aliceAcc, alicePeerForBob.ID, "", "secrets.txt", "text/plain",
		base64.StdEncoding.EncodeToString([]byte("-----BEGIN RSA PRIVATE KEY-----\nabc")), "",
	); !errors.Is(err, trustnet.ErrSecretScanBlocked) {
		t.Fatalf("expected ErrSecretScanBlocked on private key upload, got %v", err)
	}

	fileBytes := []byte("Weekend trip packing checklist: tent, lantern, snacks")
	staged, err := svc.ProposeFileTransfer(
		ctx, tenantID, aliceAcc, alicePeerForBob.ID, "", "packing.txt", "text/plain",
		base64.StdEncoding.EncodeToString(fileBytes), "For Saturday",
	)
	if err != nil {
		t.Fatalf("ProposeFileTransfer: %v", err)
	}
	if staged.Status != trustnet.ExchangeStatusPendingOwnerApproval || staged.WireEnvelopeB64 != "" {
		t.Fatalf("expected pending_owner_approval with empty wire envelope, got status=%q wireLen=%d", staged.Status, len(staged.WireEnvelopeB64))
	}

	// Tampered payload hash lock MUST fail approval!
	if _, err := svc.ApproveExchange(ctx, tenantID, aliceAcc, staged.ID, strings.Repeat("0", 64)); !errors.Is(err, trustnet.ErrPayloadHashMismatch) {
		t.Fatalf("expected ErrPayloadHashMismatch, got %v", err)
	}

	// Exact payload hash lock approves, encrypts E2EE, and produces opaque wire envelope.
	sent, err := svc.ApproveExchange(ctx, tenantID, aliceAcc, staged.ID, staged.PayloadSHA256)
	if err != nil {
		t.Fatalf("ApproveExchange: %v", err)
	}
	if sent.Status != trustnet.ExchangeStatusApprovedAndSent || sent.WireEnvelopeB64 == "" {
		t.Fatalf("expected approved_and_sent with E2EE wire envelope, got %+v", sent)
	}
	if strings.Contains(sent.WireEnvelopeB64, "packing") {
		t.Fatal("wire envelope leaked filename plaintext")
	}

	// 5. Bob decrypts and verifies SHA-256 of Alice's E2EE file envelope.
	aliceID, _, _ := svc.EnsureIdentity(ctx, tenantID, aliceAcc, "Alice")
	received, err := svc.ReceiveInboundEnvelope(ctx, tenantID, bobAcc, aliceID.HostID, sent.WireEnvelopeB64, sent.ID)
	if err != nil {
		t.Fatalf("ReceiveInboundEnvelope: %v", err)
	}
	if received.Status != trustnet.ExchangeStatusReceivedPendingAccept || received.FileName != "packing.txt" || received.FileSHA256 != staged.FileSHA256 {
		t.Fatalf("unexpected received exchange: %+v", received)
	}

	// 6. Strictly isolated temporary group assistant context.
	grp, err := svc.CreateGroupContext(ctx, tenantID, aliceAcc, trustnet.CreateGroupInput{
		Title:         "Saturday Hike Planning",
		Purpose:       "Coordinate departure time and carpool only",
		MemberPeerIDs: []string{alicePeerForBob.ID},
		TTLHours:      24,
	})
	if err != nil {
		t.Fatalf("CreateGroupContext: %v", err)
	}
	if grp.AllowPersonalMemory || grp.AllowLocalVault || grp.AllowPersonalConnectors || grp.IsolationMode != trustnet.IsolationModeStrictEphemeral {
		t.Fatalf("group context isolation invariants failed: %+v", grp)
	}
	if _, err := svc.PostGroupMessage(ctx, tenantID, aliceAcc, grp.ID, "Alice", "Meet at 08:30 trailhead."); err != nil {
		t.Fatalf("PostGroupMessage: %v", err)
	}
	snap, err := svc.BuildIsolatedGroupPromptContext(ctx, tenantID, aliceAcc, grp.ID)
	if err != nil {
		t.Fatalf("BuildIsolatedGroupPromptContext: %v", err)
	}
	if snap.AllowPersonalMemory || snap.AllowLocalVault || snap.AllowPersonalConnectors || len(snap.Messages) != 1 {
		t.Fatalf("unexpected isolated group snapshot: %+v", snap)
	}
	if _, err := svc.CloseGroupContext(ctx, tenantID, aliceAcc, grp.ID); err != nil {
		t.Fatalf("CloseGroupContext: %v", err)
	}
	if _, err := svc.PostGroupMessage(ctx, tenantID, aliceAcc, grp.ID, "Alice", "After close"); !errors.Is(err, trustnet.ErrGroupClosed) {
		t.Fatalf("expected ErrGroupClosed after closing group, got %v", err)
	}

	// 7. One-click RevokePeer immediately cancels pending outbound disclosures and blocks future traffic!
	pending2, err := svc.ProposeTaskSync(ctx, tenantID, aliceAcc, alicePeerForBob.ID, "", trustnet.TaskSyncPayload{
		CollabItemID: "t2", Title: "Bring water", Status: "todo", OwnerSide: "local", Revision: 1,
	})
	if err != nil {
		t.Fatalf("ProposeTaskSync: %v", err)
	}
	if _, err := svc.RevokePeer(ctx, tenantID, aliceAcc, alicePeerForBob.ID); err != nil {
		t.Fatalf("RevokePeer: %v", err)
	}
	if _, err := svc.ApproveExchange(ctx, tenantID, aliceAcc, pending2.ID, pending2.PayloadSHA256); err == nil {
		t.Fatal("expected error approving exchange for revoked peer")
	}
	bobID, _, _ := svc.EnsureIdentity(ctx, tenantID, bobAcc, "Bob")
	if _, err := svc.ReceiveInboundEnvelope(ctx, tenantID, aliceAcc, bobID.HostID, sent.WireEnvelopeB64, "env_after_revoke"); !errors.Is(err, trustnet.ErrPeerRevoked) {
		t.Fatalf("expected ErrPeerRevoked on inbound packet from revoked peer, got %v", err)
	}
}

func TestTrustNetworkAirGapHardBlockAndNetworkActivityLedger(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	ledger := &networkactivity.Ledger{}
	repo := trustnet.NewMemoryRepository()
	svc := trustnet.NewService(repo, testBox(t), trustnet.Options{
		Ledger: ledger,
		CompanionLink: func(_ context.Context, _, _ string) trustnet.CompanionLink {
			return trustnet.CompanionLink{
				EndpointURL: srv.URL,
				RelayURL:    "wss://relay.example.test",
				AuthToken:   "lgrt_test",
				AirGapped:   true,
			}
		},
	})

	ctx := context.Background()
	_, err := svc.SyncWithCloud(ctx, "ten_airgap", "acc_owner")
	if !errors.Is(err, trustnet.ErrAirGapped) {
		t.Fatalf("expected ErrAirGapped, got %v", err)
	}
	if hits.Load() != 0 {
		t.Fatalf("air-gapped sync dialed remote server %d times, want 0", hits.Load())
	}
	events := ledger.Snapshot("acc_owner")
	foundBlocked := false
	for _, e := range events {
		if e.Source == networkactivity.SourceTrustA2A && e.Reason == networkactivity.ReasonBlockedByAirgap && e.Sent == 0 {
			foundBlocked = true
			break
		}
	}
	if !foundBlocked {
		t.Fatalf("expected blocked_by_airgap event with source=%s and 0 bytes sent, got %+v", networkactivity.SourceTrustA2A, events)
	}

	// Process-wide airgap.SetEnabled also hard-blocks HTTPPeerRelayClient at transport level.
	_, _ = airgap.SetEnabled(true, "test", false)
	defer func() { _, _ = airgap.SetEnabled(false, "test", false) }()

	httpClient := trustnet.NewHTTPPeerRelayClient(http.DefaultTransport, ledger, nil)
	if err := httpClient.RegisterHost(ctx, "https://companion.example.invalid", "tok", strings.Repeat("a", 32), base64.RawURLEncoding.EncodeToString(make([]byte, 32))); !errors.Is(err, trustnet.ErrAirGapped) {
		t.Fatalf("expected transport ErrAirGapped for public host under airgap.Enabled(), got %v", err)
	}
}
