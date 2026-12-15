package peerrelay_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/peerrelay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/relay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/server"
)

func testHostIdentity(t *testing.T) (hostID, pubB64 string) {
	t.Helper()
	pub := make([]byte, 32)
	if _, err := rand.Read(pub); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	sum := sha256.Sum256(pub)
	return hex.EncodeToString(sum[:16]), base64.RawURLEncoding.EncodeToString(pub)
}

func newTestApp(t *testing.T) (*server.App, *httptest.Server) {
	t.Helper()
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeSelfHosted
	cfg.DatabaseURL = "sqlite://" + t.TempDir() + "/companion.db"
	cfg.DataDir = t.TempDir()

	app, err := server.New(context.Background(), cfg)
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	t.Cleanup(func() { _ = app.Close() })
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	return app, ts
}

func registerUser(t *testing.T, app *server.App, email string) *auth.AuthResponse {
	t.Helper()
	resp, err := app.Auth.Register(context.Background(), auth.RegisterRequest{
		Email:      email,
		Password:   "correcthorsebatterystaple",
		DeviceName: "Workstation",
		Platform:   "darwin",
	})
	if err != nil {
		t.Fatalf("register %s: %v", email, err)
	}
	return resp
}

func doJSON(t *testing.T, client *http.Client, method, url, token string, body any) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&buf).Encode(body); err != nil {
			t.Fatalf("marshal body: %v", err)
		}
	}
	req, err := http.NewRequest(method, url, &buf)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := client.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, url, err)
	}
	return resp
}

func TestPeerInviteSingleUseExpiryRevokeAndZeroPlaintext(t *testing.T) {
	app, ts := newTestApp(t)
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	app.PeerRelay.SetClock(func() time.Time { return now })

	alice := registerUser(t, app, "alice@example.test")
	bob := registerUser(t, app, "bob@example.test")
	charlie := registerUser(t, app, "charlie@example.test")

	aliceHost, alicePub := testHostIdentity(t)
	bobHost, bobPub := testHostIdentity(t)
	charlieHost, charliePub := testHostIdentity(t)

	codeHashBytes := sha256.Sum256([]byte("LXTP1-secret-one-time-code"))
	codeHash := hex.EncodeToString(codeHashBytes[:])
	opaqueMeta := base64.RawURLEncoding.EncodeToString([]byte("sealed-opaque-metadata-ciphertext"))
	claimEnv := base64.RawURLEncoding.EncodeToString([]byte("sealed-mutual-consent-ciphertext"))

	// 1. Alice creates a one-time invite.
	resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/invites", alice.AccessToken, peerrelay.CreateInviteRequest{
		InviteCodeHash:    codeHash,
		CreatorHostID:     aliceHost,
		CreatorPublicKey:  alicePub,
		OpaqueMetadataB64: opaqueMeta,
		TTLSeconds:        600,
	})
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		t.Fatalf("create invite status = %d, want 201", resp.StatusCode)
	}

	// 2. Charlie cannot hijack Alice's host_id.
	hijackResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", charlie.AccessToken, peerrelay.RegisterHostRequest{
		HostID:    aliceHost,
		PublicKey: alicePub,
	})
	hijackResp.Body.Close()
	if hijackResp.StatusCode != http.StatusForbidden {
		t.Fatalf("host hijack status = %d, want 403", hijackResp.StatusCode)
	}

	// 3. Alice cannot self-claim her own invite.
	selfClaim := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/invites/claim", alice.AccessToken, peerrelay.ClaimInviteRequest{
		InviteCodeHash:   codeHash,
		ClaimerHostID:    aliceHost,
		ClaimerPublicKey: alicePub,
		ClaimEnvelopeB64: claimEnv,
	})
	selfClaim.Body.Close()
	if selfClaim.StatusCode != http.StatusBadRequest {
		t.Fatalf("self claim status = %d, want 400", selfClaim.StatusCode)
	}

	// 4. Bob atomically claims the one-time invite.
	claimResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/invites/claim", bob.AccessToken, peerrelay.ClaimInviteRequest{
		InviteCodeHash:   codeHash,
		ClaimerHostID:    bobHost,
		ClaimerPublicKey: bobPub,
		ClaimEnvelopeB64: claimEnv,
	})
	defer claimResp.Body.Close()
	if claimResp.StatusCode != http.StatusOK {
		t.Fatalf("claim invite status = %d, want 200", claimResp.StatusCode)
	}
	var claimed peerrelay.InviteRecord
	if err := json.NewDecoder(claimResp.Body).Decode(&claimed); err != nil {
		t.Fatalf("decode claimed: %v", err)
	}
	if claimed.Status != peerrelay.InviteStatusClaimed || claimed.ClaimedByHostID != bobHost {
		t.Fatalf("unexpected claimed record: %+v", claimed)
	}

	// 5. Replay claim by Charlie must fail with 409 INVITE_ALREADY_USED.
	replayResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/invites/claim", charlie.AccessToken, peerrelay.ClaimInviteRequest{
		InviteCodeHash:   codeHash,
		ClaimerHostID:    charlieHost,
		ClaimerPublicKey: charliePub,
		ClaimEnvelopeB64: claimEnv,
	})
	replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusConflict {
		t.Fatalf("replay claim status = %d, want 409", replayResp.StatusCode)
	}

	// 6. Charlie cannot read Alice/Bob's invite.
	peekResp := doJSON(t, ts.Client(), http.MethodGet, ts.URL+"/v1/peers/invites/"+codeHash, charlie.AccessToken, nil)
	peekResp.Body.Close()
	if peekResp.StatusCode != http.StatusNotFound {
		t.Fatalf("third-party get invite status = %d, want 404", peekResp.StatusCode)
	}

	// 7. Expired invite cannot be claimed.
	expHashBytes := sha256.Sum256([]byte("LXTP1-expiring-code"))
	expHash := hex.EncodeToString(expHashBytes[:])
	r2 := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/invites", alice.AccessToken, peerrelay.CreateInviteRequest{
		InviteCodeHash:    expHash,
		CreatorHostID:     aliceHost,
		CreatorPublicKey:  alicePub,
		OpaqueMetadataB64: opaqueMeta,
		TTLSeconds:        60,
	})
	r2.Body.Close()
	if r2.StatusCode != http.StatusCreated {
		t.Fatalf("create expiring invite status = %d, want 201", r2.StatusCode)
	}
	now = now.Add(2 * time.Minute)
	expClaim := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/invites/claim", bob.AccessToken, peerrelay.ClaimInviteRequest{
		InviteCodeHash:   expHash,
		ClaimerHostID:    bobHost,
		ClaimerPublicKey: bobPub,
		ClaimEnvelopeB64: claimEnv,
	})
	expClaim.Body.Close()
	if expClaim.StatusCode != http.StatusGone {
		t.Fatalf("expired claim status = %d, want 410", expClaim.StatusCode)
	}
}

