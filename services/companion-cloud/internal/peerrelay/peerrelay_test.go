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
	"os"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/lingerx-companion-cloud/internal/auth"
	"github.com/oldwinter/lingerx-companion-cloud/internal/config"
	"github.com/oldwinter/lingerx-companion-cloud/internal/peerrelay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/relay"
	"github.com/oldwinter/lingerx-companion-cloud/internal/server"
	"golang.org/x/crypto/curve25519"
)

func testHostIdentity(t *testing.T) (priv []byte, hostID, pubB64 string) {
	t.Helper()
	priv = make([]byte, 32)
	if _, err := rand.Read(priv); err != nil {
		t.Fatalf("rand.Read: %v", err)
	}
	pub, err := curve25519.X25519(priv, curve25519.Basepoint)
	if err != nil {
		t.Fatalf("X25519: %v", err)
	}
	sum := sha256.Sum256(pub)
	return priv, hex.EncodeToString(sum[:16]), base64.RawURLEncoding.EncodeToString(pub)
}

func bindHostWithPoP(t *testing.T, ts *httptest.Server, token string, priv []byte, hostID, pubB64 string) {
	t.Helper()
	chResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts/challenge", token, peerrelay.HostChallengeRequest{
		HostID:    hostID,
		PublicKey: pubB64,
	})
	defer chResp.Body.Close()
	if chResp.StatusCode != http.StatusOK {
		t.Fatalf("host challenge status = %d, want 200", chResp.StatusCode)
	}
	var ch peerrelay.HostChallengeResponse
	if err := json.NewDecoder(chResp.Body).Decode(&ch); err != nil {
		t.Fatalf("decode challenge: %v", err)
	}
	serverPub, err := base64.RawURLEncoding.DecodeString(ch.ServerPublicKey)
	if err != nil {
		t.Fatalf("decode server pub: %v", err)
	}
	proof, err := peerrelay.ComputeHostBindProof(priv, serverPub, ch.ChallengeID, ch.Nonce, hostID, pubB64)
	if err != nil {
		t.Fatalf("ComputeHostBindProof: %v", err)
	}
	bindResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", token, peerrelay.RegisterHostRequest{
		HostID:      hostID,
		PublicKey:   pubB64,
		ChallengeID: ch.ChallengeID,
		ProofB64:    proof,
	})
	defer bindResp.Body.Close()
	if bindResp.StatusCode != http.StatusOK {
		t.Fatalf("bind host with PoP status = %d, want 200", bindResp.StatusCode)
	}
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
	app.Auth.SetScryptCostForTest(128)
	t.Cleanup(func() { _ = app.Close() })
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	return app, ts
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

func registerUsers(t *testing.T, app *server.App, emails ...string) []*auth.AuthResponse {
	t.Helper()
	out := make([]*auth.AuthResponse, len(emails))
	errs := make([]error, len(emails))
	var wg sync.WaitGroup
	for i, email := range emails {
		wg.Add(1)
		go func(idx int, addr string) {
			defer wg.Done()
			resp, err := app.Auth.Register(context.Background(), auth.RegisterRequest{
				Email:      addr,
				Password:   "correcthorsebatterystaple",
				DeviceName: "Workstation",
				Platform:   "darwin",
			})
			out[idx] = resp
			errs[idx] = err
		}(i, email)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("register %s: %v", emails[i], err)
		}
	}
	return out
}

