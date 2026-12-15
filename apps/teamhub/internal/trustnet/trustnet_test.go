package trustnet_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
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
	if err := httpClient.RegisterHost(ctx, "https://companion.example.invalid", "tok", strings.Repeat("a", 32), base64.RawURLEncoding.EncodeToString(make([]byte, 32)), make([]byte, 32)); !errors.Is(err, trustnet.ErrAirGapped) {
		t.Fatalf("expected transport ErrAirGapped for public host under airgap.Enabled(), got %v", err)
	}
}

type wrappedNonMemoryRepo struct {
	trustnet.Repository
	mirrorCalls int
}

func (w *wrappedNonMemoryRepo) MirrorMutualConsentLocal(ctx context.Context, tenantID, approvingAccountID, localHostID, decision string, now time.Time) error {
	w.mirrorCalls++
	return w.Repository.MirrorMutualConsentLocal(ctx, tenantID, approvingAccountID, localHostID, decision, now)
}

type fakeCloudPeerRelay struct {
	mu           sync.Mutex
	invites      map[string]trustnet.CloudInviteRecord
	envelopes    []trustnet.CloudEnvelopeRecord
	acked        map[string]bool
	nextSeq      int
	depositCalls atomic.Int32
}

func newFakeCloudPeerRelay() *fakeCloudPeerRelay {
	return &fakeCloudPeerRelay{
		invites: map[string]trustnet.CloudInviteRecord{},
		acked:   map[string]bool{},
	}
}

func (f *fakeCloudPeerRelay) RegisterHost(context.Context, string, string, string, string, []byte) error {
	return nil
}

func (f *fakeCloudPeerRelay) CreateInvite(_ context.Context, _, _ string, req trustnet.CloudInviteRequest) (trustnet.CloudInviteRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec := trustnet.CloudInviteRecord{
		InviteCodeHash:    req.InviteCodeHash,
		CreatorHostID:     req.CreatorHostID,
		CreatorPublicKey:  req.CreatorPublicKey,
		OpaqueMetadataB64: req.OpaqueMetadataB64,
		Status:            trustnet.InviteStatusPending,
	}
	f.invites[req.InviteCodeHash] = rec
	return rec, nil
}

func (f *fakeCloudPeerRelay) ClaimInvite(_ context.Context, _, _ string, req trustnet.CloudClaimInviteRequest) (trustnet.CloudInviteRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.invites[req.InviteCodeHash]
	if !ok {
		return trustnet.CloudInviteRecord{}, trustnet.ErrNotFound
	}
	rec.Status = trustnet.InviteStatusClaimed
	rec.ClaimedByHostID = req.ClaimerHostID
	rec.ClaimedPublicKey = req.ClaimerPublicKey
	rec.ClaimEnvelopeB64 = req.ClaimEnvelopeB64
	f.invites[req.InviteCodeHash] = rec
	return rec, nil
}

func (f *fakeCloudPeerRelay) GetInvite(_ context.Context, _, _, codeHash string) (trustnet.CloudInviteRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	rec, ok := f.invites[codeHash]
	if !ok {
		return trustnet.CloudInviteRecord{}, trustnet.ErrNotFound
	}
	return rec, nil
}

func (f *fakeCloudPeerRelay) RevokeInvite(_ context.Context, _, _, codeHash string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if rec, ok := f.invites[codeHash]; ok {
		rec.Status = trustnet.InviteStatusRevoked
		f.invites[codeHash] = rec
	}
	return nil
}

func (f *fakeCloudPeerRelay) DepositEnvelope(_ context.Context, _, _ string, req trustnet.CloudDepositEnvelopeRequest) (trustnet.CloudEnvelopeRecord, error) {
	f.depositCalls.Add(1)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.nextSeq++
	id := req.EnvelopeID
	if id == "" {
		id = "penv_" + strings.Repeat("0", 4) + string(rune('a'+(f.nextSeq%26))) + "_" + time.Now().UTC().Format("150405.000000000")
	}
	rec := trustnet.CloudEnvelopeRecord{
		EnvelopeID:      id,
		SenderHostID:    req.SenderHostID,
		RecipientHostID: req.RecipientHostID,
		CipherKind:      req.CipherKind,
		CiphertextB64:   req.CiphertextB64,
	}
	f.envelopes = append(f.envelopes, rec)
	return rec, nil
}

