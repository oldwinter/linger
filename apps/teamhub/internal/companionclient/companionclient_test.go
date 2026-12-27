package companionclient

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type memorySyncAdapter struct {
	mu    sync.Mutex
	name  string
	files map[string]SyncFile
}

func newMemorySyncAdapter(name string, initial ...SyncFile) *memorySyncAdapter {
	a := &memorySyncAdapter{name: name, files: map[string]SyncFile{}}
	for _, f := range initial {
		a.files[f.Path] = f
	}
	return a
}

func (a *memorySyncAdapter) Name() string { return a.name }

func (a *memorySyncAdapter) Collect(_ context.Context, _, _ string) ([]SyncFile, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make([]SyncFile, 0, len(a.files))
	for _, f := range a.files {
		out = append(out, SyncFile{Path: f.Path, Content: append([]byte(nil), f.Content...), UpdatedAt: f.UpdatedAt, Deleted: f.Deleted})
	}
	return out, nil
}

func (a *memorySyncAdapter) Apply(_ context.Context, _, _ string, files []SyncFile) error {
	a.mu.Lock()
	defer a.mu.Unlock()
	for _, f := range files {
		if f.Deleted {
			delete(a.files, f.Path)
			continue
		}
		a.files[f.Path] = SyncFile{Path: f.Path, Content: append([]byte(nil), f.Content...), UpdatedAt: f.UpdatedAt}
	}
	return nil
}

func (a *memorySyncAdapter) set(path string, content []byte) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.files[path] = SyncFile{Path: path, Content: append([]byte(nil), content...), UpdatedAt: time.Now().UTC()}
}

func (a *memorySyncAdapter) snapshot() map[string]string {
	a.mu.Lock()
	defer a.mu.Unlock()
	out := make(map[string]string, len(a.files))
	for k, v := range a.files {
		out[k] = string(v.Content)
	}
	return out
}

// mockCompanionCloud implements the exact canonical Wave 1-A Companion Cloud
// HTTP wire protocol for end-to-end client verification.
type mockCompanionCloud struct {
	mu              sync.Mutex
	server          *httptest.Server
	requests        atomic.Int64
	headers         map[string]CloudVaultHeader
	blobs           map[string][]byte
	commits         map[string][]CloudCommitRecord
	gardens         map[string]CloudGardenRecord
	entitlementPriv ed25519.PrivateKey
	entitlementPub  ed25519.PublicKey
	entitlementKid  string
	relayInfo       CloudRelayInfo
}

func newMockCompanionCloud(t *testing.T) *mockCompanionCloud {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	m := &mockCompanionCloud{
		headers:         map[string]CloudVaultHeader{},
		blobs:           map[string][]byte{},
		commits:         map[string][]CloudCommitRecord{},
		gardens:         map[string]CloudGardenRecord{},
		entitlementPriv: priv,
		entitlementPub:  pub,
		entitlementKid:  "mock-cloud-k1",
		relayInfo: CloudRelayInfo{
			RelayURL:        "wss://relay.companion.example",
			StaticPublicKey: "mock_ed25519_static_pub_key_32bytes",
			SPKIPins:        []string{"pin_primary_sha256", "pin_backup_sha256"},
		},
	}
	m.server = httptest.NewServer(http.HandlerFunc(m.handle))
	t.Cleanup(m.server.Close)
	return m
}

func (m *mockCompanionCloud) handle(w http.ResponseWriter, r *http.Request) {
	m.requests.Add(1)
	path := r.URL.Path
	switch {
	case r.Method == http.MethodPost && (path == "/v1/auth/login" || path == "/v1/auth/register"):
		_ = json.NewEncoder(w).Encode(CloudAuthResponse{Token: "cloud_bearer_session_123", UserID: "usr_1"})
		return
	case r.Method == http.MethodGet && path == "/v1/entitlements/current":
		m.writeSignedEntitlement(w, companioncrypto.PlanCompanionPro)
		return
	case r.Method == http.MethodPost && path == "/v1/billing/redeem":
		m.writeSignedEntitlement(w, companioncrypto.PlanCompanionPro)
		return
	case r.Method == http.MethodGet && path == "/v1/relay/info":
		_ = json.NewEncoder(w).Encode(m.relayInfo)
		return
	case r.Method == http.MethodGet && path == "/v1/gardens":
		m.mu.Lock()
		list := make([]CloudGardenRecord, 0, len(m.gardens))
		for _, g := range m.gardens {
			list = append(list, g)
		}
		m.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"gardens": list})
		return
	}

	if r.Method == http.MethodGet && path == "/v1/sync/vaults" {
		m.mu.Lock()
		vaults := make([]CloudVaultSummary, 0, len(m.headers))
		for vid, h := range m.headers {
			commits := m.commits[vid]
			var latestSeq int64
			headID := ""
			if len(commits) > 0 {
				latestSeq = commits[len(commits)-1].ServerSeq
				headID = commits[len(commits)-1].CommitID
			}
			vaults = append(vaults, CloudVaultSummary{
				VaultID:       vid,
				HeaderVersion: h.HeaderVersion,
				HeadServerSeq: latestSeq,
				HeadCommitID:  headID,
			})
		}
		m.mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"vaults": vaults})
		return
	}
	if strings.HasPrefix(path, "/v1/sync/vaults/") {
		m.handleSync(w, r)
		return
	}
	if strings.HasPrefix(path, "/v1/gardens/") {
		m.handleGardens(w, r)
		return
	}
	http.NotFound(w, r)
}