func TestPeerInviteSingleUseExpiryRevokeAndZeroPlaintext(t *testing.T) {
	t.Parallel()
	app, ts := newTestApp(t)
	now := time.Date(2026, 12, 15, 10, 0, 0, 0, time.UTC)
	app.PeerRelay.SetClock(func() time.Time { return now })

	users := registerUsers(t, app, "alice@example.test", "bob@example.test", "charlie@example.test")
	alice, bob, charlie := users[0], users[1], users[2]

	alicePriv, aliceHost, alicePub := testHostIdentity(t)
	bobPriv, bobHost, bobPub := testHostIdentity(t)
	charliePriv, charlieHost, charliePub := testHostIdentity(t)

	// 0. Mallory (Charlie) cannot pre-bind Alice's host_id without Alice's X25519 private key!
	zeroPopResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", charlie.AccessToken, peerrelay.RegisterHostRequest{
		HostID:    aliceHost,
		PublicKey: alicePub,
	})
	zeroPopResp.Body.Close()
	if zeroPopResp.StatusCode != http.StatusForbidden {
		t.Fatalf("zero-PoP bind status = %d, want 403", zeroPopResp.StatusCode)
	}
	chMalloryResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts/challenge", charlie.AccessToken, peerrelay.HostChallengeRequest{
		HostID:    aliceHost,
		PublicKey: alicePub,
	})
	var chMallory peerrelay.HostChallengeResponse
	_ = json.NewDecoder(chMalloryResp.Body).Decode(&chMallory)
	chMalloryResp.Body.Close()
	srvPubMallory, _ := base64.RawURLEncoding.DecodeString(chMallory.ServerPublicKey)
	forgedProof, _ := peerrelay.ComputeHostBindProof(charliePriv, srvPubMallory, chMallory.ChallengeID, chMallory.Nonce, aliceHost, alicePub)
	forgedBindResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", charlie.AccessToken, peerrelay.RegisterHostRequest{
		HostID:      aliceHost,
		PublicKey:   alicePub,
		ChallengeID: chMallory.ChallengeID,
		ProofB64:    forgedProof,
	})
	forgedBindResp.Body.Close()
	if forgedBindResp.StatusCode != http.StatusForbidden {
		t.Fatalf("wrong-key PoP bind status = %d, want 403", forgedBindResp.StatusCode)
	}

	// Legitimate Alice, Bob, and Charlie bind their own host IDs with X25519 Proof-of-Possession.
	bindHostWithPoP(t, ts, alice.AccessToken, alicePriv, aliceHost, alicePub)
	bindHostWithPoP(t, ts, bob.AccessToken, bobPriv, bobHost, bobPub)
	bindHostWithPoP(t, ts, charlie.AccessToken, charliePriv, charlieHost, charliePub)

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
	t.Parallel()
	app, ts := newTestApp(t)
	users := registerUsers(t, app, "alice-mb@example.test", "bob-mb@example.test", "charlie-mb@example.test")
	alice, bob, charlie := users[0], users[1], users[2]

	alicePriv, aliceHost, alicePub := testHostIdentity(t)
	bobPriv, bobHost, bobPub := testHostIdentity(t)
	charliePriv, charlieHost, charliePub := testHostIdentity(t)

	bindHostWithPoP(t, ts, alice.AccessToken, alicePriv, aliceHost, alicePub)
	bindHostWithPoP(t, ts, bob.AccessToken, bobPriv, bobHost, bobPub)
	bindHostWithPoP(t, ts, charlie.AccessToken, charliePriv, charlieHost, charliePub)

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

	// Live WebSocket /v1/connect/{aliceHost} blocks revoked Bob on ALL paths:
	// 1. Honest X-Peer-Host-Id=bobHost -> 403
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

	// 2. Omitting X-Peer-Host-Id (unauthenticated OR with Bob's token) -> 403
	for _, tok := range []string{"", bob.AccessToken} {
		omitReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/connect/"+aliceHost, nil)
		if tok != "" {
			omitReq.Header.Set("Authorization", "Bearer "+tok)
		}
		omitResp, err := ts.Client().Do(omitReq)
		if err != nil {
			t.Fatalf("omit header connect: %v", err)
		}
		omitResp.Body.Close()
		if omitResp.StatusCode != http.StatusForbidden {
			t.Fatalf("omit X-Peer-Host-Id (auth=%v) status = %d, want 403", tok != "", omitResp.StatusCode)
		}
	}

	// 3. Spoofing X-Peer-Host-Id (random hex or Charlie's host under Bob's token) -> 403
	for _, spoofHost := range []string{"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", charlieHost} {
		spoofReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/v1/connect/"+aliceHost, nil)
		spoofReq.Header.Set("Authorization", "Bearer "+bob.AccessToken)
		spoofReq.Header.Set(relay.PeerHostHeader, spoofHost)
		spoofResp, err := ts.Client().Do(spoofReq)
		if err != nil {
			t.Fatalf("spoof header connect: %v", err)
		}
		spoofResp.Body.Close()
		if spoofResp.StatusCode != http.StatusForbidden {
			t.Fatalf("spoofed X-Peer-Host-Id=%s status = %d, want 403", spoofHost, spoofResp.StatusCode)
		}
	}
}