func (f *fakeCloudPeerRelay) ListEnvelopes(_ context.Context, _, _, hostID string, limit int) ([]trustnet.CloudEnvelopeRecord, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := []trustnet.CloudEnvelopeRecord{}
	for _, env := range f.envelopes {
		if env.RecipientHostID == hostID && !f.acked[env.EnvelopeID] {
			out = append(out, env)
			if len(out) >= limit {
				break
			}
		}
	}
	return out, nil
}

func (f *fakeCloudPeerRelay) AckEnvelope(_ context.Context, _, _, envelopeID string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.acked[envelopeID] = true
	return nil
}

func (f *fakeCloudPeerRelay) RevokePeer(context.Context, string, string, trustnet.CloudRevokePeerRequest) error {
	return nil
}

func TestMutualConsentLocalMirrorWorksOnNonMemoryRepository(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	wrapped := &wrappedNonMemoryRepo{Repository: trustnet.NewMemoryRepository()}
	svc := trustnet.NewService(wrapped, testBox(t), trustnet.Options{})

	inv, err := svc.CreateInvite(ctx, "ten_pg", "acc_alice", trustnet.CreateInviteInput{Label: "Partner"})
	if err != nil {
		t.Fatalf("CreateInvite: %v", err)
	}
	bobPeer, err := svc.RedeemInvite(ctx, "ten_pg", "acc_bob", trustnet.RedeemInviteInput{
		InviteInput:     inv.QRURI,
		PeerDisplayName: "Alice",
	})
	if err != nil {
		t.Fatalf("RedeemInvite: %v", err)
	}
	if bobPeer.Status != trustnet.PeerStatusPendingRemoteConsent {
		t.Fatalf("bob initial status = %q, want pending_remote_consent", bobPeer.Status)
	}
	alicePeers, err := svc.ListPeers(ctx, "ten_pg", "acc_alice")
	if err != nil || len(alicePeers) != 1 {
		t.Fatalf("alice peers = %+v (err=%v)", alicePeers, err)
	}
	if _, err := svc.RespondPeerConsent(ctx, "ten_pg", "acc_alice", alicePeers[0].ID, "approve", "Bob"); err != nil {
		t.Fatalf("RespondPeerConsent: %v", err)
	}
	if wrapped.mirrorCalls != 1 {
		t.Fatalf("expected MirrorMutualConsentLocal called via Repository interface, got %d", wrapped.mirrorCalls)
	}
	bobPeers, err := svc.ListPeers(ctx, "ten_pg", "acc_bob")
	if err != nil || len(bobPeers) != 1 || bobPeers[0].Status != trustnet.PeerStatusActive || bobPeers[0].RemoteConsent != trustnet.ConsentApproved {
		t.Fatalf("bob peer must advance to active on non-memory repo, got %+v (err=%v)", bobPeers, err)
	}
}