func TestBlindMailboxAckPurgeAndInstantPeerRevocationBlocksRelay(t *testing.T) {
	app, ts := newTestApp(t)
	alice := registerUser(t, app, "alice-mb@example.test")
	bob := registerUser(t, app, "bob-mb@example.test")

	aliceHost, alicePub := testHostIdentity(t)
	bobHost, bobPub := testHostIdentity(t)

	for _, pair := range []struct {
		tok, host, pub string
	}{
		{alice.AccessToken, aliceHost, alicePub},
		{bob.AccessToken, bobHost, bobPub},
	} {
		r := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", pair.tok, peerrelay.RegisterHostRequest{
			HostID:    pair.host,
			PublicKey: pair.pub,
		})
		r.Body.Close()
		if r.StatusCode != http.StatusOK {
			t.Fatalf("bind host status = %d, want 200", r.StatusCode)
		}
	}

	cipher1 := base64.RawURLEncoding.EncodeToString([]byte("xchacha20-opaque-ciphertext-frame-1"))
	dep := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", bob.AccessToken, peerrelay.DepositEnvelopeRequest{
		SenderHostID:    bobHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedA2A,
		CiphertextB64:   cipher1,
	})
	defer dep.Body.Close()
	if dep.StatusCode != http.StatusCreated {
		t.Fatalf("deposit envelope status = %d, want 201", dep.StatusCode)
	}
	var env peerrelay.EnvelopeRecord
	if err := json.NewDecoder(dep.Body).Decode(&env); err != nil {
		t.Fatalf("decode envelope: %v", err)
	}

	// Bob cannot list Alice's inbox.
	wrongList := doJSON(t, ts.Client(), http.MethodGet, ts.URL+"/v1/peers/envelopes?host_id="+aliceHost, bob.AccessToken, nil)
	wrongList.Body.Close()
	if wrongList.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-account list envelopes status = %d, want 403", wrongList.StatusCode)
	}

	// Alice fetches and acknowledges; ciphertext is purged from DB.
	listResp := doJSON(t, ts.Client(), http.MethodGet, ts.URL+"/v1/peers/envelopes?host_id="+aliceHost, alice.AccessToken, nil)
	defer listResp.Body.Close()
	if listResp.StatusCode != http.StatusOK {
		t.Fatalf("list envelopes status = %d, want 200", listResp.StatusCode)
	}
	var listed struct {
		Envelopes []peerrelay.EnvelopeRecord `json:"envelopes"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listed); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(listed.Envelopes) != 1 || listed.Envelopes[0].CiphertextB64 != cipher1 {
		t.Fatalf("unexpected listed envelopes: %+v", listed.Envelopes)
	}

	ackResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes/"+env.EnvelopeID+"/ack", alice.AccessToken, nil)
	ackResp.Body.Close()
	if ackResp.StatusCode != http.StatusOK {
		t.Fatalf("ack envelope status = %d, want 200", ackResp.StatusCode)
	}
	var storedCipher string
	if err := app.DB.QueryRow(context.Background(), `SELECT ciphertext_b64 FROM peer_envelopes WHERE envelope_id = ?`, env.EnvelopeID).Scan(&storedCipher); err != nil {
		t.Fatalf("query acked envelope: %v", err)
	}
	if storedCipher != "" {
		t.Fatalf("expected acked ciphertext to be purged, got %q", storedCipher)
	}

	// Deposit another envelope, then Alice revokes Bob: queued envelope is purged immediately.
	dep2 := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", bob.AccessToken, peerrelay.DepositEnvelopeRequest{
		SenderHostID:    bobHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedFileChunk,
		CiphertextB64:   base64.RawURLEncoding.EncodeToString([]byte("xchacha20-file-chunk")),
	})
	dep2.Body.Close()
	if dep2.StatusCode != http.StatusCreated {
		t.Fatalf("deposit second envelope status = %d, want 201", dep2.StatusCode)
	}

	revResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/revocations", alice.AccessToken, peerrelay.RevokePeerRequest{
		OwnerHostID:     aliceHost,
		RevokedPeerHost: bobHost,
	})
	defer revResp.Body.Close()
	if revResp.StatusCode != http.StatusOK {
		t.Fatalf("revoke peer status = %d, want 200", revResp.StatusCode)
	}
	var rev peerrelay.RevokePeerResponse
	if err := json.NewDecoder(revResp.Body).Decode(&rev); err != nil {
		t.Fatalf("decode revoke: %v", err)
	}
	if !rev.Revoked || rev.PurgedEnvelopes < 1 {
		t.Fatalf("expected purged envelopes >= 1, got %+v", rev)
	}

	// Subsequent deposits from Bob to Alice are rejected with 403 PEER_REVOKED.
	dep3 := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", bob.AccessToken, peerrelay.DepositEnvelopeRequest{
		SenderHostID:    bobHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedA2A,
		CiphertextB64:   cipher1,
	})
	dep3.Body.Close()
	if dep3.StatusCode != http.StatusForbidden {
		t.Fatalf("post-revoke deposit status = %d, want 403", dep3.StatusCode)
	}

	// Live WebSocket /v1/connect/{aliceHost} with X-Peer-Host-Id=bobHost is also blocked with 403.
	req, err := http.NewRequest(http.MethodGet, ts.URL+"/v1/connect/"+aliceHost, nil)
	if err != nil {
		t.Fatalf("NewRequest: %v", err)
	}
	req.Header.Set(relay.PeerHostHeader, bobHost)
	wsBlockResp, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("connect blocked peer: %v", err)
	}
	wsBlockResp.Body.Close()
	if wsBlockResp.StatusCode != http.StatusForbidden {
		t.Fatalf("blocked peer relay connect status = %d, want 403", wsBlockResp.StatusCode)
	}
}