func TestBlindMailboxQuotaAntiStarvationAndErrorMapping(t *testing.T) {
	t.Parallel()
	app, ts := newTestApp(t)
	users := registerUsers(t, app, "alice-hol@example.test", "bob-hol@example.test", "mallory-hol@example.test")
	alice, bob, mallory := users[0], users[1], users[2]

	alicePriv, aliceHost, alicePub := testHostIdentity(t)
	bobPriv, bobHost, bobPub := testHostIdentity(t)
	malloryPriv, malloryHost, malloryPub := testHostIdentity(t)

	bindHostWithPoP(t, ts, alice.AccessToken, alicePriv, aliceHost, alicePub)
	bindHostWithPoP(t, ts, bob.AccessToken, bobPriv, bobHost, bobPub)
	bindHostWithPoP(t, ts, mallory.AccessToken, malloryPriv, malloryHost, malloryPub)

	spamCipher := base64.RawURLEncoding.EncodeToString([]byte("spam-junk-packet"))
	for i := 0; i < peerrelay.MaxPendingEnvelopesPerPair; i++ {
		r := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", mallory.AccessToken, peerrelay.DepositEnvelopeRequest{
			SenderHostID:    malloryHost,
			RecipientHostID: aliceHost,
			CipherKind:      peerrelay.CipherKindSealedA2A,
			CiphertextB64:   spamCipher,
		})
		r.Body.Close()
		if r.StatusCode != http.StatusCreated {
			t.Fatalf("mallory deposit #%d status = %d, want 201", i+1, r.StatusCode)
		}
	}
	// Exceeding per-(sender, recipient) pending quota fails closed with 429 MAILBOX_QUOTA_EXCEEDED.
	overQuota := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", mallory.AccessToken, peerrelay.DepositEnvelopeRequest{
		SenderHostID:    malloryHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedA2A,
		CiphertextB64:   spamCipher,
	})
	overQuota.Body.Close()
	if overQuota.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("over-quota deposit status = %d, want 429", overQuota.StatusCode)
	}

	// Legit Bob deposits an envelope; fair round-robin ordering surfaces it even on limit=2!
	legitCipher := base64.RawURLEncoding.EncodeToString([]byte("legit-bob-envelope"))
	bobDep := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", bob.AccessToken, peerrelay.DepositEnvelopeRequest{
		EnvelopeID:      "penv_legit_bob_1",
		SenderHostID:    bobHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedA2A,
		CiphertextB64:   legitCipher,
	})
	bobDep.Body.Close()
	if bobDep.StatusCode != http.StatusCreated {
		t.Fatalf("bob legit deposit status = %d, want 201", bobDep.StatusCode)
	}

	listResp := doJSON(t, ts.Client(), http.MethodGet, ts.URL+"/v1/peers/envelopes?host_id="+aliceHost+"&limit=2", alice.AccessToken, nil)
	defer listResp.Body.Close()
	var listed struct {
		Envelopes []peerrelay.EnvelopeRecord `json:"envelopes"`
	}
	if err := json.NewDecoder(listResp.Body).Decode(&listed); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	foundBob := false
	for _, env := range listed.Envelopes {
		if env.EnvelopeID == "penv_legit_bob_1" {
			foundBob = true
		}
	}
	if !foundBob {
		t.Fatalf("expected Bob's legit envelope in top 2 fair-ordered envelopes, got %+v", listed.Envelopes)
	}

	// Duplicate envelope_id maps cleanly to 409 ENVELOPE_EXISTS (never 500).
	dupDep := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", bob.AccessToken, peerrelay.DepositEnvelopeRequest{
		EnvelopeID:      "penv_legit_bob_1",
		SenderHostID:    bobHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedA2A,
		CiphertextB64:   legitCipher,
	})
	dupDep.Body.Close()
	if dupDep.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate envelope_id status = %d, want 409", dupDep.StatusCode)
	}

	// NUL byte in envelope_id maps cleanly to 400 INVALID_REQUEST on both Deposit and Ack (never 500).
	nulDep := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/envelopes", bob.AccessToken, peerrelay.DepositEnvelopeRequest{
		EnvelopeID:      "penv_bad\x00id",
		SenderHostID:    bobHost,
		RecipientHostID: aliceHost,
		CipherKind:      peerrelay.CipherKindSealedA2A,
		CiphertextB64:   legitCipher,
	})
	nulDep.Body.Close()
	if nulDep.StatusCode != http.StatusBadRequest {
		t.Fatalf("NUL deposit envelope_id status = %d, want 400", nulDep.StatusCode)
	}
	if err := app.PeerRelay.AckEnvelope(context.Background(), alice.User.ID, "penv_bad\x00id"); err != peerrelay.ErrInvalidInput {
		t.Fatalf("NUL ack envelope_id err = %v, want ErrInvalidInput", err)
	}
}

func newTestAppWithDB(t *testing.T, databaseURL string) (*server.App, *httptest.Server) {
	t.Helper()
	cfg := config.DefaultConfig()
	cfg.Mode = config.ModeSelfHosted
	cfg.DatabaseURL = databaseURL
	cfg.DataDir = t.TempDir()

	app, err := server.New(context.Background(), cfg)
	if err != nil {
		t.Fatalf("server.New: %v", err)
	}
	app.Auth.SetScryptCostForTest(128)
	t.Cleanup(func() { _ = app.Close() })
	ts := httptest.NewServer(app.Handler())
	t.Cleanup(ts.Close)
	return app, ts
}