func TestCrossCloudMutualConsentReceiptSyncAndSpamResilience(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cloud := newFakeCloudPeerRelay()
	linkFn := func(_ context.Context, _, _ string) trustnet.CompanionLink {
		return trustnet.CompanionLink{
			EndpointURL: "https://companion.example.test",
			RelayURL:    "wss://companion.example.test/v1/connect",
			AuthToken:   "tok_test",
		}
	}

	// Alice and Bob live on completely separate TeamHub instances (separate repositories).
	aliceSvc := trustnet.NewService(trustnet.NewMemoryRepository(), testBox(t), trustnet.Options{
		CompanionLink: linkFn,
		CloudClient:   cloud,
	})
	bobSvc := trustnet.NewService(trustnet.NewMemoryRepository(), testBox(t), trustnet.Options{
		CompanionLink: linkFn,
		CloudClient:   cloud,
	})

	inv, err := aliceSvc.CreateInvite(ctx, "ten_a", "acc_alice", trustnet.CreateInviteInput{Label: "Bob"})
	if err != nil {
		t.Fatalf("alice CreateInvite: %v", err)
	}
	bobPeer, err := bobSvc.RedeemInvite(ctx, "ten_b", "acc_bob", trustnet.RedeemInviteInput{
		InviteInput:     inv.QRURI,
		PeerDisplayName: "Alice",
	})
	if err != nil {
		t.Fatalf("bob RedeemInvite: %v", err)
	}
	if bobPeer.Status != trustnet.PeerStatusPendingRemoteConsent {
		t.Fatalf("bob status = %q, want pending_remote_consent", bobPeer.Status)
	}

	// Alice syncs claimed invite, then approves Bob -> sends E2EE trust_consent_ack to Companion Cloud.
	syncA, err := aliceSvc.SyncWithCloud(ctx, "ten_a", "acc_alice")
	if err != nil || syncA.ClaimedInvites != 1 {
		t.Fatalf("alice SyncWithCloud = %+v, err=%v", syncA, err)
	}
	alicePeers, _ := aliceSvc.ListPeers(ctx, "ten_a", "acc_alice")
	if len(alicePeers) != 1 {
		t.Fatalf("expected 1 peer for alice, got %d", len(alicePeers))
	}
	approvedA, err := aliceSvc.RespondPeerConsent(ctx, "ten_a", "acc_alice", alicePeers[0].ID, "approve", "Bob")
	if err != nil || approvedA.Status != trustnet.PeerStatusActive {
		t.Fatalf("alice approve = %+v, err=%v", approvedA, err)
	}

	// Inject 60 junk spam envelopes ahead of Alice's consent receipt in Bob's mailbox to test anti-starvation.
	bobID, _, err := bobSvc.EnsureIdentity(ctx, "ten_b", "acc_bob", "Bob")
	if err != nil {
		t.Fatalf("bob EnsureIdentity: %v", err)
	}
	spamEnvelopes := make([]trustnet.CloudEnvelopeRecord, 0, 60)
	for i := 0; i < 60; i++ {
		spamEnvelopes = append(spamEnvelopes, trustnet.CloudEnvelopeRecord{
			EnvelopeID:      "penv_spam_" + string(rune('a'+(i/26))) + string(rune('a'+(i%26))),
			SenderHostID:    strings.Repeat("f", 32),
			RecipientHostID: bobID.HostID,
			CipherKind:      "sealed_a2a",
			CiphertextB64:   base64.RawURLEncoding.EncodeToString([]byte("junk-spam-payload")),
		})
	}
	cloud.envelopes = append(spamEnvelopes, cloud.envelopes...)

	// Bob syncs -> all 60 junk envelopes are acked/discarded AND Alice's consent receipt advances Bob to active!
	syncB, err := bobSvc.SyncWithCloud(ctx, "ten_b", "acc_bob")
	if err != nil {
		t.Fatalf("bob SyncWithCloud: %v", err)
	}
	if syncB.ReceivedEnvelopes != 1 {
		t.Fatalf("bob SyncWithCloud received_envelopes = %d, want 1 (consent receipt)", syncB.ReceivedEnvelopes)
	}
	bobPeers, err := bobSvc.ListPeers(ctx, "ten_b", "acc_bob")
	if err != nil || len(bobPeers) != 1 || bobPeers[0].Status != trustnet.PeerStatusActive || bobPeers[0].RemoteConsent != trustnet.ConsentApproved {
		t.Fatalf("bob peer should be active after cross-cloud consent receipt sync, got %+v (err=%v)", bobPeers, err)
	}

	// Bob can now propose a schedule exchange without 409 PEER_NOT_ACTIVE!
	slotStart := time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC)
	slotEnd := time.Date(2026, 12, 16, 11, 0, 0, 0, time.UTC)
	if _, err := bobSvc.ProposeScheduleAvailability(ctx, "ten_b", "acc_bob", bobPeers[0].ID, "", trustnet.ScheduleAvailabilityPayload{
		Timezone:        "UTC",
		DurationMinutes: 30,
		FreeSlots: []trustnet.FreeTimeSlot{
			{StartAt: slotStart, EndAt: slotEnd, Preference: "available"},
		},
	}); err != nil {
		t.Fatalf("bob ProposeScheduleAvailability after mutual consent sync failed: %v", err)
	}
}