func (m *mockCompanionCloud) writeSignedEntitlement(w http.ResponseWriter, plan string) {
	now := time.Now().UTC()
	tok, _ := companioncrypto.SignEntitlement(companioncrypto.EntitlementClaims{
		Version: 1,
		KeyID:   m.entitlementKid,
		Issuer:  "mock-cloud",
		Subject: "usr_1",
		Plan:    plan,
		Features: []string{
			companioncrypto.FeatureE2EESync,
			companioncrypto.FeatureZeroConfigRelay,
			companioncrypto.FeaturePublicGardenHost,
			companioncrypto.FeatureCustomDomain,
		},
		Quotas: companioncrypto.EntitlementQuotas{
			SyncStorageBytes:      10 << 30,
			MaxDevices:            10,
			MaxGardens:            5,
			SnapshotRetentionDays: 90,
		},
		IssuedAt:   now.Add(-time.Minute).Unix(),
		ExpiresAt:  now.Add(24 * time.Hour).Unix(),
		GraceUntil: now.Add(72 * time.Hour).Unix(),
		TokenID:    "jti_mock_1",
	}, m.entitlementPriv)
	_ = json.NewEncoder(w).Encode(CloudEntitlementResponse{Token: tok, Plan: plan, Status: "active"})
}

func (m *mockCompanionCloud) handleSync(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/v1/sync/vaults/")
	parts := strings.Split(rest, "/")
	if len(parts) < 2 {
		http.NotFound(w, r)
		return
	}
	vaultID := parts[0]
	sub := strings.Join(parts[1:], "/")

	m.mu.Lock()
	defer m.mu.Unlock()

	switch {
	case sub == "header" && r.Method == http.MethodGet:
		h, ok := m.headers[vaultID]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_ = json.NewEncoder(w).Encode(h)
	case sub == "header" && r.Method == http.MethodPut:
		var h CloudVaultHeader
		_ = json.NewDecoder(r.Body).Decode(&h)
		h.VaultID = vaultID
		m.headers[vaultID] = h
		w.WriteHeader(http.StatusOK)
	case sub == "blobs/missing" && r.Method == http.MethodPost:
		var req struct {
			BlobIDs []string `json:"blob_ids"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		missing := []string{}
		for _, id := range req.BlobIDs {
			if _, exists := m.blobs[vaultID+":"+id]; !exists {
				missing = append(missing, id)
			}
		}
		_ = json.NewEncoder(w).Encode(map[string][]string{"missing": missing})
	case strings.HasPrefix(sub, "blobs/") && r.Method == http.MethodPut:
		blobID := strings.TrimPrefix(sub, "blobs/")
		data, _ := io.ReadAll(r.Body)
		m.blobs[vaultID+":"+blobID] = data
		w.WriteHeader(http.StatusCreated)
	case strings.HasPrefix(sub, "blobs/") && r.Method == http.MethodGet:
		blobID := strings.TrimPrefix(sub, "blobs/")
		data, ok := m.blobs[vaultID+":"+blobID]
		if !ok {
			http.NotFound(w, r)
			return
		}
		_, _ = w.Write(data)
	case sub == "commits" && r.Method == http.MethodPost:
		var req CloudCommitRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		list := m.commits[vaultID]
		headID := ""
		var headSeq int64
		if len(list) > 0 {
			headID = list[len(list)-1].CommitID
			headSeq = list[len(list)-1].ServerSeq
		}
		if req.ExpectedParentCommitID != headID {
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(CloudCommitConflictResponse{
				Code:          "COMMIT_CONFLICT",
				HeadCommitID:  headID,
				HeadServerSeq: headSeq,
				Commits:       list,
			})
			return
		}
		seq := headSeq + 1
		rec := CloudCommitRecord{
			CommitID:         req.CommitID,
			ParentCommitID:   req.ExpectedParentCommitID,
			ServerSeq:        seq,
			DeviceID:         req.DeviceID,
			CiphertextCommit: req.CiphertextCommit,
			SnapshotMeta:     req.SnapshotMeta,
			CreatedAt:        req.SnapshotMeta.CreatedAt,
		}
		m.commits[vaultID] = append(list, rec)
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(CloudCommitResponse{ServerSeq: seq, CommitID: req.CommitID})
	case (sub == "commits" || sub == "snapshots") && r.Method == http.MethodGet:
		list := m.commits[vaultID]
		if sub == "snapshots" {
			_ = json.NewEncoder(w).Encode(map[string]any{"snapshots": list})
		} else {
			_ = json.NewEncoder(w).Encode(map[string]any{"commits": list})
		}
	default:
		http.NotFound(w, r)
	}
}

func (m *mockCompanionCloud) handleGardens(w http.ResponseWriter, r *http.Request) {
	rest := strings.TrimPrefix(r.URL.Path, "/v1/gardens/")
	parts := strings.Split(rest, "/")
	if len(parts) < 1 {
		http.NotFound(w, r)
		return
	}
	slug := parts[0]
	sub := strings.Join(parts[1:], "/")

	m.mu.Lock()
	defer m.mu.Unlock()

	switch {
	case sub == "publish" && r.Method == http.MethodPut:
		var req CloudGardenPublishRequest
		_ = json.NewDecoder(r.Body).Decode(&req)
		rec := CloudGardenRecord{
			Slug:         slug,
			Title:        req.Title,
			PublicURL:    m.server.URL + "/g/" + slug + "/",
			PageCount:    req.PageCount,
			BundleSHA256: req.BundleSHA256,
			PublishedAt:  time.Now().UTC().Format(time.RFC3339),
		}
		m.gardens[slug] = rec
		_ = json.NewEncoder(w).Encode(rec)
	case sub == "" && r.Method == http.MethodDelete:
		delete(m.gardens, slug)
		w.WriteHeader(http.StatusNoContent)
	case sub == "custom-domain" && r.Method == http.MethodPost:
		var req struct {
			Domain string `json:"domain"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		_ = json.NewEncoder(w).Encode(CloudCustomDomainResponse{
			Domain:            req.Domain,
			Status:            "pending",
			VerificationToken: "lingerx-verify=abc123",
			CNAMETarget:       "gardens.companion.example",
		})
	case sub == "custom-domain/verify" && r.Method == http.MethodPost:
		var req struct {
			Domain string `json:"domain"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		_ = json.NewEncoder(w).Encode(CloudCustomDomainResponse{
			Domain:            req.Domain,
			Status:            "verified",
			VerificationToken: "lingerx-verify=abc123",
			CNAMETarget:       "gardens.companion.example",
		})
	default:
		http.NotFound(w, r)
	}
}

func testBox(t *testing.T) *secretbox.Box {
	t.Helper()
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x5a}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	return box
}

func strPtr(s string) *string { return &s }
func boolPtr(b bool) *bool    { return &b }

func fastTestDeriveWrappingKey(mnemonic string, salt []byte) ([]byte, error) {
	return companioncrypto.DeriveWrappingKeyWithParams(mnemonic, salt, 1, 1024, 1)
}

func TestE2EESyncChunkDedupRecoveryUnlockAndZeroKnowledge(t *testing.T) {
	t.Parallel()
	cloud := newMockCompanionCloud(t)
	ledger := &networkactivity.Ledger{}
	box := testBox(t)
	repo := NewMemoryRepository()

	largeBody := bytes.Repeat([]byte("A"), SyncChunkSize) // exact 256 KiB chunk 1
	largeBody = append(largeBody, bytes.Repeat([]byte("B"), 1024)...)
	adapter := newMemorySyncAdapter("wiki",
		SyncFile{Path: "wiki/topics/large.md", Content: largeBody, UpdatedAt: time.Now().UTC()},
		SyncFile{Path: ".env", Content: []byte("OPENAI_API_KEY=sk-proj-shouldneverleave1234567890"), UpdatedAt: time.Now().UTC()},
	)

	svc := NewService(repo, box, Options{
		ActivityLedger:               ledger,
		Adapters:                     []SyncSourceAdapter{adapter},
		ExtraEntitlementPubKey:       map[string][]byte{cloud.entitlementKid: cloud.entitlementPub},
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	ctx := ledger.WithScope(context.Background(), networkactivity.Scope{Owner: "acct_1"}, nil)

	if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_1", UpdateConfigInput{
		EndpointURL: strPtr(cloud.server.URL),
		Mode:        strPtr(ModeSelfHosted),
		SyncEnabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("UpdateConfig: %v", err)
	}
	if _, err := svc.Authenticate(ctx, "ten_1", "acct_1", AuthInput{Action: "login", Email: "alice@example.com", Password: "password1234"}); err != nil {
		t.Fatalf("Authenticate: %v", err)
	}

	// Verify auth token is sealed with versioned AAD in repo and rejects wrong AAD.
	storedState, ok, _ := repo.GetClientState(ctx, "ten_1", "acct_1")
	if !ok || !secretbox.IsVersioned(storedState.AuthTokenSealed) {
		t.Fatal("auth_token_sealed is not stored as versioned AAD secretbox ciphertext")
	}
	wrongAAD, _ := secretbox.BuildAAD("companion_client_state", "ten_other", "acct_1", "auth_token")
	if _, err := box.OpenWithAAD(storedState.AuthTokenSealed, wrongAAD); err == nil {
		t.Fatal("auth_token_sealed decrypted under wrong tenant AAD")
	}

	recov, err := svc.SetupRecoveryPhrase(ctx, "ten_1", "acct_1", RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatalf("SetupRecoveryPhrase generate: %v", err)
	}
	if len(strings.Split(recov.Mnemonic, " ")) != 24 {
		t.Fatalf("expected 24-word mnemonic, got %q", recov.Mnemonic)
	}

	// First sync uploads 2 chunks (256 KiB + 1 KiB); .env must be excluded automatically.
	res1, err := svc.Sync(ctx, "ten_1", "acct_1")
	if err != nil {
		t.Fatalf("first Sync: %v", err)
	}
	if res1.UploadedBlobs != 2 || res1.ReusedBlobs != 0 || res1.SyncedFiles != 1 {
		t.Fatalf("first sync result = %+v, want uploaded=2 reused=0 files=1", res1)
	}
	// Verify server never received plaintext bytes or secret .env content.
	cloud.mu.Lock()
	for id, blob := range cloud.blobs {
		if bytes.Contains(blob, []byte("AAAAAAAA")) || bytes.Contains(blob, []byte("shouldneverleave")) {
			t.Fatalf("blob %s contains plaintext!", id)
		}
	}
	cloud.mu.Unlock()

	// Modify ONLY the second chunk; chunk 1 (256 KiB of 'A') must be deduplicated via blobs/missing.
	modified := append(bytes.Repeat([]byte("A"), SyncChunkSize), bytes.Repeat([]byte("C"), 1024)...)
	adapter.set("wiki/topics/large.md", modified)
	res2, err := svc.Sync(ctx, "ten_1", "acct_1")
	if err != nil {
		t.Fatalf("second Sync: %v", err)
	}
	if res2.UploadedBlobs != 1 || res2.ReusedBlobs != 1 {
		t.Fatalf("second sync dedup = %+v, want uploaded=1 reused=1", res2)
	}

	// Second device unlocks same vault from 24-word recovery phrase.
	repo2 := NewMemoryRepository()
	svc2 := NewService(repo2, box, Options{
		ActivityLedger:               ledger,
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	_, _ = svc2.UpdateConfig(ctx, "ten_1", "acct_2", UpdateConfigInput{
		EndpointURL: strPtr(cloud.server.URL),
		Mode:        strPtr(ModeSelfHosted),
	})
	_, _ = svc2.Authenticate(ctx, "ten_1", "acct_2", AuthInput{Action: "login", Email: "alice@example.com", Password: "password1234"})
	// Point device 2 at device 1's vault_id.
	s2, _, _ := repo2.GetClientState(ctx, "ten_1", "acct_2")
	s2.VaultID = recov.VaultID
	_, _ = repo2.UpsertClientState(ctx, s2)

	// Wrong recovery phrase must be rejected.
	wrongPhrase := "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"
	if wrongPhrase != recov.Mnemonic {
		if _, err := svc2.SetupRecoveryPhrase(ctx, "ten_1", "acct_2", RecoveryPhraseInput{Action: "unlock", Mnemonic: wrongPhrase}); !errors.Is(err, ErrVerifyTagMismatch) {
			t.Fatalf("wrong mnemonic unlock err = %v, want ErrVerifyTagMismatch", err)
		}
	}
	unlocked, err := svc2.SetupRecoveryPhrase(ctx, "ten_1", "acct_2", RecoveryPhraseInput{Action: "unlock", Mnemonic: recov.Mnemonic})
	if err != nil || !unlocked.Unlocked || unlocked.VerifyTag != recov.VerifyTag {
		t.Fatalf("device 2 unlock = %+v, err = %v", unlocked, err)
	}

	// Verify networkactivity observed sync traffic for acct_1.
	events := ledger.Snapshot("acct_1")
	if len(events) == 0 {
		t.Fatal("expected networkactivity events recorded for sync traffic")
	}
}

func TestSyncCASConflictPreservesLosslessConflictCopyAndResolves(t *testing.T) {
	t.Parallel()
	cloud := newMockCompanionCloud(t)
	box := testBox(t)

	// Device A and Device B share one vault and start from common commit v1.
	repoA := NewMemoryRepository()
	adapterA := newMemorySyncAdapter("wiki", SyncFile{Path: "wiki/notes/plan.md", Content: []byte("# Plan v1\n"), UpdatedAt: time.Now().UTC()})
	svcA := NewService(repoA, box, Options{
		Adapters:                     []SyncSourceAdapter{adapterA},
		ExtraEntitlementPubKey:       map[string][]byte{cloud.entitlementKid: cloud.entitlementPub},
		Clock:                        func() time.Time { return time.Date(2026, 12, 13, 10, 20, 30, 0, time.UTC) },
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	ctx := context.Background()
	_, _ = svcA.UpdateConfig(ctx, "ten_1", "acct_a", UpdateConfigInput{EndpointURL: strPtr(cloud.server.URL), Mode: strPtr(ModeSelfHosted)})
	_, _ = svcA.Authenticate(ctx, "ten_1", "acct_a", AuthInput{Action: "login", Email: "a@example.com", Password: "password1234"})
	recov, err := svcA.SetupRecoveryPhrase(ctx, "ten_1", "acct_a", RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatal(err)
	}
	baseRes, err := svcA.Sync(ctx, "ten_1", "acct_a")
	if err != nil {
		t.Fatalf("base sync: %v", err)
	}

	// Device B unlocks same vault, starts at baseRes, edits plan.md and pushes commit v2.
	repoB := NewMemoryRepository()
	adapterB := newMemorySyncAdapter("wiki", SyncFile{Path: "wiki/notes/plan.md", Content: []byte("# Plan from Device B\n"), UpdatedAt: time.Now().UTC()})
	svcB := NewService(repoB, box, Options{
		Adapters:                     []SyncSourceAdapter{adapterB},
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	_, _ = svcB.UpdateConfig(ctx, "ten_1", "acct_b", UpdateConfigInput{EndpointURL: strPtr(cloud.server.URL), Mode: strPtr(ModeSelfHosted)})
	_, _ = svcB.Authenticate(ctx, "ten_1", "acct_b", AuthInput{Action: "login", Email: "a@example.com", Password: "password1234"})
	stB, _, _ := repoB.GetClientState(ctx, "ten_1", "acct_b")
	stB.VaultID = recov.VaultID
	stB.DeviceID = "device_beta"
	stB.LastHeadCommitID = baseRes.CommitID
	stB.LastServerSeq = baseRes.ServerSeq
	stB.VectorClock = map[string]int64{"device_alpha": 1}
	_, _ = repoB.UpsertClientState(ctx, stB)
	if _, err := svcB.SetupRecoveryPhrase(ctx, "ten_1", "acct_b", RecoveryPhraseInput{Action: "unlock", Mnemonic: recov.Mnemonic}); err != nil {
		t.Fatal(err)
	}
	if _, err := svcB.Sync(ctx, "ten_1", "acct_b"); err != nil {
		t.Fatalf("device B sync: %v", err)
	}

	// Meanwhile Device A edits the same file concurrently without pulling v2, triggering 409 COMMIT_CONFLICT.
	stA, _, _ := repoA.GetClientState(ctx, "ten_1", "acct_a")
	stA.DeviceID = "device_alpha"
	stA.VectorClock = map[string]int64{"device_alpha": 2}
	_, _ = repoA.UpsertClientState(ctx, stA)
	adapterA.set("wiki/notes/plan.md", []byte("# Plan from Device A\n"))

	conflictSync, err := svcA.Sync(ctx, "ten_1", "acct_a")
	if err != nil {
		t.Fatalf("device A concurrent sync failed: %v", err)
	}
	if conflictSync.ConflictsCreated != 1 {
		t.Fatalf("ConflictsCreated = %d, want 1", conflictSync.ConflictsCreated)
	}

	// Verify both contents survive losslessly on disk/adapter.
	snap := adapterA.snapshot()
	if snap["wiki/notes/plan.md"] != "# Plan from Device B\n" {
		t.Fatalf("source path content = %q, want remote content", snap["wiki/notes/plan.md"])
	}
	wantConflictPath := "wiki/notes/plan.conflict-device_beta-20261213t102030z.md"
	if snap[wantConflictPath] != "# Plan from Device A\n" {
		t.Fatalf("lossless conflict copy %q = %q, want local content; full map=%v", wantConflictPath, snap[wantConflictPath], snap)
	}

	// Verify conflict record list & resolve.
	conflicts, err := svcA.ListConflicts(ctx, "ten_1", "acct_a", true)
	if err != nil || len(conflicts) != 1 {
		t.Fatalf("ListConflicts = %+v, err = %v", conflicts, err)
	}
	resolved, err := svcA.ResolveConflict(ctx, "ten_1", "acct_a", conflicts[0].ID, ResolutionKeepMerged, "# Merged A + B\n")
	if err != nil || resolved.Status != ConflictStatusResolvedMerged {
		t.Fatalf("ResolveConflict = %+v, err = %v", resolved, err)
	}
	snapAfter := adapterA.snapshot()
	if snapAfter["wiki/notes/plan.md"] != "# Merged A + B\n" {
		t.Fatalf("merged content not applied: %q", snapAfter["wiki/notes/plan.md"])
	}
	if _, stillExists := snapAfter[wantConflictPath]; stillExists {
		t.Fatal("conflict sibling was not cleaned up after resolution")
	}
}

func TestTimeMachineRollbackCreatesMandatoryPreRollbackSnapshot(t *testing.T) {
	t.Parallel()
	cloud := newMockCompanionCloud(t)
	box := testBox(t)
	repo := NewMemoryRepository()
	adapter := newMemorySyncAdapter("wiki", SyncFile{Path: "wiki/topics/note.md", Content: []byte("version-1"), UpdatedAt: time.Now().UTC()})

	svc := NewService(repo, box, Options{
		Adapters:                     []SyncSourceAdapter{adapter},
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	ctx := context.Background()
	_, _ = svc.UpdateConfig(ctx, "ten_1", "acct_1", UpdateConfigInput{EndpointURL: strPtr(cloud.server.URL), Mode: strPtr(ModeSelfHosted)})
	_, _ = svc.Authenticate(ctx, "ten_1", "acct_1", AuthInput{Action: "login", Email: "a@example.com", Password: "password1234"})
	_, _ = svc.SetupRecoveryPhrase(ctx, "ten_1", "acct_1", RecoveryPhraseInput{Action: "generate"})

	v1, err := svc.Sync(ctx, "ten_1", "acct_1")
	if err != nil {
		t.Fatal(err)
	}
	adapter.set("wiki/topics/note.md", []byte("version-2"))
	if _, err := svc.Sync(ctx, "ten_1", "acct_1"); err != nil {
		t.Fatal(err)
	}

	// Roll back to v1.
	rb, err := svc.RollbackToSnapshot(ctx, "ten_1", "acct_1", v1.CommitID)
	if err != nil {
		t.Fatalf("RollbackToSnapshot: %v", err)
	}
	if rb.PreRollbackSnapshotID == "" || rb.RestoredSnapshotID != v1.CommitID {
		t.Fatalf("unexpected rollback result: %+v", rb)
	}
	if got := adapter.snapshot()["wiki/topics/note.md"]; got != "version-1" {
		t.Fatalf("after rollback content = %q, want version-1", got)
	}

	// Verify local pre_rollback snapshot was saved and can undo the rollback even offline!
	snaps, err := svc.ListSnapshots(ctx, "ten_1", "acct_1")
	if err != nil {
		t.Fatal(err)
	}
	foundPre := false
	for _, s := range snaps {
		if s.ID == rb.PreRollbackSnapshotID && s.Source == "local" && s.Kind == LocalSnapshotKindPreRollback {
			foundPre = true
		}
	}
	if !foundPre {
		t.Fatalf("pre_rollback snapshot %s missing from ListSnapshots: %+v", rb.PreRollbackSnapshotID, snaps)
	}
	// Restore from local pre_rollback snapshot to recover version-2.
	if _, err := svc.RollbackToSnapshot(ctx, "ten_1", "acct_1", rb.PreRollbackSnapshotID); err != nil {
		t.Fatalf("undo rollback via local pre_rollback snapshot: %v", err)
	}
	if got := adapter.snapshot()["wiki/topics/note.md"]; got != "version-2" {
		t.Fatalf("after restoring pre_rollback snapshot content = %q, want version-2", got)
	}
}

func TestGardenStaticBuilderSecurityCSPZeroCDNAndCloudPublish(t *testing.T) {
	t.Parallel()
	cloud := newMockCompanionCloud(t)
	ledger := &networkactivity.Ledger{}
	box := testBox(t)
	repo := NewMemoryRepository()
	svc := NewService(repo, box, Options{ActivityLedger: ledger, AllowPrivateEndpointsForTest: true})
	ctx := ledger.WithScope(context.Background(), networkactivity.Scope{Owner: "acct_g"}, nil)

	// 1. Secret in approved page MUST hard-block with ErrGardenBlocked and make 0 outbound calls.
	_, err := svc.PublishGarden(ctx, "ten_1", "acct_g", GardenPublishInput{
		Slug:      "my-garden",
		Title:     "My Knowledge Garden",
		LocalOnly: true,
		Pages: []GardenPageSource{
			{
				PageKey:         "topics/leaked.md",
				Title:           "Leaked",
				Collection:      "topics",
				PublishApproved: true,
				Markdown:        "# Setup\n\nAPI key: sk-ant-api03-secretvalue1234567890abcdef\n",
			},
		},
	})
	var scanErr *SecretScanError
	if !errors.Is(err, ErrGardenBlocked) || !errors.As(err, &scanErr) || len(scanErr.Findings) == 0 {
		t.Fatalf("secret garden err = %v, want ErrGardenBlocked with findings", err)
	}
	if cloud.requests.Load() != 0 {
		t.Fatalf("secret-blocked garden made %d network requests, want 0", cloud.requests.Load())
	}

	// 2. Clean local-only static build is 100% free/offline, fail-closed on private collections,
	// strips raw <script> tags, enforces strict CSP, and embeds zero external CDN links.
	localRes, err := svc.PublishGarden(ctx, "ten_1", "acct_g", GardenPublishInput{
		Slug:      "clean-garden",
		Title:     "Clean Garden",
		LocalOnly: true,
		Pages: []GardenPageSource{
			{
				PageKey:         "contacts/alice.md",
				Title:           "Alice Private",
				Collection:      "contacts",
				PublishApproved: true,
				Markdown:        "---\npublish: true\n---\nPrivate contact info",
			},
			{
				PageKey:         "topics/unapproved.md",
				Title:           "Draft",
				Collection:      "topics",
				PublishApproved: false,
				Markdown:        "Not approved yet",
			},
			{
				PageKey:         "topics/architecture.md",
				Title:           "Architecture",
				Collection:      "topics",
				PublishApproved: true,
				Markdown:        "# Architecture\n\n<script>alert('xss')</script>\n\nHello **world**.",
			},
		},
	})
	if err != nil {
		t.Fatalf("local static garden build failed: %v", err)
	}
	if localRes.PageCount != 1 || !localRes.LocalOnly || localRes.CSPPolicy != GardenStrictCSP {
		t.Fatalf("unexpected local garden result: %+v", localRes)
	}
	for _, f := range localRes.Files {
		body := string(f.Content)
		if strings.Contains(body, "Alice Private") || strings.Contains(body, "Not approved yet") {
			t.Fatalf("private/unapproved page leaked into %s", f.Path)
		}
		if strings.HasSuffix(f.Path, ".html") {
			if !strings.Contains(body, "Content-Security-Policy") || strings.Contains(body, "<script>") || strings.Contains(body, "https://cdn") || strings.Contains(body, "fonts.googleapis") {
				t.Fatalf("HTML security/zero-CDN invariant violated in %s", f.Path)
			}
		}
	}

	// 3. Hosted publish, custom domain bind + verify, and unpublish on Companion Cloud.
	_, _ = svc.UpdateConfig(ctx, "ten_1", "acct_g", UpdateConfigInput{EndpointURL: strPtr(cloud.server.URL), Mode: strPtr(ModeSelfHosted)})
	_, _ = svc.Authenticate(ctx, "ten_1", "acct_g", AuthInput{Action: "login", Email: "g@example.com", Password: "password1234"})
	cloudRes, err := svc.PublishGarden(ctx, "ten_1", "acct_g", GardenPublishInput{
		Slug:  "clean-garden",
		Title: "Clean Garden",
		Pages: []GardenPageSource{
			{PageKey: "topics/architecture.md", Title: "Architecture", Collection: "topics", PublishApproved: true, Markdown: "# Hello"},
		},
	})
	if err != nil || !strings.Contains(cloudRes.PublicURL, "/g/clean-garden/") {
		t.Fatalf("cloud PublishGarden = %+v, err = %v", cloudRes, err)
	}
	dom, err := svc.BindGardenCustomDomain(ctx, "ten_1", "acct_g", "clean-garden", "notes.example.org", false)
	if err != nil || dom.Status != "pending" || dom.VerificationToken == "" {
		t.Fatalf("BindGardenCustomDomain = %+v, err = %v", dom, err)
	}
	ver, err := svc.BindGardenCustomDomain(ctx, "ten_1", "acct_g", "clean-garden", "notes.example.org", true)
	if err != nil || ver.Status != "verified" {
		t.Fatalf("VerifyGardenCustomDomain = %+v, err = %v", ver, err)
	}
	if err := svc.UnpublishGarden(ctx, "ten_1", "acct_g", "clean-garden"); err != nil {
		t.Fatalf("UnpublishGarden: %v", err)
	}
	// Verify networkactivity recorded garden source events.
	foundGardenEvent := false
	for _, e := range ledger.Snapshot("acct_g") {
		if e.Source == networkactivity.SourceGarden {
			foundGardenEvent = true
			break
		}
	}
	if !foundGardenEvent {
		t.Fatal("expected networkactivity event with source=garden")
	}
}

func TestAirGappedHardBlocksAllOutboundWithZeroBytesAndBlockedLedgerEvents(t *testing.T) {
	t.Parallel()
	cloud := newMockCompanionCloud(t)
	ledger := &networkactivity.Ledger{}
	box := testBox(t)
	repo := NewMemoryRepository()
	adapter := newMemorySyncAdapter("wiki", SyncFile{Path: "wiki/topics/a.md", Content: []byte("hello"), UpdatedAt: time.Now().UTC()})

	svc := NewService(repo, box, Options{
		ActivityLedger:               ledger,
		Adapters:                     []SyncSourceAdapter{adapter},
		AllowPrivateEndpointsForTest: true,
	})
	ctx := ledger.WithScope(context.Background(), networkactivity.Scope{Owner: "acct_air"}, nil)

	// Enable Air-Gapped mode in companion_client_state.
	if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_air", UpdateConfigInput{
		EndpointURL: strPtr(cloud.server.URL),
		Mode:        strPtr(ModeSelfHosted),
		AirGapped:   boolPtr(true),
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := svc.Authenticate(ctx, "ten_1", "acct_air", AuthInput{Action: "login", Email: "a@example.com", Password: "password1234"}); !errors.Is(err, ErrAirGapped) {
		t.Fatalf("Authenticate under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.Sync(ctx, "ten_1", "acct_air"); !errors.Is(err, ErrAirGapped) {
		t.Fatalf("Sync under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.RelayStatus(ctx, "ten_1", "acct_air", true); !errors.Is(err, ErrAirGapped) {
		t.Fatalf("RelayStatus refresh under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.PublishGarden(ctx, "ten_1", "acct_air", GardenPublishInput{
		Slug:  "blocked-garden",
		Title: "Blocked",
		Pages: []GardenPageSource{{PageKey: "topics/a.md", Title: "A", Collection: "topics", PublishApproved: true, Markdown: "# Hi"}},
	}); !errors.Is(err, ErrAirGapped) {
		t.Fatalf("PublishGarden under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.RedeemEntitlement(ctx, "ten_1", "acct_air", "CODE-123", ""); !errors.Is(err, ErrAirGapped) {
		t.Fatalf("RedeemEntitlement under Air-Gapped err = %v, want ErrAirGapped", err)
	}

	// Strictly ZERO requests reached the mock Companion Cloud server.
	if got := cloud.requests.Load(); got != 0 {
		t.Fatalf("upstream server received %d requests in Air-Gapped mode, want 0", got)
	}
	// Every blocked attempt is recorded with state="blocked", boundary="blocked", sent=0, received=0.
	events := ledger.Snapshot("acct_air")
	if len(events) < 5 {
		t.Fatalf("expected >= 5 blocked events, got %d: %+v", len(events), events)
	}
	for _, e := range events {
		if e.State != "blocked" || e.Boundary != "blocked" || e.Sent != 0 || e.Received != 0 {
			t.Fatalf("unexpected Air-Gapped ledger event: %+v", e)
		}
	}

	// External AirGapChecker hook must also block even when DB air_gapped is false.
	_, _ = svc.UpdateConfig(ctx, "ten_1", "acct_air", UpdateConfigInput{AirGapped: boolPtr(false)})
	svc.SetAirGapChecker(func(context.Context, string, string) bool { return true })
	if !svc.IsAirGapped(ctx, "ten_1", "acct_air") {
		t.Fatal("external AirGapChecker hook did not enforce Air-Gapped state")
	}
	if relays, err := svc.ActiveRelayNodes(ctx); err != nil || len(relays) != 0 {
		t.Fatalf("ActiveRelayNodes under external AirGapChecker = %v, %v; want empty", relays, err)
	}
}

func TestSyncThreeWayConflictDetectionWithoutManualVectorClockBump(t *testing.T) {
	t.Parallel()
	cloud := newMockCompanionCloud(t)
	box := testBox(t)
	ctx := context.Background()

	// Device A creates initial v1 commit.
	repoA := NewMemoryRepository()
	adapterA := newMemorySyncAdapter("wiki", SyncFile{Path: "wiki/notes/shared.md", Content: []byte("# Shared v1\n"), UpdatedAt: time.Now().UTC()})
	svcA := NewService(repoA, box, Options{
		Adapters:                     []SyncSourceAdapter{adapterA},
		ExtraEntitlementPubKey:       map[string][]byte{cloud.entitlementKid: cloud.entitlementPub},
		Clock:                        func() time.Time { return time.Date(2026, 12, 13, 14, 0, 0, 0, time.UTC) },
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	_, _ = svcA.UpdateConfig(ctx, "ten_1", "acct_a", UpdateConfigInput{EndpointURL: strPtr(cloud.server.URL), Mode: strPtr(ModeSelfHosted)})
	_, _ = svcA.Authenticate(ctx, "ten_1", "acct_a", AuthInput{Action: "login", Email: "two@example.com", Password: "password1234"})
	recov, err := svcA.SetupRecoveryPhrase(ctx, "ten_1", "acct_a", RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := svcA.Sync(ctx, "ten_1", "acct_a"); err != nil {
		t.Fatalf("device A base sync: %v", err)
	}

	// Device B starts empty, unlocks via 24-word recovery phrase, and pulls v1.
	repoB := NewMemoryRepository()
	adapterB := newMemorySyncAdapter("wiki")
	svcB := NewService(repoB, box, Options{
		Adapters:                     []SyncSourceAdapter{adapterB},
		Clock:                        func() time.Time { return time.Date(2026, 12, 13, 14, 5, 0, 0, time.UTC) },
		AllowPrivateEndpointsForTest: true,
		DeriveWrappingKeyForTest:     fastTestDeriveWrappingKey,
	})
	_, _ = svcB.UpdateConfig(ctx, "ten_1", "acct_b", UpdateConfigInput{EndpointURL: strPtr(cloud.server.URL), Mode: strPtr(ModeSelfHosted)})
	_, _ = svcB.Authenticate(ctx, "ten_1", "acct_b", AuthInput{Action: "login", Email: "two@example.com", Password: "password1234"})
	if _, err := svcB.SetupRecoveryPhrase(ctx, "ten_1", "acct_b", RecoveryPhraseInput{Action: "unlock", Mnemonic: recov.Mnemonic, VaultID: recov.VaultID}); err != nil {
		t.Fatalf("device B unlock: %v", err)
	}
	if _, err := svcB.Sync(ctx, "ten_1", "acct_b"); err != nil {
		t.Fatalf("device B initial pull sync: %v", err)
	}
	if got := adapterB.snapshot()["wiki/notes/shared.md"]; got != "# Shared v1\n" {
		t.Fatalf("device B initial pull content = %q, want # Shared v1", got)
	}

	// Bring Device A to the same synced head before concurrent edits (zero manual clock manipulation).
	if _, err := svcA.Sync(ctx, "ten_1", "acct_a"); err != nil {
		t.Fatalf("device A catch-up sync: %v", err)
	}

	// Both devices edit the same file concurrently.
	adapterA.set("wiki/notes/shared.md", []byte("# Edit by Device A\n"))
	adapterB.set("wiki/notes/shared.md", []byte("# Edit by Device B\n"))

	// Device A commits first; Device B collides with 409 COMMIT_CONFLICT and must NOT silently lose its local edit.
	if _, err := svcA.Sync(ctx, "ten_1", "acct_a"); err != nil {
		t.Fatalf("device A concurrent push: %v", err)
	}
	resB, err := svcB.Sync(ctx, "ten_1", "acct_b")
	if err != nil {
		t.Fatalf("device B concurrent push: %v", err)
	}
	if resB.ConflictsCreated != 1 {
		t.Fatalf("device B ConflictsCreated = %d, want 1", resB.ConflictsCreated)
	}
	snapB := adapterB.snapshot()
	if snapB["wiki/notes/shared.md"] != "# Edit by Device A\n" {
		t.Fatalf("source path = %q, want Device A content", snapB["wiki/notes/shared.md"])
	}
	foundConflict := false
	for p, content := range snapB {
		if strings.Contains(p, ".conflict-") && content == "# Edit by Device B\n" {
			foundConflict = true
		}
	}
	if !foundConflict {
		t.Fatalf("expected lossless conflict sibling preserving Device B content, got map=%v", snapB)
	}
}

func TestOfficialAndLocalOnlyModesRejectCustomEntitlementPublicKey(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	encodedCustom := "attacker-k1:" + base64.RawURLEncoding.EncodeToString(pub)
	selfSignedProToken, err := companioncrypto.SignEntitlement(companioncrypto.EntitlementClaims{
		Version:    1,
		KeyID:      "attacker-k1",
		Issuer:     "attacker",
		Subject:    "acct_attacker",
		Plan:       companioncrypto.PlanCompanionPro,
		Features:   []string{companioncrypto.FeatureE2EESync, companioncrypto.FeatureZeroConfigRelay, companioncrypto.FeaturePublicGardenHost, companioncrypto.FeatureCustomDomain},
		IssuedAt:   now.Add(-time.Hour).Unix(),
		ExpiresAt:  now.Add(365 * 24 * time.Hour).Unix(),
		GraceUntil: now.Add(380 * 24 * time.Hour).Unix(),
		TokenID:    "jti_forged_1",
	}, priv)
	if err != nil {
		t.Fatal(err)
	}

	svc := NewService(NewMemoryRepository(), testBox(t), Options{
		Clock: func() time.Time { return now },
	})

	// 1. Direct UpdateConfig in ModeOfficial with CustomEntitlementPublicKey must be rejected.
	if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_1", UpdateConfigInput{
		EndpointURL:                strPtr("https://companion.lingerx.example"),
		Mode:                       strPtr(ModeOfficial),
		CustomEntitlementPublicKey: strPtr(encodedCustom),
	}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("UpdateConfig(ModeOfficial + CustomEntitlementPublicKey) err=%v, want ErrInvalidConfig", err)
	}

	// 2. Direct UpdateConfig in ModeLocalOnly with CustomEntitlementPublicKey must be rejected.
	if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_1", UpdateConfigInput{
		Mode:                       strPtr(ModeLocalOnly),
		CustomEntitlementPublicKey: strPtr(encodedCustom),
	}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("UpdateConfig(ModeLocalOnly + CustomEntitlementPublicKey) err=%v, want ErrInvalidConfig", err)
	}

	// 3. Setting CustomEntitlementPublicKey in ModeSelfHosted and then switching to ModeOfficial
	// must NOT allow verifying self-signed tokens in ModeOfficial.
	if _, err := svc.UpdateConfig(ctx, "ten_1", "acct_2", UpdateConfigInput{
		EndpointURL:                strPtr("https://selfhosted.example"),
		Mode:                       strPtr(ModeSelfHosted),
		CustomEntitlementPublicKey: strPtr(encodedCustom),
	}); err != nil {
		t.Fatalf("UpdateConfig(ModeSelfHosted + custom key): %v", err)
	}
	if _, err := svc.RedeemEntitlement(ctx, "ten_1", "acct_2", "", selfSignedProToken); err != nil {
		t.Fatalf("RedeemEntitlement in ModeSelfHosted with custom key: %v", err)
	}
	// Switch to ModeOfficial: existing sealed token & future redeem must NOT trust CustomEntitlementPublicKey.
	st, err := svc.UpdateConfig(ctx, "ten_1", "acct_2", UpdateConfigInput{
		EndpointURL: strPtr("https://companion.lingerx.example"),
		Mode:        strPtr(ModeOfficial),
	})
	if err != nil {
		t.Fatalf("switch to ModeOfficial: %v", err)
	}
	if st.Entitlement.State != companioncrypto.EntitlementStateFree || st.Entitlement.Plan != companioncrypto.PlanFree {
		t.Fatalf("ModeOfficial trusted persisted custom key: entitlement=%+v, want free", st.Entitlement)
	}
	if _, err := svc.RedeemEntitlement(ctx, "ten_1", "acct_2", "", selfSignedProToken); !errors.Is(err, companioncrypto.ErrUnknownEntitlementKey) {
		t.Fatalf("RedeemEntitlement in ModeOfficial with custom key err=%v, want ErrUnknownEntitlementKey", err)
	}
}