func prepareBindPayload(t *testing.T, ts *httptest.Server, token string, priv []byte, hostID, pubB64 string) peerrelay.RegisterHostRequest {
	t.Helper()
	chResp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts/challenge", token, peerrelay.HostChallengeRequest{
		HostID:    hostID,
		PublicKey: pubB64,
	})
	defer chResp.Body.Close()
	if chResp.StatusCode != http.StatusOK {
		t.Fatalf("host challenge status = %d, want 200", chResp.StatusCode)
	}
	var ch peerrelay.HostChallengeResponse
	if err := json.NewDecoder(chResp.Body).Decode(&ch); err != nil {
		t.Fatalf("decode challenge: %v", err)
	}
	serverPub, err := base64.RawURLEncoding.DecodeString(ch.ServerPublicKey)
	if err != nil {
		t.Fatalf("decode server pub: %v", err)
	}
	proof, err := peerrelay.ComputeHostBindProof(priv, serverPub, ch.ChallengeID, ch.Nonce, hostID, pubB64)
	if err != nil {
		t.Fatalf("ComputeHostBindProof: %v", err)
	}
	return peerrelay.RegisterHostRequest{
		HostID:      hostID,
		PublicKey:   pubB64,
		ChallengeID: ch.ChallengeID,
		ProofB64:    proof,
	}
}

func TestBindHostConcurrentFirstBindIdempotentAndConflict(t *testing.T) {
	t.Parallel()
	dbURL := os.Getenv("COMPANION_CLOUD_TEST_PG_URL")
	if dbURL == "" {
		dbURL = "sqlite://" + t.TempDir() + "/companion-concurrent.db"
	}
	app, ts := newTestAppWithDB(t, dbURL)
	runSuffix := time.Now().UTC().Format("20060102150405.000000000")
	users := registerUsers(t, app, "alice-race-"+runSuffix+"@example.test", "bob-race-"+runSuffix+"@example.test")
	alice, bob := users[0], users[1]

	const (
		rounds      = 4
		concurrency = 8
	)

	// 1. Same owner racing first-time binds for the same host_id must all return 200 (never 500).
	for round := 0; round < rounds; round++ {
		priv, hostID, pubB64 := testHostIdentity(t)
		reqs := make([]peerrelay.RegisterHostRequest, concurrency)
		for i := 0; i < concurrency; i++ {
			reqs[i] = prepareBindPayload(t, ts, alice.AccessToken, priv, hostID, pubB64)
		}

		start := make(chan struct{})
		statuses := make([]int, concurrency)
		var wg sync.WaitGroup
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", alice.AccessToken, reqs[idx])
				statuses[idx] = resp.StatusCode
				resp.Body.Close()
			}(i)
		}
		close(start)
		wg.Wait()

		for i, code := range statuses {
			if code != http.StatusOK {
				t.Fatalf("same-owner round %d goroutine %d status = %d, want 200 (statuses=%v)", round, i, code, statuses)
			}
		}
	}

	// 2. Two distinct owners racing first-time bind for the same host_id must return
	// strictly 200 for the winning owner and 403 HOST_OWNED_BY_OTHER for the losing owner (never 500).
	for round := 0; round < 3; round++ {
		priv, hostID, pubB64 := testHostIdentity(t)
		reqs := make([]peerrelay.RegisterHostRequest, concurrency)
		tokens := make([]string, concurrency)
		for i := 0; i < concurrency; i++ {
			if i%2 == 0 {
				tokens[i] = alice.AccessToken
			} else {
				tokens[i] = bob.AccessToken
			}
			reqs[i] = prepareBindPayload(t, ts, tokens[i], priv, hostID, pubB64)
		}

		start := make(chan struct{})
		statuses := make([]int, concurrency)
		var wg sync.WaitGroup
		for i := 0; i < concurrency; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				<-start
				resp := doJSON(t, ts.Client(), http.MethodPost, ts.URL+"/v1/peers/hosts", tokens[idx], reqs[idx])
				statuses[idx] = resp.StatusCode
				resp.Body.Close()
			}(i)
		}
		close(start)
		wg.Wait()

		okCount, forbiddenCount := 0, 0
		for i, code := range statuses {
			switch code {
			case http.StatusOK:
				okCount++
			case http.StatusForbidden:
				forbiddenCount++
			default:
				t.Fatalf("cross-owner round %d goroutine %d status = %d, want 200 or 403 (statuses=%v)", round, i, code, statuses)
			}
		}
		if okCount != concurrency/2 || forbiddenCount != concurrency/2 {
			t.Fatalf("cross-owner round %d ok=%d forbidden=%d, want %d/%d", round, okCount, forbiddenCount, concurrency/2, concurrency/2)
		}
	}
}