func TestTrustNetworkIntegrityDLPTamperedClaimAndTOCTOURaces(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	cloud := newFakeCloudPeerRelay()
	linkFn := func(_ context.Context, _, _ string) trustnet.CompanionLink {
		return trustnet.CompanionLink{
			EndpointURL: "https://companion.example.test",
			RelayURL:    "wss://companion.example.test/v1/connect",
			AuthToken:   "tok_test",
		}
	}
	repo := trustnet.NewMemoryRepository()
	svc := trustnet.NewService(repo, testBox(t), trustnet.Options{
		CompanionLink: linkFn,
		CloudClient:   cloud,
	})
	tenantID := "ten_hardening"

	// 1. Concurrent RedeemInvite (6 accounts racing on 1 local invite) -> strictly 1 succeeds.
	raceInv, err := svc.CreateInvite(ctx, tenantID, "acc_inviter", trustnet.CreateInviteInput{
		DisplayName: "Inviter",
		Label:       "Single Use",
	})
	if err != nil {
		t.Fatalf("CreateInvite: %v", err)
	}
	const redeemers = 6
	var wg sync.WaitGroup
	var mu sync.Mutex
	redeemSuccess := 0
	redeemUsed := 0
	winnerAcc := ""
	for i := 0; i < redeemers; i++ {
		acc := "acc_redeemer_" + string(rune('a'+i))
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, rErr := svc.RedeemInvite(ctx, tenantID, acc, trustnet.RedeemInviteInput{
				InviteInput:      raceInv.QRURI,
				LocalDisplayName: acc,
			})
			mu.Lock()
			defer mu.Unlock()
			switch {
			case rErr == nil:
				redeemSuccess++
				winnerAcc = acc
			case errors.Is(rErr, trustnet.ErrInviteUsed):
				redeemUsed++
			default:
				t.Errorf("unexpected RedeemInvite error for %s: %v", acc, rErr)
			}
		}()
	}
	wg.Wait()
	if redeemSuccess != 1 || redeemUsed != redeemers-1 {
		t.Fatalf("concurrent RedeemInvite succeeded=%d used=%d, want 1 and %d", redeemSuccess, redeemUsed, redeemers-1)
	}

	// Approve winner so Alice (acc_inviter) and Bob (winnerAcc) are active peers.
	inviterPeers, _ := svc.ListPeers(ctx, tenantID, "acc_inviter")
	if len(inviterPeers) != 1 {
		t.Fatalf("expected strictly 1 pending peer on inviter, got %d", len(inviterPeers))
	}
	alicePeer, err := svc.RespondPeerConsent(ctx, tenantID, "acc_inviter", inviterPeers[0].ID, "approve", "Bob")
	if err != nil || alicePeer.Status != trustnet.PeerStatusActive {
		t.Fatalf("RespondPeerConsent: peer=%+v err=%v", alicePeer, err)
	}

	// 2. Outbound 600 KiB+ file with secret past 512 KiB must be rejected by DLP scanner.
	largeWithSecret := append(bytes.Repeat([]byte("A"), 600*1024), []byte(" token=ghp_1234567890abcdef1234567890 ")...)
	if _, err := svc.ProposeFileTransfer(
		ctx, tenantID, "acc_inviter", alicePeer.ID, "", "big.txt", "text/plain",
		base64.StdEncoding.EncodeToString(largeWithSecret), "",
	); !errors.Is(err, trustnet.ErrSecretScanBlocked) {
		t.Fatalf("600 KiB offset ghp_ secret = %v, want ErrSecretScanBlocked", err)
	}

	// 3. Inbound GroupContextID belonging to Alice (another account) must be stripped on Bob's side,
	//    and concurrent ApproveExchange (10 goroutines) must succeed strictly once with 1 DepositEnvelope call.
	aliceGrp, err := svc.CreateGroupContext(ctx, tenantID, "acc_inviter", trustnet.CreateGroupInput{
		Title:         "Alice Private Group",
		MemberPeerIDs: []string{alicePeer.ID},
	})
	if err != nil {
		t.Fatalf("CreateGroupContext: %v", err)
	}
	staged, err := svc.ProposeTaskSync(ctx, tenantID, "acc_inviter", alicePeer.ID, aliceGrp.ID, trustnet.TaskSyncPayload{
		CollabItemID: "item_1", Title: "Sync agenda", Status: "todo", OwnerSide: "shared", Revision: 1,
	})
	if err != nil {
		t.Fatalf("ProposeTaskSync: %v", err)
	}
	cloud.depositCalls.Store(0)
	const approvers = 10
	approveSuccess := 0
	approveConflict := 0
	var approvedWire string
	for i := 0; i < approvers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, aErr := svc.ApproveExchange(ctx, tenantID, "acc_inviter", staged.ID, staged.PayloadSHA256)
			mu.Lock()
			defer mu.Unlock()
			switch {
			case aErr == nil:
				approveSuccess++
				approvedWire = res.WireEnvelopeB64
			case errors.Is(aErr, trustnet.ErrConflict):
				approveConflict++
			default:
				t.Errorf("unexpected ApproveExchange error: %v", aErr)
			}
		}()
	}
	wg.Wait()
	if approveSuccess != 1 || approveConflict != approvers-1 || cloud.depositCalls.Load() != 1 {
		t.Fatalf("concurrent ApproveExchange succeeded=%d conflicts=%d deposits=%d, want 1/%d/1",
			approveSuccess, approveConflict, cloud.depositCalls.Load(), approvers-1)
	}

	aliceID, aliceKP, err := svc.EnsureIdentity(ctx, tenantID, "acc_inviter", "Inviter")
	if err != nil {
		t.Fatalf("EnsureIdentity alice: %v", err)
	}
	defer aliceKP.Zeroize()

	received, err := svc.ReceiveInboundEnvelope(ctx, tenantID, winnerAcc, aliceID.HostID, approvedWire, "")
	if err != nil {
		t.Fatalf("ReceiveInboundEnvelope: %v", err)
	}
	if received.GroupContextID != "" {
		t.Fatalf("expected foreign GroupContextID stripped, got %q", received.GroupContextID)
	}

	// 4. Replay of identical ciphertext (with empty OR new remoteEnvelopeID) must return ErrConflict.
	if _, err := svc.ReceiveInboundEnvelope(ctx, tenantID, winnerAcc, aliceID.HostID, approvedWire, ""); !errors.Is(err, trustnet.ErrConflict) {
		t.Fatalf("replay with empty envelope ID = %v, want ErrConflict", err)
	}
	if _, err := svc.ReceiveInboundEnvelope(ctx, tenantID, winnerAcc, aliceID.HostID, approvedWire, "env_replayed_other_id"); !errors.Is(err, trustnet.ErrConflict) {
		t.Fatalf("replay with forged envelope ID = %v, want ErrConflict", err)
	}

	// 5. Inbound file transfer with path traversal filename ../../../../etc/passwd must be rejected with ErrInvalidInput.
	_, bobKP, err := svc.EnsureIdentity(ctx, tenantID, winnerAcc, "Bob")
	if err != nil {
		t.Fatalf("EnsureIdentity bob: %v", err)
	}
	defer bobKP.Zeroize()
	maliciousBytes := []byte("root:x:0:0")
	maliciousSum := sha256.Sum256(maliciousBytes)
	maliciousPayload, _ := json.Marshal(trustnet.FileTransferPayload{
		FileName:      "../../../../etc/passwd",
		MediaType:     "text/plain",
		SizeBytes:     int64(len(maliciousBytes)),
		FileSHA256:    hex.EncodeToString(maliciousSum[:]),
		ContentBase64: base64.StdEncoding.EncodeToString(maliciousBytes),
	})
	innerBytes, _ := json.Marshal(trustnet.SealedA2AEnvelopeInner{
		Version:  1,
		Protocol: trustnet.ProtocolFileTransfer,
		SentAt:   time.Now().UTC(),
		Payload:  maliciousPayload,
	})
	maliciousCipher, err := trustnet.SealA2APacket(aliceKP, bobKP.Public, trustnet.ProtocolFileTransfer, innerBytes)
	if err != nil {
		t.Fatalf("SealA2APacket malicious file: %v", err)
	}
	if _, err := svc.ReceiveInboundEnvelope(ctx, tenantID, winnerAcc, aliceID.HostID, base64.RawURLEncoding.EncodeToString(maliciousCipher), "env_traversal"); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("inbound traversal filename = %v, want ErrInvalidInput", err)
	}

	// 6. Tampered ClaimEnvelopeB64 must fail closed and NEVER revive an explicitly revoked peer.
	if _, err := svc.RevokePeer(ctx, tenantID, "acc_inviter", alicePeer.ID); err != nil {
		t.Fatalf("RevokePeer: %v", err)
	}
	tamperInv, err := svc.CreateInvite(ctx, tenantID, "acc_inviter", trustnet.CreateInviteInput{
		DisplayName: "Inviter",
		Label:       "Tamper Test",
	})
	if err != nil {
		t.Fatalf("CreateInvite tamper: %v", err)
	}
	bobID, _, _ := svc.EnsureIdentity(ctx, tenantID, winnerAcc, "Bob")
	if _, err := cloud.ClaimInvite(ctx, "", "", trustnet.CloudClaimInviteRequest{
		InviteCodeHash:   tamperInv.InviteCodeHash,
		ClaimerHostID:    bobID.HostID,
		ClaimerPublicKey: bobID.PublicKeyB64,
		ClaimEnvelopeB64: base64.RawURLEncoding.EncodeToString([]byte("corrupted-tampered-ciphertext")),
	}); err != nil {
		t.Fatalf("cloud ClaimInvite tamper: %v", err)
	}
	syncRes, err := svc.SyncWithCloud(ctx, tenantID, "acc_inviter")
	if err != nil {
		t.Fatalf("SyncWithCloud tamper: %v", err)
	}
	if syncRes.ClaimedInvites != 0 {
		t.Fatalf("tampered claim on revoked peer accepted %d invites, want 0", syncRes.ClaimedInvites)
	}
	afterPeer, ok, err := repo.GetPeerByHostID(ctx, tenantID, "acc_inviter", bobID.HostID)
	if err != nil || !ok || afterPeer.Status != trustnet.PeerStatusRevoked {
		t.Fatalf("revoked peer was revived: peer=%+v ok=%v err=%v", afterPeer, ok, err)
	}

	// Also verify tampered ClaimEnvelopeB64 from a brand-new host fails closed.
	freshKP, _ := trustnet.GenerateStaticKeypair()
	defer freshKP.Zeroize()
	freshInv, _ := svc.CreateInvite(ctx, tenantID, "acc_inviter", trustnet.CreateInviteInput{Label: "Fresh Tamper"})
	_, _ = cloud.ClaimInvite(ctx, "", "", trustnet.CloudClaimInviteRequest{
		InviteCodeHash:   freshInv.InviteCodeHash,
		ClaimerHostID:    trustnet.HostIDFromPublicKey(freshKP.Public),
		ClaimerPublicKey: trustnet.EncodePublicKey(freshKP.Public),
		ClaimEnvelopeB64: base64.RawURLEncoding.EncodeToString([]byte("invalid-claim-bytes")),
	})
	freshSync, err := svc.SyncWithCloud(ctx, tenantID, "acc_inviter")
	if err != nil || freshSync.ClaimedInvites != 0 {
		t.Fatalf("tampered claim from unknown host should fail closed: res=%+v err=%v", freshSync, err)
	}

	// 7. All 8 TrustNet NUL probes must return ErrInvalidInput.
	if _, err := svc.CreateInvite(ctx, tenantID, "acc_inviter", trustnet.CreateInviteInput{Label: "bad\x00label"}); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("CreateInvite NUL label = %v, want ErrInvalidInput", err)
	}
	if err := svc.RevokeInvite(ctx, tenantID, "acc_inviter", "tinv_\x00bad"); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("RevokeInvite NUL path = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.RespondPeerConsent(ctx, tenantID, "acc_inviter", "tpeer_\x00bad", "approve", "Ok"); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("RespondPeerConsent NUL path = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.RevokePeer(ctx, tenantID, "acc_inviter", "tpeer_\x00bad"); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("RevokePeer NUL path = %v, want ErrInvalidInput", err)
	}
	if _, _, err := svc.ListGroupMessages(ctx, tenantID, "acc_inviter", "tgrp_\x00bad"); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("ListGroupMessages NUL path = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ApproveExchange(ctx, tenantID, "acc_inviter", "ta2a_\x00bad", ""); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("ApproveExchange NUL path = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.RejectExchange(ctx, tenantID, "acc_inviter", "ta2a_\x00bad"); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("RejectExchange NUL path = %v, want ErrInvalidInput", err)
	}
	if _, err := svc.ListExchanges(ctx, tenantID, "acc_inviter", "tpeer_\x00bad", ""); !errors.Is(err, trustnet.ErrInvalidInput) {
		t.Fatalf("ListExchanges NUL peer query = %v, want ErrInvalidInput", err)
	}
}
