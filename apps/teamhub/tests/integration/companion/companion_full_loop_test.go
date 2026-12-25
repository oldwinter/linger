package companion_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
	"github.com/simplexai-labs/linger/secguard-go/netaddr"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type failOnDialTransport struct {
	attempts atomic.Int64
}

func (f *failOnDialTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	f.attempts.Add(1)
	return nil, fmt.Errorf("unexpected outbound network attempt to %s", req.URL.String())
}

// TestE2E_1_OfflineEd25519EntitlementAllStatesAndRedeemAntiDoubleSpend verifies:
//   - real companion-cloud CLI redeem-create stores only SHA-256 hashes (no plaintext codes in SQLite)
//   - single-use redeem_code concurrent anti-double-spend across 8 racing users (strictly 1 winner)
//   - real server-signed Ed25519 LGRENT1 tokens verified 100% offline (0 network calls) across all
//     5 lifecycle states (companion_pro active, self_hosted, 14-day grace_period, expired, free)
//     plus tampered signature & tampered payload rejection.
func TestE2E_1_OfflineEd25519EntitlementAllStatesAndRedeemAntiDoubleSpend(t *testing.T) {
	ctx := context.Background()

	cloudProc := startCompanionCloud(t, companionCloudOptions{Mode: "cloud"})
	selfHostedProc := startCompanionCloud(t, companionCloudOptions{Mode: "self-hosted"})

	// Generate one single-use companion_pro voucher via the real companion-cloud CLI.
	codes := cloudProc.runRedeemCreate(t, companioncrypto.PlanCompanionPro, 30, 1, 1)
	voucherCode := codes[0]

	// Ensure the plaintext voucher code is never persisted in SQLite (SHA-256 hash only).
	for _, suffix := range []string{"", "-wal", "-shm"} {
		raw, err := os.ReadFile(cloudProc.dbPath + suffix)
		if err != nil {
			continue
		}
		if bytes.Contains(raw, []byte(voucherCode)) {
			t.Fatalf("plaintext redeem code %q leaked into SQLite file %s", voucherCode, cloudProc.dbPath+suffix)
		}
	}

	// Register 8 distinct accounts on the real cloud-mode companion-cloud process.
	const racers = 8
	cloudClient := companionclient.NewCloudClientWithPolicy(nil, nil, nil, netaddr.PolicyAllowPrivate)
	bearerTokens := make([]string, racers)
	for i := range racers {
		authResp, err := cloudClient.Auth(ctx, cloudProc.baseURL, "register", companionclient.CloudAuthRequest{
			Email:      fmt.Sprintf("racer-%d@example.com", i),
			Password:   "strong-passphrase-1234",
			DeviceName: fmt.Sprintf("Device-%d", i),
		})
		if err != nil {
			t.Fatalf("register racer %d: %v", i, err)
		}
		if authResp.Token == "" {
			t.Fatalf("racer %d got empty access token", i)
		}
		bearerTokens[i] = authResp.Token
	}

	// Race all 8 accounts concurrently to redeem the same single-use voucher code.
	type redeemAttempt struct {
		idx   int
		token string
		code  int
		body  string
	}
	results := make([]redeemAttempt, racers)
	startGate := make(chan struct{})
	var wg sync.WaitGroup
	httpClient := &http.Client{Timeout: 10 * time.Second}

	for i := range racers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			<-startGate
			payload, _ := json.Marshal(map[string]string{"code": voucherCode})
			req, err := http.NewRequestWithContext(ctx, http.MethodPost, cloudProc.baseURL+"/v1/billing/redeem", bytes.NewReader(payload))
			if err != nil {
				results[idx] = redeemAttempt{idx: idx, body: err.Error()}
				return
			}
			req.Header.Set("Content-Type", "application/json")
			req.Header.Set("Authorization", "Bearer "+bearerTokens[idx])
			resp, err := httpClient.Do(req)
			if err != nil {
				results[idx] = redeemAttempt{idx: idx, body: err.Error()}
				return
			}
			defer resp.Body.Close()
			raw, _ := io.ReadAll(resp.Body)
			var decoded struct {
				Token string `json:"token"`
				Plan  string `json:"plan"`
			}
			_ = json.Unmarshal(raw, &decoded)
			results[idx] = redeemAttempt{
				idx:   idx,
				token: decoded.Token,
				code:  resp.StatusCode,
				body:  string(raw),
			}
		}(i)
	}
	close(startGate)
	wg.Wait()

	winnerIdx := -1
	proToken := ""
	conflictCount := 0
	for _, r := range results {
		switch r.code {
		case http.StatusOK:
			if winnerIdx != -1 {
				t.Fatalf("double-spend detected: multiple redeem winners (%d and %d)", winnerIdx, r.idx)
			}
			winnerIdx = r.idx
			proToken = r.token
		case http.StatusConflict:
			conflictCount++
		default:
			t.Fatalf("unexpected redeem status for racer %d: %d %s", r.idx, r.code, r.body)
		}
	}
	if winnerIdx == -1 || conflictCount != racers-1 {
		t.Fatalf("concurrent redeem outcomes: winner=%d conflicts=%d (want 1 winner and %d conflicts)", winnerIdx, conflictCount, racers-1)
	}
	if !strings.HasPrefix(proToken, companioncrypto.EntitlementTokenPrefix+".") {
		t.Fatalf("redeem winner did not receive LGRENT1 token: %q", proToken)
	}

	// Re-redeeming by the winning user must also be rejected (HTTP 409).
	replayReq, _ := http.NewRequestWithContext(ctx, http.MethodPost, cloudProc.baseURL+"/v1/billing/redeem", strings.NewReader(`{"code":"`+voucherCode+`"}`))
	replayReq.Header.Set("Content-Type", "application/json")
	replayReq.Header.Set("Authorization", "Bearer "+bearerTokens[winnerIdx])
	replayResp, err := httpClient.Do(replayReq)
	if err != nil {
		t.Fatalf("replay redeem request: %v", err)
	}
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusConflict {
		t.Fatalf("replay redeem status = %d, want 409", replayResp.StatusCode)
	}

	// Fetch a real signed free-tier LGRENT1 token from a losing racer on cloud server.
	freeUserIdx := (winnerIdx + 1) % racers
	freeEntResp, err := cloudClient.CurrentEntitlement(ctx, cloudProc.baseURL, bearerTokens[freeUserIdx])
	if err != nil {
		t.Fatalf("fetch cloud free entitlement: %v", err)
	}
	freeToken := freeEntResp.Token

	// Register a user on the real self-hosted companion-cloud and fetch its signed self_hosted LGRENT1 token.
	selfAuth, err := cloudClient.Auth(ctx, selfHostedProc.baseURL, "register", companionclient.CloudAuthRequest{
		Email:      "selfhost@example.com",
		Password:   "strong-passphrase-1234",
		DeviceName: "SelfHost-Box",
	})
	if err != nil {
		t.Fatalf("register self-hosted user: %v", err)
	}
	selfEntResp, err := cloudClient.CurrentEntitlement(ctx, selfHostedProc.baseURL, selfAuth.Token)
	if err != nil {
		t.Fatalf("fetch self-hosted entitlement: %v", err)
	}
	selfHostedToken := selfEntResp.Token

	// Fetch Ed25519 public keys from both real servers before shutting them down.
	cloudKid, cloudPubB64 := cloudProc.fetchEntitlementKeys(t)
	selfKid, selfPubB64 := selfHostedProc.fetchEntitlementKeys(t)

	// Shut down BOTH servers completely so offline verification is physically guaranteed to make 0 network calls.
	cloudProc.Stop()
	selfHostedProc.Stop()

	verifier := companioncrypto.NewEntitlementVerifier()
	if err := verifier.AddEncodedPublicKey(cloudKid + ":" + cloudPubB64); err != nil {
		t.Fatalf("add cloud entitlement public key: %v", err)
	}
	if err := verifier.AddEncodedPublicKey(selfKid + ":" + selfPubB64); err != nil {
		t.Fatalf("add self-hosted entitlement public key: %v", err)
	}

	proClaims, err := verifier.Verify(proToken)
	if err != nil {
		t.Fatalf("verify real companion_pro LGRENT1 token offline: %v", err)
	}
	// Verify the server baked an exact 14-day grace window into the token.
	if graceWindow := proClaims.GraceUntil - proClaims.ExpiresAt; graceWindow != 14*86400 {
		t.Fatalf("grace window = %d seconds, want %d (14 days)", graceWindow, 14*86400)
	}

	// 1) Active companion_pro state.
	evalActive, err := verifier.Evaluate(proToken, false, time.Unix(proClaims.IssuedAt+30, 0).UTC())
	if err != nil || evalActive.State != companioncrypto.EntitlementStateActive || evalActive.Plan != companioncrypto.PlanCompanionPro {
		t.Fatalf("active evaluation = %+v, err = %v", evalActive, err)
	}
	for _, feat := range []string{
		companioncrypto.FeatureE2EESync,
		companioncrypto.FeatureZeroConfigRelay,
		companioncrypto.FeaturePublicGardenHost,
		companioncrypto.FeatureCustomDomain,
	} {
		if !evalActive.HasFeature(feat) {
			t.Fatalf("companion_pro active entitlement missing feature %q", feat)
		}
	}

	// 2) Self-hosted state from real self-hosted companion-cloud token.
	evalSelfHosted, err := verifier.Evaluate(selfHostedToken, false, time.Now().UTC())
	if err != nil || evalSelfHosted.State != companioncrypto.EntitlementStateSelfHosted || evalSelfHosted.Plan != companioncrypto.PlanSelfHosted {
		t.Fatalf("self_hosted evaluation = %+v, err = %v", evalSelfHosted, err)
	}
	if !evalSelfHosted.HasFeature(companioncrypto.FeatureE2EESync) || !evalSelfHosted.HasFeature(companioncrypto.FeaturePublicGardenHost) {
		t.Fatalf("self_hosted entitlement should unlock cloud features: %+v", evalSelfHosted)
	}

	// 3) 14-day grace_period state (past exp, inside grace_until).
	evalGrace, err := verifier.Evaluate(proToken, false, time.Unix(proClaims.ExpiresAt+7*86400, 0).UTC())
	if err != nil || evalGrace.State != companioncrypto.EntitlementStateGracePeriod || !evalGrace.HasFeature(companioncrypto.FeatureE2EESync) {
		t.Fatalf("grace_period evaluation = %+v, err = %v", evalGrace, err)
	}

	// 4) Expired state (past grace_until) -> cloud features denied, local features still permanently free.
	evalExpired, err := verifier.Evaluate(proToken, false, time.Unix(proClaims.GraceUntil+60, 0).UTC())
	if err != nil || evalExpired.State != companioncrypto.EntitlementStateExpired || evalExpired.HasFeature(companioncrypto.FeatureE2EESync) || !evalExpired.LocalFeaturesFree {
		t.Fatalf("expired evaluation = %+v, err = %v", evalExpired, err)
	}

	// 5) Free state (signed free token).
	evalFree, err := verifier.Evaluate(freeToken, false, time.Now().UTC())
	if err != nil || evalFree.State != companioncrypto.EntitlementStateFree || evalFree.Plan != companioncrypto.PlanFree || !evalFree.LocalFeaturesFree {
		t.Fatalf("free evaluation = %+v, err = %v", evalFree, err)
	}

	// 6) Tampered signature and tampered payload must both fail offline verification with ErrInvalidEntitlementSignature.
	parts := strings.Split(proToken, ".")
	if len(parts) != 3 {
		t.Fatalf("unexpected LGRENT1 token structure: %q", proToken)
	}
	tamperedSig := parts[2]
	if tamperedSig[0] == 'A' {
		tamperedSig = "B" + tamperedSig[1:]
	} else {
		tamperedSig = "A" + tamperedSig[1:]
	}
	if _, err := verifier.Evaluate(parts[0]+"."+parts[1]+"."+tamperedSig, false, time.Unix(proClaims.IssuedAt+30, 0).UTC()); !errors.Is(err, companioncrypto.ErrInvalidEntitlementSignature) {
		t.Fatalf("tampered signature err = %v, want ErrInvalidEntitlementSignature", err)
	}
	tamperedPayload := parts[1]
	if tamperedPayload[len(tamperedPayload)-2] == 'A' {
		tamperedPayload = tamperedPayload[:len(tamperedPayload)-2] + "B" + tamperedPayload[len(tamperedPayload)-1:]
	} else {
		tamperedPayload = tamperedPayload[:len(tamperedPayload)-2] + "A" + tamperedPayload[len(tamperedPayload)-1:]
	}
	if _, err := verifier.Evaluate(parts[0]+"."+tamperedPayload+"."+parts[2], false, time.Unix(proClaims.IssuedAt+30, 0).UTC()); err == nil {
		t.Fatal("tampered payload unexpectedly verified")
	}

	// Also verify TeamHub companionclient.Service offline evaluation (refresh=false) across active -> grace_period -> expired with 0 network calls.
	var clockMu sync.Mutex
	curTime := time.Unix(proClaims.IssuedAt+30, 0).UTC()
	noNet := &failOnDialTransport{}
	svc := companionclient.NewService(companionclient.NewMemoryRepository(), newTestSecretBox(t, 0x11), companionclient.Options{
		HTTPTransport:        noNet,
		EnvEntitlementPubKey: cloudKid + ":" + cloudPubB64,
		Clock: func() time.Time {
			clockMu.Lock()
			defer clockMu.Unlock()
			return curTime
		},
	})
	if _, err := svc.RedeemEntitlement(ctx, "ten_e2e", "acct_e2e", "", proToken); err != nil {
		t.Fatalf("offline RedeemEntitlement activation: %v", err)
	}

	// Active offline.
	gotActive, err := svc.Entitlement(ctx, "ten_e2e", "acct_e2e", false)
	if err != nil || gotActive.State != companioncrypto.EntitlementStateActive {
		t.Fatalf("service offline active = %+v, err = %v", gotActive, err)
	}
	// Advance clock into 14-day grace window -> grace_period offline.
	clockMu.Lock()
	curTime = time.Unix(proClaims.ExpiresAt+3*86400, 0).UTC()
	clockMu.Unlock()
	gotGrace, err := svc.Entitlement(ctx, "ten_e2e", "acct_e2e", false)
	if err != nil || gotGrace.State != companioncrypto.EntitlementStateGracePeriod {
		t.Fatalf("service offline grace_period = %+v, err = %v", gotGrace, err)
	}
	// Advance clock past grace_until -> expired offline.
	clockMu.Lock()
	curTime = time.Unix(proClaims.GraceUntil+3600, 0).UTC()
	clockMu.Unlock()
	gotExpired, err := svc.Entitlement(ctx, "ten_e2e", "acct_e2e", false)
	if err != nil || gotExpired.State != companioncrypto.EntitlementStateExpired {
		t.Fatalf("service offline expired = %+v, err = %v", gotExpired, err)
	}
	if noNet.attempts.Load() != 0 {
		t.Fatalf("offline entitlement verification attempted %d network calls, want 0", noNet.attempts.Load())
	}
}

// TestE2E_2_DeviceAEncryptedSyncAndServerZeroPlaintextDiskScan verifies:
//   - Device A initializes an E2EE Vault with account passphrase + 24-word BIP-39 recovery phrase
//   - Device A incrementally encrypts and syncs Agent (SOUL.md, MEMORY.md), My Rules, Living Wiki,
//     and cloud Time Machine snapshots containing TOP_SECRET_CANARY_ALPHA_9981 to real companion-cloud
//   - Direct byte scan of the server's SQLite files and all disk Blob files proves strictly 0
//     occurrences of TOP_SECRET_CANARY_ALPHA_9981 or any plaintext filename/content.
func TestE2E_2_DeviceAEncryptedSyncAndServerZeroPlaintextDiskScan(t *testing.T) {
	ctx := context.Background()
	cloudProc := startCompanionCloud(t, companionCloudOptions{Mode: "self-hosted"})
	kid, pubB64 := cloudProc.fetchEntitlementKeys(t)

	diskA := newDiskSyncAdapter(t, "workspace-a")
	diskA.writeFile(t, "agents/SOUL.md", "# Agent Soul\nIdentity anchor: AGENT_SOUL_CANARY_7741\n")
	diskA.writeFile(t, "agents/MEMORY.md", "# Agent Memory\nLong-term recall: AGENT_MEMORY_CANARY_8852\n")
	diskA.writeFile(t, "rules/my-rules.md", "# My Rules\nNever leak secrets: MY_RULES_CANARY_6630\n")
	diskA.writeFile(t, "wiki/topics/canary-secret-dossier.md", "# Living Wiki Dossier\nProbe secret: TOP_SECRET_CANARY_ALPHA_9981\n")
	// Forbidden .env must be stripped client-side and never leave Device A.
	diskA.writeFile(t, ".env", "OPENAI_API_KEY=sk-proj-envneverleaves1234567890\n")

	svcA := companionclient.NewService(companionclient.NewMemoryRepository(), newTestSecretBox(t, 0x22), companionclient.Options{
		DefaultDeviceName:            "MacBook-Device-A",
		Adapters:                     []companionclient.SyncSourceAdapter{diskA},
		AllowPrivateEndpointsForTest: true,
	})

	if _, err := svcA.UpdateConfig(ctx, "ten_e2e", "acct_a", companionclient.UpdateConfigInput{
		EndpointURL:                strPtr(cloudProc.baseURL),
		Mode:                       strPtr(companionclient.ModeSelfHosted),
		DeviceName:                 strPtr("MacBook-Device-A"),
		SyncEnabled:                boolPtr(true),
		CustomEntitlementPublicKey: strPtr(kid + ":" + pubB64),
	}); err != nil {
		t.Fatalf("Device A UpdateConfig: %v", err)
	}
	if _, err := svcA.Authenticate(ctx, "ten_e2e", "acct_a", companionclient.AuthInput{
		Action:   "register",
		Email:    "devicea@example.com",
		Password: "vault-account-passphrase-9981",
	}); err != nil {
		t.Fatalf("Device A Authenticate register: %v", err)
	}
	if _, err := svcA.Entitlement(ctx, "ten_e2e", "acct_a", true); err != nil {
		t.Fatalf("Device A Entitlement refresh: %v", err)
	}

	recov, err := svcA.SetupRecoveryPhrase(ctx, "ten_e2e", "acct_a", companionclient.RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatalf("Device A SetupRecoveryPhrase generate: %v", err)
	}
	if words := strings.Fields(recov.Mnemonic); len(words) != 24 {
		t.Fatalf("expected 24-word recovery phrase, got %d words", len(words))
	}

	// First sync uploads 4 encrypted files (.env excluded automatically).
	sync1, err := svcA.Sync(ctx, "ten_e2e", "acct_a")
	if err != nil {
		t.Fatalf("Device A first Sync: %v", err)
	}
	if sync1.SyncedFiles != 4 || sync1.UploadedBlobs != 4 || sync1.ReusedBlobs != 0 {
		t.Fatalf("first sync unexpected stats: %+v", sync1)
	}

	// Modify only MEMORY.md and run incremental sync -> unchanged 3 blobs must deduplicate.
	diskA.writeFile(t, "agents/MEMORY.md", "# Agent Memory v2\nUpdated recall: AGENT_MEMORY_CANARY_8852 + TOP_SECRET_CANARY_ALPHA_9981\n")
	sync2, err := svcA.Sync(ctx, "ten_e2e", "acct_a")
	if err != nil {
		t.Fatalf("Device A incremental Sync: %v", err)
	}
	if sync2.UploadedBlobs != 1 || sync2.ReusedBlobs != 3 {
		t.Fatalf("incremental sync dedup mismatch: %+v, want uploaded=1 reused=3", sync2)
	}

	// Verify cloud Time Machine snapshots were recorded for both commits.
	snaps, err := svcA.ListSnapshots(ctx, "ten_e2e", "acct_a")
	if err != nil {
		t.Fatalf("ListSnapshots: %v", err)
	}
	cloudSnapCount := 0
	for _, s := range snaps {
		if s.Source == "cloud" {
			cloudSnapCount++
		}
	}
	if cloudSnapCount < 2 {
		t.Fatalf("expected >= 2 cloud Time Machine snapshots, got %d (%+v)", cloudSnapCount, snaps)
	}

	// Gracefully stop companion-cloud so SQLite WAL is flushed cleanly onto disk before scanning every byte.
	cloudProc.Stop()

	forbiddenCanaries := []string{
		"TOP_SECRET_CANARY_ALPHA_9981",
		"AGENT_SOUL_CANARY_7741",
		"AGENT_MEMORY_CANARY_8852",
		"MY_RULES_CANARY_6630",
		"envneverleaves1234567890",
		"vault-account-passphrase-9981",
		recov.Mnemonic,
		"SOUL.md",
		"MEMORY.md",
		"my-rules.md",
		"canary-secret-dossier.md",
		"Living Wiki Dossier",
		"Long-term recall",
	}

	// Scan SQLite DB + any WAL/SHM sidecar files directly at raw byte level.
	dbFilesScanned := 0
	for _, suffix := range []string{"", "-wal", "-shm"} {
		path := cloudProc.dbPath + suffix
		raw, err := os.ReadFile(path)
		if err != nil {
			if errors.Is(err, os.ErrNotExist) {
				continue
			}
			t.Fatalf("read sqlite file %s: %v", path, err)
		}
		dbFilesScanned++
		lower := bytes.ToLower(raw)
		for _, needle := range forbiddenCanaries {
			if bytes.Contains(raw, []byte(needle)) || bytes.Contains(lower, bytes.ToLower([]byte(needle))) {
				t.Fatalf("ZERO-PLAINTEXT VIOLATION: found %q in SQLite file %s", needle, path)
			}
		}
	}
	if dbFilesScanned == 0 {
		t.Fatal("expected SQLite database file to exist on disk")
	}

	// Walk and byte-scan EVERY disk blob file in companion-cloud's local blob directory.
	blobFilesScanned := 0
	var totalBlobBytes int64
	if err := filepath.WalkDir(cloudProc.blobDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.IsDir() {
			return nil
		}
		blobFilesScanned++
		raw, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		totalBlobBytes += int64(len(raw))
		lower := bytes.ToLower(raw)
		for _, needle := range forbiddenCanaries {
			if bytes.Contains(raw, []byte(needle)) || bytes.Contains(lower, bytes.ToLower([]byte(needle))) {
				t.Fatalf("ZERO-PLAINTEXT VIOLATION: found %q in blob file %s", needle, path)
			}
		}
		return nil
	}); err != nil {
		t.Fatalf("walk blob directory %s: %v", cloudProc.blobDir, err)
	}
	if blobFilesScanned < 5 || totalBlobBytes == 0 {
		t.Fatalf("expected >= 5 encrypted blob files on disk (4 initial + 1 incremental), got files=%d bytes=%d", blobFilesScanned, totalBlobBytes)
	}
}

// TestE2E_3_DeviceB24WordRecoveryConcurrentConflictAndTimeMachineRollback verifies:
//   - Device B (fresh empty directory on disk) recovers TOP_SECRET_CANARY_ALPHA_9981 using ONLY
//     the 24-word BIP-39 recovery phrase from real companion-cloud
//   - Device A and Device B concurrently edit the same path triggering real HTTP 409 COMMIT_CONFLICT
//     -> lossless merge persists <path>.conflict-<device>-<ts>.md on disk (zero silent overwrite)
//   - Device B triggers cloud Time Machine rollback to historical v1 snapshot -> automatically
//     creates a local pre_rollback protection snapshot first and restores exact v1 content on disk.
func TestE2E_3_DeviceB24WordRecoveryConcurrentConflictAndTimeMachineRollback(t *testing.T) {
	ctx := context.Background()
	cloudProc := startCompanionCloud(t, companionCloudOptions{Mode: "self-hosted"})
	proxy := newObservingProxy(t, cloudProc.baseURL)
	kid, pubB64 := cloudProc.fetchEntitlementKeys(t)

	const (
		wikiPath    = "wiki/topics/canary-secret-dossier.md"
		v1WikiBody  = "# Dossier v1\nCanary payload: TOP_SECRET_CANARY_ALPHA_9981\n"
		v2AWikiBody = "# Dossier v2 (Device A)\nCanary payload: TOP_SECRET_CANARY_ALPHA_9981 + EDIT_FROM_DEVICE_A\n"
		v2BWikiBody = "# Dossier v2 (Device B)\nCanary payload: TOP_SECRET_CANARY_ALPHA_9981 + CONCURRENT_LOCAL_WORK_B\n"
	)

	// Device A initializes vault and pushes v1 to real companion-cloud.
	diskA := newDiskSyncAdapter(t, "device-a")
	diskA.writeFile(t, "agents/SOUL.md", "# Soul v1\n")
	diskA.writeFile(t, "agents/MEMORY.md", "# Memory v1\n")
	diskA.writeFile(t, "rules/my-rules.md", "# Rules v1\n")
	diskA.writeFile(t, wikiPath, v1WikiBody)

	repoA := companionclient.NewMemoryRepository()
	svcA := companionclient.NewService(repoA, newTestSecretBox(t, 0x31), companionclient.Options{
		DefaultDeviceName:            "Device-Alpha",
		Adapters:                     []companionclient.SyncSourceAdapter{diskA},
		Clock:                        func() time.Time { return time.Date(2026, 12, 13, 18, 0, 0, 0, time.UTC) },
		AllowPrivateEndpointsForTest: true,
	})
	if _, err := svcA.UpdateConfig(ctx, "ten_e2e", "acct_a", companionclient.UpdateConfigInput{
		EndpointURL:                strPtr(proxy.URL()),
		Mode:                       strPtr(companionclient.ModeSelfHosted),
		DeviceName:                 strPtr("Device-Alpha"),
		SyncEnabled:                boolPtr(true),
		CustomEntitlementPublicKey: strPtr(kid + ":" + pubB64),
	}); err != nil {
		t.Fatalf("Device A UpdateConfig: %v", err)
	}
	if _, err := svcA.Authenticate(ctx, "ten_e2e", "acct_a", companionclient.AuthInput{
		Action:   "register",
		Email:    "dualdevice@example.com",
		Password: "shared-account-password-1234",
	}); err != nil {
		t.Fatalf("Device A register: %v", err)
	}
	recov, err := svcA.SetupRecoveryPhrase(ctx, "ten_e2e", "acct_a", companionclient.RecoveryPhraseInput{Action: "generate"})
	if err != nil {
		t.Fatalf("Device A generate recovery phrase: %v", err)
	}
	v1Sync, err := svcA.Sync(ctx, "ten_e2e", "acct_a")
	if err != nil {
		t.Fatalf("Device A v1 Sync: %v", err)
	}

	// Device B starts with a completely empty fresh directory on disk.
	diskB := newDiskSyncAdapter(t, "device-b")
	if existing := diskB.listFiles(t); len(existing) != 0 {
		t.Fatalf("Device B directory should start empty, got %v", existing)
	}
	repoB := companionclient.NewMemoryRepository()
	svcB := companionclient.NewService(repoB, newTestSecretBox(t, 0x32), companionclient.Options{
		DefaultDeviceName:            "Device-Beta",
		Adapters:                     []companionclient.SyncSourceAdapter{diskB},
		Clock:                        func() time.Time { return time.Date(2026, 12, 13, 18, 10, 0, 0, time.UTC) },
		AllowPrivateEndpointsForTest: true,
	})
	if _, err := svcB.UpdateConfig(ctx, "ten_e2e", "acct_b", companionclient.UpdateConfigInput{
		EndpointURL:                strPtr(proxy.URL()),
		Mode:                       strPtr(companionclient.ModeSelfHosted),
		DeviceName:                 strPtr("Device-Beta"),
		SyncEnabled:                boolPtr(true),
		CustomEntitlementPublicKey: strPtr(kid + ":" + pubB64),
	}); err != nil {
		t.Fatalf("Device B UpdateConfig: %v", err)
	}
	if _, err := svcB.Authenticate(ctx, "ten_e2e", "acct_b", companionclient.AuthInput{
		Action:   "login",
		Email:    "dualdevice@example.com",
		Password: "shared-account-password-1234",
	}); err != nil {
		t.Fatalf("Device B login: %v", err)
	}

	// Wrong 24-word recovery phrase MUST be rejected against real server vault header.
	wrongMnemonic := "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"
	if wrongMnemonic != recov.Mnemonic {
		if _, err := svcB.SetupRecoveryPhrase(ctx, "ten_e2e", "acct_b", companionclient.RecoveryPhraseInput{
			Action:   "unlock",
			Mnemonic: wrongMnemonic,
			VaultID:  recov.VaultID,
		}); !errors.Is(err, companionclient.ErrVerifyTagMismatch) {
			t.Fatalf("wrong 24-word phrase err = %v, want ErrVerifyTagMismatch", err)
		}
	}

	// Unlock Device B using ONLY the 24-word recovery phrase from Device A.
	unlockedB, err := svcB.SetupRecoveryPhrase(ctx, "ten_e2e", "acct_b", companionclient.RecoveryPhraseInput{
		Action:   "unlock",
		Mnemonic: recov.Mnemonic,
		VaultID:  recov.VaultID,
	})
	if err != nil || !unlockedB.Unlocked || unlockedB.VerifyTag != recov.VerifyTag {
		t.Fatalf("Device B unlock = %+v, err = %v", unlockedB, err)
	}

	// Device B pulls encrypted commits & blobs and restores all plaintext files onto diskB.
	pullB, err := svcB.Sync(ctx, "ten_e2e", "acct_b")
	if err != nil {
		t.Fatalf("Device B initial recovery Sync: %v", err)
	}
	if pullB.ConflictsCreated != 0 {
		t.Fatalf("Device B initial recovery created unexpected conflicts: %+v", pullB)
	}
	if got := diskB.readFile(t, wikiPath); got != v1WikiBody {
		t.Fatalf("Device B recovered %s = %q, want %q", wikiPath, got, v1WikiBody)
	}
	if !strings.Contains(diskB.readFile(t, wikiPath), "TOP_SECRET_CANARY_ALPHA_9981") {
		t.Fatal("Device B did not recover TOP_SECRET_CANARY_ALPHA_9981")
	}

	// Synchronize Device A to the shared head before both devices make concurrent offline edits.
	if _, err := svcA.Sync(ctx, "ten_e2e", "acct_a"); err != nil {
		t.Fatalf("Device A catch-up Sync: %v", err)
	}

	// Both Device A and Device B concurrently edit the exact same path on their own disks.
	diskA.writeFile(t, wikiPath, v2AWikiBody)
	diskB.writeFile(t, wikiPath, v2BWikiBody)

	// Device A pushes first -> advances server head.
	if _, err := svcA.Sync(ctx, "ten_e2e", "acct_a"); err != nil {
		t.Fatalf("Device A concurrent Sync: %v", err)
	}

	// Device B pushes second with stale parent -> triggers real HTTP 409 COMMIT_CONFLICT -> lossless conflict copy on disk!
	conflicts409Before := proxy.conflicts409.Load()
	conflictSync, err := svcB.Sync(ctx, "ten_e2e", "acct_b")
	if err != nil {
		t.Fatalf("Device B concurrent Sync failed: %v", err)
	}
	if proxy.conflicts409.Load() <= conflicts409Before {
		t.Fatalf("expected real HTTP 409 COMMIT_CONFLICT from companion-cloud, observed 409 count before=%d after=%d", conflicts409Before, proxy.conflicts409.Load())
	}
	if conflictSync.ConflictsCreated != 1 {
		t.Fatalf("Device B ConflictsCreated = %d, want 1", conflictSync.ConflictsCreated)
	}

	// Verify BOTH concurrent versions survive losslessly on Device B's real filesystem!
	filesOnDiskB := diskB.listFiles(t)
	if filesOnDiskB[wikiPath] != v2AWikiBody {
		t.Fatalf("Device B %s = %q, want remote Device A content %q", wikiPath, filesOnDiskB[wikiPath], v2AWikiBody)
	}
	conflictCopyPath := ""
	for relPath, content := range filesOnDiskB {
		if strings.HasPrefix(relPath, "wiki/topics/canary-secret-dossier.conflict-") && strings.HasSuffix(relPath, ".md") {
			conflictCopyPath = relPath
			if content != v2BWikiBody {
				t.Fatalf("conflict copy %s content = %q, want Device B content %q", relPath, content, v2BWikiBody)
			}
		}
	}
	if conflictCopyPath == "" {
		t.Fatalf("missing lossless .conflict-<device>-<ts>.md file on Device B disk; files=%v", filesOnDiskB)
	}
	openConflicts, err := svcB.ListConflicts(ctx, "ten_e2e", "acct_b", true)
	if err != nil || len(openConflicts) != 1 || openConflicts[0].ConflictPath != conflictCopyPath {
		t.Fatalf("ListConflicts = %+v, err = %v", openConflicts, err)
	}

	// Cloud Time Machine rollback on Device B back to historical v1 snapshot!
	snapsBeforeRB, err := svcB.ListSnapshots(ctx, "ten_e2e", "acct_b")
	if err != nil {
		t.Fatalf("Device B ListSnapshots: %v", err)
	}
	foundV1CloudSnap := false
	for _, s := range snapsBeforeRB {
		if s.Source == "cloud" && s.CommitID == v1Sync.CommitID {
			foundV1CloudSnap = true
			break
		}
	}
	if !foundV1CloudSnap {
		t.Fatalf("historical cloud snapshot %s missing from ListSnapshots: %+v", v1Sync.CommitID, snapsBeforeRB)
	}

	rb, err := svcB.RollbackToSnapshot(ctx, "ten_e2e", "acct_b", v1Sync.CommitID)
	if err != nil {
		t.Fatalf("Device B RollbackToSnapshot(%s): %v", v1Sync.CommitID, err)
	}
	if rb.PreRollbackSnapshotID == "" || rb.RestoredSnapshotID != v1Sync.CommitID || rb.NewCommitID == "" {
		t.Fatalf("unexpected rollback result: %+v", rb)
	}

	// Verify automatic local pre_rollback protection snapshot was recorded BEFORE modifying files.
	snapsAfterRB, err := svcB.ListSnapshots(ctx, "ten_e2e", "acct_b")
	if err != nil {
		t.Fatalf("ListSnapshots after rollback: %v", err)
	}
	foundPreRollback := false
	for _, s := range snapsAfterRB {
		if s.ID == rb.PreRollbackSnapshotID && s.Source == "local" && s.Kind == companionclient.LocalSnapshotKindPreRollback {
			foundPreRollback = true
			break
		}
	}
	if !foundPreRollback {
		t.Fatalf("pre_rollback protection snapshot %s not found in %+v", rb.PreRollbackSnapshotID, snapsAfterRB)
	}

	// Verify Device B's real disk content reverted cleanly to historical v1.
	if got := diskB.readFile(t, wikiPath); got != v1WikiBody {
		t.Fatalf("after Time Machine rollback, %s = %q, want historical v1 %q", wikiPath, got, v1WikiBody)
	}
	if _, stillHasConflictFile := diskB.listFiles(t)[conflictCopyPath]; stillHasConflictFile {
		t.Fatalf("post-v1 conflict file %s should be removed when rolling back to v1", conflictCopyPath)
	}

	// Bonus: verify the pre_rollback protection snapshot truly captured pre-rollback content and can undo the rollback.
	if _, err := svcB.RollbackToSnapshot(ctx, "ten_e2e", "acct_b", rb.PreRollbackSnapshotID); err != nil {
		t.Fatalf("undo rollback via local pre_rollback snapshot: %v", err)
	}
	if got := diskB.readFile(t, wikiPath); got != v2AWikiBody {
		t.Fatalf("after restoring pre_rollback snapshot, %s = %q, want %q", wikiPath, got, v2AWikiBody)
	}
}

// TestE2E_4_ZeroConfigNoiseXKRelayAndInstantHostDeviceRevocation verifies:
//   - Local mobilegateway discovers Relay URL & pinned Ed25519 static public key from real
//     companion-cloud /v1/relay/info and connects to /v1/host (Ed25519 linger-relay-challenge/1
//     verification + X25519 linger-relay-host/1 host proof + spare socket pre-warming)
//   - Remote client connects via /v1/connect/{host_id}, completes Noise_XK_25519_ChaChaPoly_SHA256
//     (linger-mobile/1) handshake, and tunnels a real business HTTP request end-to-end encrypted
//   - Both device removal and one-click Host revocation immediately sever active connections and
//     reject subsequent reconnection attempts.
func TestE2E_4_ZeroConfigNoiseXKRelayAndInstantHostDeviceRevocation(t *testing.T) {
	ctx := context.Background()
	cloudProc := startCompanionCloud(t, companionCloudOptions{Mode: "self-hosted"})
	proxy := newObservingProxy(t, cloudProc.baseURL)
	proxyWSURL := "ws" + strings.TrimPrefix(proxy.URL(), "http")

	svc := companionclient.NewService(companionclient.NewMemoryRepository(), newTestSecretBox(t, 0x41), companionclient.Options{
		AllowPrivateEndpointsForTest: true,
	})
	if _, err := svc.UpdateConfig(ctx, "ten_e2e", "acct_r", companionclient.UpdateConfigInput{
		EndpointURL:  strPtr(cloudProc.baseURL),
		Mode:         strPtr(companionclient.ModeSelfHosted),
		RelayEnabled: boolPtr(true),
	}); err != nil {
		t.Fatalf("UpdateConfig relay: %v", err)
	}
	if _, err := svc.Authenticate(ctx, "ten_e2e", "acct_r", companionclient.AuthInput{
		Action:   "register",
		Email:    "relay-e2e@example.com",
		Password: "relay-password-1234",
	}); err != nil {
		t.Fatalf("Authenticate relay user: %v", err)
	}

	relayView, err := svc.RelayStatus(ctx, "ten_e2e", "acct_r", true)
	if err != nil {
		t.Fatalf("RelayStatus refresh: %v", err)
	}
	if relayView.RelayURL == "" || relayView.StaticPublicKey == "" {
		t.Fatalf("GET /v1/relay/info returned incomplete view: %+v", relayView)
	}

	// Build real mobilegateway.Gateway with a real business HTTP handler and revocable Phones store.
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatalf("rand host static key: %v", err)
	}
	hostKey, err := mobilegateway.NewStaticKey(secret)
	if err != nil {
		t.Fatalf("NewStaticKey: %v", err)
	}

	phones := newRevocablePhoneStore(map[string]string{
		"invite-phone-1": "phone_e2e_1",
		"invite-phone-2": "phone_e2e_2",
	})
	businessHandler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		phoneID, _ := mobilegateway.PhoneID(r.Context())
		digest, hasSession := mobilegateway.PhoneSession(r.Context())
		if !hasSession || len(digest) == 0 {
			http.Error(w, "missing phone session", http.StatusUnauthorized)
			return
		}
		reqBody, _ := io.ReadAll(r.Body)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":       true,
			"phone_id": phoneID,
			"path":     r.URL.Path,
			"echo":     string(reqBody),
		})
	})

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	gw := mobilegateway.New(mobilegateway.Config{
		Key:          hostKey,
		ComputerName: "E2E-Mac-Host",
	}, businessHandler, phones, logger)

	gwCtx, gwCancel := context.WithCancel(ctx)
	gwDone := make(chan struct{})
	go func() {
		defer close(gwDone)
		gw.Run(gwCtx)
	}()
	t.Cleanup(func() {
		gwCancel()
		<-gwDone
	})

	// First verify pinned Ed25519 static key enforcement: a wrong pinned key must fail verification.
	wrongKey := strings.Repeat("A", 43)
	gw.SetRelays([]mobilegateway.Relay{{
		ID:              "relay_bad_pin",
		URL:             proxyWSURL,
		Label:           "Wrong Pin Relay",
		StaticPublicKey: wrongKey,
	}})
	time.Sleep(250 * time.Millisecond)
	if gw.RelayConnected(proxyWSURL) {
		t.Fatal("mobilegateway connected despite mismatched Relay Ed25519 StaticPublicKey")
	}

	activeRelays, err := svc.ActiveRelayNodes(ctx)
	if err != nil || len(activeRelays) != 1 || activeRelays[0].AuthToken != "" || activeRelays[0].StaticPublicKey != relayView.StaticPublicKey {
		t.Fatalf("expected a pinned cross-origin advertisement without credentials, err = %v", err)
	}
	// Use the issuing process's loopback proxy for the owner-scoped revocation
	// test. The advertised public hostname must never receive this token.
	issuer, _, localToken, blocked := svc.PeerRelayLink(ctx, "ten_e2e", "acct_r")
	if blocked || issuer != cloudProc.baseURL || localToken == "" {
		t.Fatal("missing local host registration session")
	}

	// Switch to the real pinned Ed25519 StaticPublicKey + bearer token returned by Companion -> connects through proxy to real companion-cloud /v1/host.
	gw.SetRelays([]mobilegateway.Relay{{
		ID:              "relay_companion",
		URL:             proxyWSURL,
		Label:           "Companion Cloud Relay",
		StaticPublicKey: relayView.StaticPublicKey,
		AuthToken:       localToken,
	}})
	waitUntil(t, 5*time.Second, "mobilegateway RelayConnected", func() bool {
		return gw.RelayConnected(proxyWSURL)
	})

	// Wait for spare socket pre-warming (GET /v1/host/data/... -> 101) BEFORE any remote phone connects.
	waitUntil(t, 5*time.Second, "relay spare socket pre-warming", func() bool {
		proxy.mu.Lock()
		defer proxy.mu.Unlock()
		for _, entry := range proxy.statusByPath {
			if strings.HasPrefix(entry, "GET /v1/host/data/") && strings.HasSuffix(entry, "-> 101") {
				return true
			}
		}
		return false
	})

	// Remote phone 1 connects via /v1/connect/{host_id}, completes Noise_XK handshake, and tunnels an HTTP request.
	phone1Key := generateNoiseClientKey(t)
	phone1, err := dialNoiseRelayClient(t, cloudProc.wsURL, gw.HostID(), gw.PublicKey(), phone1Key, noiseHelloPayload{
		Type:     "pair",
		Invite:   "invite-phone-1",
		Name:     "Phone-One",
		Platform: "ios",
	})
	if err != nil {
		t.Fatalf("phone 1 Noise_XK relay connect: %v", err)
	}
	t.Cleanup(func() { _ = phone1.Close() })
	if phone1.welcome.Type != "welcome" || phone1.welcome.PhoneID != "phone_e2e_1" {
		t.Fatalf("phone 1 unexpected welcome: %+v", phone1.welcome)
	}

	const probePayload = `{"probe":"NOISE_XK_E2EE_PROBE_7719"}`
	respHead, respBody, err := phone1.doHTTP(1, http.MethodPost, "/v0/rooms/room_e2e/messages", []byte(probePayload))
	if err != nil {
		t.Fatalf("phone 1 tunneled business HTTP request: %v", err)
	}
	if respHead.Status != http.StatusOK || !strings.Contains(string(respBody), "NOISE_XK_E2EE_PROBE_7719") || !strings.Contains(string(respBody), "phone_e2e_1") {
		t.Fatalf("unexpected tunneled response: head=%+v body=%q", respHead, string(respBody))
	}
	// Verify every binary frame traversing the blind Relay was encrypted ciphertext (never plaintext).
	for i, frameBytes := range phone1.wireFrames {
		if bytes.Contains(frameBytes, []byte("NOISE_XK_E2EE_PROBE_7719")) || bytes.Contains(frameBytes, []byte("/v0/rooms/room_e2e/messages")) {
			t.Fatalf("wire frame %d exposed plaintext over blind Relay!", i)
		}
	}

	// Step A: Remove device (phone 1) -> active Noise_XK relay session closes immediately and reconnect is refused.
	phones.Revoke(phone1Key.Public)
	gw.Disconnect("phone_e2e_1")
	_ = phone1.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	if _, _, readErr := phone1.conn.ReadMessage(); readErr == nil {
		t.Fatal("phone 1 active relay session remained open after device removal")
	}

	reconnPhone1, err := dialNoiseRelayClient(t, cloudProc.wsURL, gw.HostID(), gw.PublicKey(), phone1Key, noiseHelloPayload{Type: "resume"})
	if err != nil {
		t.Fatalf("removed phone 1 reconnect handshake failed before PHONE_REMOVED error: %v", err)
	}
	_ = reconnPhone1.Close()
	if reconnPhone1.welcome.Type != "error" || reconnPhone1.welcome.Code != "PHONE_REMOVED" {
		t.Fatalf("removed phone 1 reconnect welcome = %+v, want error PHONE_REMOVED", reconnPhone1.welcome)
	}

	// Step B: Pair phone 2 while host is still online, then trigger one-click Host revocation on companion-cloud.
	phone2Key := generateNoiseClientKey(t)
	phone2, err := dialNoiseRelayClient(t, cloudProc.wsURL, gw.HostID(), gw.PublicKey(), phone2Key, noiseHelloPayload{
		Type:     "pair",
		Invite:   "invite-phone-2",
		Name:     "Phone-Two",
		Platform: "android",
	})
	if err != nil {
		t.Fatalf("phone 2 Noise_XK relay connect: %v", err)
	}
	t.Cleanup(func() { _ = phone2.Close() })
	if head2, _, err := phone2.doHTTP(1, http.MethodPost, "/v0/rooms/room_e2e/messages", []byte(`{"ping":2}`)); err != nil || head2.Status != http.StatusOK {
		t.Fatalf("phone 2 pre-revoke request failed: head=%+v err=%v", head2, err)
	}

	// One-click revoke Host on companion-cloud -> active splice drops immediately with 4403 and reconnect is rejected.
	if err := svc.RevokeRelayHost(ctx, "ten_e2e", "acct_r", gw.HostID()); err != nil {
		t.Fatalf("RevokeRelayHost: %v", err)
	}

	_ = phone2.conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, revokeReadErr := phone2.conn.ReadMessage()
	if revokeReadErr == nil {
		t.Fatal("phone 2 active relay splice did not disconnect immediately after Host revocation")
	}
	var closeErr *websocket.CloseError
	if errors.As(revokeReadErr, &closeErr) && closeErr.Code != 4403 {
		t.Fatalf("phone 2 close code after Host revoke = %d, want 4403", closeErr.Code)
	}

	waitUntil(t, 2*time.Second, "gateway relay link disconnected after revoke", func() bool {
		return !gw.RelayConnected(proxyWSURL)
	})
	// Wait past the initial backoff window (~1s) to confirm revoked host re-registration stays rejected by companion-cloud.
	time.Sleep(1200 * time.Millisecond)
	if gw.RelayConnected(proxyWSURL) {
		t.Fatal("revoked host was erroneously allowed to reconnect to companion-cloud Relay")
	}

	// Remote client attempting /v1/connect/{host_id} after Host revocation must be rejected (4404 host_offline).
	postRevokeConn, resp, err := websocket.DefaultDialer.Dial(cloudProc.wsURL+"/v1/connect/"+gw.HostID(), nil)
	if resp != nil && resp.Body != nil {
		_ = resp.Body.Close()
	}
	if err == nil {
		defer postRevokeConn.Close()
		_ = postRevokeConn.SetReadDeadline(time.Now().Add(2 * time.Second))
		_, _, readErr := postRevokeConn.ReadMessage()
		var ce *websocket.CloseError
		if !errors.As(readErr, &ce) || ce.Code != 4404 {
			t.Fatalf("post-revoke /v1/connect expected close 4404, got %v", readErr)
		}
	}
}

// TestE2E_5_PublicGardenSecretScan422PublishCSPCustomDomainDNSTXTAndUnpublish404 verifies:
//   - Secret injection in an approved Wiki page hard-blocks Public Garden build/publish
//     (ErrGardenBlocked / GARDEN_SECRET_SCAN_BLOCKED 422 contract) with 0 requests sent to server
//   - After cleaning the secret, one-click static build + publish to real companion-cloud serves
//     /g/{slug}/ with rendered HTML, strict Content-Security-Policy, and X-Content-Type-Options: nosniff
//   - Custom domain binding + real UDP DNS TXT verification succeeds and serves via Host: custom.example.com
//   - One-click unpublish causes both /g/{slug}/ and Host: custom.example.com to return HTTP 404.
func TestE2E_5_PublicGardenSecretScan422PublishCSPCustomDomainDNSTXTAndUnpublish404(t *testing.T) {
	ctx := context.Background()
	dnsServer := startLocalTXTDNSServer(t)
	cloudProc := startCompanionCloud(t, companionCloudOptions{
		Mode:            "cloud",
		DNSResolverAddr: dnsServer.Addr(),
	})
	proxy := newObservingProxy(t, cloudProc.baseURL)
	kid, pubB64 := cloudProc.fetchEntitlementKeys(t)

	// Mint a companion_pro voucher via CLI so Public Garden hosting + custom domain quotas are unlocked.
	proCodes := cloudProc.runRedeemCreate(t, companioncrypto.PlanCompanionPro, 30, 1, 1)

	svc := companionclient.NewService(companionclient.NewMemoryRepository(), newTestSecretBox(t, 0x51), companionclient.Options{
		EnvEntitlementPubKey:         kid + ":" + pubB64,
		AllowPrivateEndpointsForTest: true,
	})
	if _, err := svc.UpdateConfig(ctx, "ten_e2e", "acct_g", companionclient.UpdateConfigInput{
		EndpointURL: strPtr(proxy.URL()),
		Mode:        strPtr(companionclient.ModeOfficial),
	}); err != nil {
		t.Fatalf("UpdateConfig garden: %v", err)
	}
	if _, err := svc.Authenticate(ctx, "ten_e2e", "acct_g", companionclient.AuthInput{
		Action:   "register",
		Email:    "gardener-e2e@example.com",
		Password: "garden-password-1234",
	}); err != nil {
		t.Fatalf("Authenticate garden: %v", err)
	}
	eval, err := svc.RedeemEntitlement(ctx, "ten_e2e", "acct_g", proCodes[0], "")
	if err != nil || eval.State != companioncrypto.EntitlementStateActive || !eval.HasFeature(companioncrypto.FeatureCustomDomain) {
		t.Fatalf("RedeemEntitlement companion_pro = %+v, err = %v", eval, err)
	}

	// Verify the TeamHub HTTP 422 wire constant matches SECRET_SCAN_BLOCKED contract.
	if !strings.Contains(string(httpapi.CompanionSecretBlockedCodeGarden), "SECRET_SCAN_BLOCKED") {
		t.Fatalf("unexpected garden secret blocked wire code: %q", httpapi.CompanionSecretBlockedCodeGarden)
	}

	// 1) Inject a fake GitHub token into a publish-approved Wiki page -> MUST block before any network call.
	hitsBeforeSecretBlock := proxy.requests.Load()
	const fakeSecret = "ghp_abcdefghijklmnopqrstuvwxyz1234567890"
	_, err = svc.PublishGarden(ctx, "ten_e2e", "acct_g", companionclient.GardenPublishInput{
		Slug:        "e2e-garden",
		Title:       "E2E Knowledge Garden",
		Description: "Published from real integration test",
		Pages: []companionclient.GardenPageSource{
			{
				DocumentID:      "doc_leaked",
				PageKey:         "topics/architecture.md",
				Title:           "Architecture",
				Collection:      "topics",
				PublishApproved: true,
				Markdown:        "---\npublish: true\n---\n\n# Architecture\n\nLeaked token: " + fakeSecret + "\n",
			},
		},
	})
	var scanErr *companionclient.SecretScanError
	if !errors.Is(err, companionclient.ErrGardenBlocked) || !errors.As(err, &scanErr) || len(scanErr.Findings) == 0 {
		t.Fatalf("secret-injected PublishGarden err = %v, want *SecretScanError wrapping ErrGardenBlocked", err)
	}
	if strings.Contains(err.Error(), fakeSecret) {
		t.Fatal("secret scan error leaked raw secret value")
	}
	for _, f := range scanErr.Findings {
		if strings.Contains(f.MaskedLocation, fakeSecret) {
			t.Fatalf("secret finding leaked raw secret value: %+v", f)
		}
	}
	if proxy.requests.Load() != hitsBeforeSecretBlock {
		t.Fatalf("secret-blocked garden publish sent %d network requests, want 0", proxy.requests.Load()-hitsBeforeSecretBlock)
	}

	// 2) Clean secret, keep XSS probe & private contact page -> build & publish to real companion-cloud.
	pubRes, err := svc.PublishGarden(ctx, "ten_e2e", "acct_g", companionclient.GardenPublishInput{
		Slug:        "e2e-garden",
		Title:       "E2E Knowledge Garden",
		Description: "Clean sanitized static garden",
		Pages: []companionclient.GardenPageSource{
			{
				DocumentID:      "doc_private",
				PageKey:         "contacts/private-person.md",
				Title:           "Private Contact Should Not Publish",
				Collection:      "contacts",
				PublishApproved: true,
				Markdown:        "---\npublish: true\n---\nSecret contact address 123\n",
			},
			{
				DocumentID:      "doc_arch",
				PageKey:         "topics/architecture.md",
				Title:           "Architecture",
				Collection:      "topics",
				PublishApproved: true,
				Markdown:        "---\npublish: true\n---\n\n# Architecture\n\n<script>alert('xss')</script>\n\nZero-knowledge local-first design.\n",
			},
		},
	})
	if err != nil {
		t.Fatalf("clean PublishGarden: %v", err)
	}
	if pubRes.PageCount != 1 || !strings.Contains(pubRes.PublicURL, "/g/e2e-garden/") {
		t.Fatalf("unexpected PublishGarden result: %+v", pubRes)
	}

	// Verify /g/e2e-garden/ directly on real companion-cloud subprocess: HTML + strict CSP + nosniff.
	httpClient := &http.Client{Timeout: 5 * time.Second}
	respIndex, err := httpClient.Get(cloudProc.baseURL + "/g/e2e-garden/")
	if err != nil {
		t.Fatalf("GET /g/e2e-garden/: %v", err)
	}
	indexBodyBytes, _ := io.ReadAll(respIndex.Body)
	_ = respIndex.Body.Close()
	indexBody := string(indexBodyBytes)
	if respIndex.StatusCode != http.StatusOK {
		t.Fatalf("GET /g/e2e-garden/ status = %d, want 200", respIndex.StatusCode)
	}
	if !strings.Contains(indexBody, "E2E Knowledge Garden") || !strings.Contains(indexBody, "Architecture") {
		t.Fatalf("garden index HTML missing expected content:\n%s", indexBody)
	}
	if strings.Contains(indexBody, "Private Contact") || strings.Contains(indexBody, "<script>alert") {
		t.Fatalf("garden index leaked private or script content:\n%s", indexBody)
	}
	cspHeader := respIndex.Header.Get("Content-Security-Policy")
	if !strings.Contains(cspHeader, "default-src 'none'") || !strings.Contains(cspHeader, "script-src 'none'") {
		t.Fatalf("garden CSP header not strict: %q", cspHeader)
	}
	if got := respIndex.Header.Get("X-Content-Type-Options"); got != "nosniff" {
		t.Fatalf("X-Content-Type-Options = %q, want nosniff", got)
	}
	if got := respIndex.Header.Get("X-Frame-Options"); got != "DENY" {
		t.Fatalf("X-Frame-Options = %q, want DENY", got)
	}

	// Verify rendered subpage also strips raw <script> and includes strict headers.
	respPage, err := httpClient.Get(cloudProc.baseURL + "/g/e2e-garden/pages/architecture.html")
	if err != nil {
		t.Fatalf("GET /g/e2e-garden/pages/architecture.html: %v", err)
	}
	pageBodyBytes, _ := io.ReadAll(respPage.Body)
	_ = respPage.Body.Close()
	if respPage.StatusCode != http.StatusOK || !strings.Contains(string(pageBodyBytes), "Zero-knowledge local-first design.") || strings.Contains(string(pageBodyBytes), "<script>alert") {
		t.Fatalf("unexpected rendered page: status=%d body=%s", respPage.StatusCode, string(pageBodyBytes))
	}

	// 3) Bind custom domain custom.example.com and verify via real UDP DNS TXT resolver.
	bindRes, err := svc.BindGardenCustomDomain(ctx, "ten_e2e", "acct_g", "e2e-garden", "custom.example.com", false)
	if err != nil {
		t.Fatalf("BindGardenCustomDomain bind: %v", err)
	}
	if bindRes.Domain != "custom.example.com" || bindRes.Status != "pending" || !strings.HasPrefix(bindRes.VerificationToken, "linger-garden-verify=") {
		t.Fatalf("unexpected custom domain bind result: %+v", bindRes)
	}
	txtHost := bindRes.TXTRecordHost
	if txtHost == "" {
		txtHost = "_linger-garden.custom.example.com"
	}

	// Verifying BEFORE TXT record exists must fail.
	if _, err := svc.BindGardenCustomDomain(ctx, "ten_e2e", "acct_g", "e2e-garden", "custom.example.com", true); err == nil {
		t.Fatal("expected custom domain verification to fail before DNS TXT record is published")
	}

	// Publish real TXT record on our local UDP DNS server and verify.
	dnsServer.SetTXT(txtHost, bindRes.VerificationToken)
	verifyRes, err := svc.BindGardenCustomDomain(ctx, "ten_e2e", "acct_g", "e2e-garden", "custom.example.com", true)
	if err != nil {
		t.Fatalf("BindGardenCustomDomain verify with real DNS TXT: %v", err)
	}
	if verifyRes.Status != "verified" {
		t.Fatalf("custom domain verify status = %q, want verified", verifyRes.Status)
	}
	if dnsServer.queries.Load() == 0 {
		t.Fatal("expected real UDP DNS TXT queries to reach local DNS responder")
	}

	// Access real companion-cloud with Host: custom.example.com -> returns published garden HTML + strict headers.
	customReq, err := http.NewRequestWithContext(ctx, http.MethodGet, cloudProc.baseURL+"/", nil)
	if err != nil {
		t.Fatalf("new custom domain request: %v", err)
	}
	customReq.Host = "custom.example.com"
	customResp, err := httpClient.Do(customReq)
	if err != nil {
		t.Fatalf("GET / Host: custom.example.com: %v", err)
	}
	customBodyBytes, _ := io.ReadAll(customResp.Body)
	_ = customResp.Body.Close()
	if customResp.StatusCode != http.StatusOK || !strings.Contains(string(customBodyBytes), "E2E Knowledge Garden") {
		t.Fatalf("custom domain GET / failed: status=%d body=%s", customResp.StatusCode, string(customBodyBytes))
	}
	if customResp.Header.Get("X-Content-Type-Options") != "nosniff" || !strings.Contains(customResp.Header.Get("Content-Security-Policy"), "script-src 'none'") {
		t.Fatalf("custom domain missing security headers: csp=%q nosniff=%q", customResp.Header.Get("Content-Security-Policy"), customResp.Header.Get("X-Content-Type-Options"))
	}

	// 4) One-click unpublish -> both /g/e2e-garden/ and Host: custom.example.com must return HTTP 404.
	if err := svc.UnpublishGarden(ctx, "ten_e2e", "acct_g", "e2e-garden"); err != nil {
		t.Fatalf("UnpublishGarden: %v", err)
	}
	afterSlugResp, err := httpClient.Get(cloudProc.baseURL + "/g/e2e-garden/")
	if err != nil {
		t.Fatalf("GET /g/e2e-garden/ after unpublish: %v", err)
	}
	_ = afterSlugResp.Body.Close()
	if afterSlugResp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /g/e2e-garden/ after unpublish status = %d, want 404", afterSlugResp.StatusCode)
	}

	afterCustomReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, cloudProc.baseURL+"/", nil)
	afterCustomReq.Host = "custom.example.com"
	afterCustomResp, err := httpClient.Do(afterCustomReq)
	if err != nil {
		t.Fatalf("GET / Host: custom.example.com after unpublish: %v", err)
	}
	_ = afterCustomResp.Body.Close()
	if afterCustomResp.StatusCode != http.StatusNotFound {
		t.Fatalf("Host: custom.example.com after unpublish status = %d, want 404", afterCustomResp.StatusCode)
	}
}

// TestE2E_6_AirGappedZeroByteHardBlockAndNetworkActivityAudit verifies:
//   - Enabling Air-Gapped mode immediately disconnects active Relay links (SetRelays(nil))
//   - Outbound Sync, Garden publish/unpublish/custom-domain, Relay refresh, and Entitlement
//     refresh/redeem are all rejected with ErrAirGapped
//   - The real companion-cloud server receives strictly 0 new HTTP requests
//   - networkactivity.Ledger records every blocked attempt with state="blocked", boundary="blocked",
//     sent=0, received=0.
func TestE2E_6_AirGappedZeroByteHardBlockAndNetworkActivityAudit(t *testing.T) {
	ctx := context.Background()
	cloudProc := startCompanionCloud(t, companionCloudOptions{Mode: "self-hosted"})
	proxy := newObservingProxy(t, cloudProc.baseURL)
	kid, pubB64 := cloudProc.fetchEntitlementKeys(t)

	ledger := &networkactivity.Ledger{}
	disk := newDiskSyncAdapter(t, "airgap-workspace")
	disk.writeFile(t, "wiki/topics/local-only.md", "# Local Note\nStays strictly on device.\n")

	svc := companionclient.NewService(companionclient.NewMemoryRepository(), newTestSecretBox(t, 0x61), companionclient.Options{
		ActivityLedger:               ledger,
		Adapters:                     []companionclient.SyncSourceAdapter{disk},
		AllowPrivateEndpointsForTest: true,
	})
	scopedCtx := ledger.WithScope(ctx, networkactivity.Scope{Owner: "acct_airgap"}, nil)

	// Connect online first and establish a real Relay link to companion-cloud.
	if _, err := svc.UpdateConfig(scopedCtx, "ten_e2e", "acct_airgap", companionclient.UpdateConfigInput{
		EndpointURL:                strPtr(proxy.URL()),
		Mode:                       strPtr(companionclient.ModeSelfHosted),
		SyncEnabled:                boolPtr(true),
		RelayEnabled:               boolPtr(true),
		CustomEntitlementPublicKey: strPtr(kid + ":" + pubB64),
	}); err != nil {
		t.Fatalf("UpdateConfig initial online: %v", err)
	}
	if _, err := svc.Authenticate(scopedCtx, "ten_e2e", "acct_airgap", companionclient.AuthInput{
		Action:   "register",
		Email:    "airgap-e2e@example.com",
		Password: "airgap-password-1234",
	}); err != nil {
		t.Fatalf("Authenticate initial online: %v", err)
	}
	if _, err := svc.SetupRecoveryPhrase(scopedCtx, "ten_e2e", "acct_airgap", companionclient.RecoveryPhraseInput{Action: "generate"}); err != nil {
		t.Fatalf("SetupRecoveryPhrase: %v", err)
	}
	relayView, err := svc.RelayStatus(scopedCtx, "ten_e2e", "acct_airgap", true)
	if err != nil || relayView.RelayURL == "" || relayView.StaticPublicKey == "" {
		t.Fatalf("RelayStatus initial refresh = %+v, err = %v", relayView, err)
	}
	// The harness advertises a public wss:// Relay URL to exercise production validation,
	// while the in-process server remains a plain ws:// loopback endpoint for actual dialing.
	if relayView.RelayURL != "wss://relay.companion.example" {
		t.Fatalf("RelayStatus advertised relay URL = %q, want test public wss:// URL", relayView.RelayURL)
	}

	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		t.Fatalf("rand gateway key: %v", err)
	}
	gwKey, err := mobilegateway.NewStaticKey(secret)
	if err != nil {
		t.Fatalf("NewStaticKey: %v", err)
	}
	gw := mobilegateway.New(mobilegateway.Config{
		Key:            gwKey,
		ComputerName:   "AirGap-Mac",
		ActivityLedger: ledger,
		AirGapped: func() bool {
			return svc.IsAirGapped(context.Background(), "ten_e2e", "acct_airgap")
		},
	}, http.NotFoundHandler(), newRevocablePhoneStore(nil), slog.New(slog.NewTextHandler(io.Discard, nil)))

	gwCtx, gwCancel := context.WithCancel(ctx)
	gwDone := make(chan struct{})
	go func() {
		defer close(gwDone)
		gw.Run(gwCtx)
	}()
	t.Cleanup(func() {
		gwCancel()
		<-gwDone
	})

	gw.SetRelays([]mobilegateway.Relay{{
		ID:              "relay_companion",
		URL:             cloudProc.wsURL,
		Label:           "Companion Cloud Relay",
		StaticPublicKey: relayView.StaticPublicKey,
	}})
	waitUntil(t, 5*time.Second, "initial RelayConnected before Air-Gapped", func() bool {
		return gw.RelayConnected(cloudProc.wsURL)
	})

	// Clear ledger & snapshot server request count immediately before enabling Air-Gapped mode.
	ledger.Clear("acct_airgap")
	hitsBeforeAirGap := proxy.requests.Load()

	// Enable Air-Gapped flight mode and apply TeamHub's relay sync cutoff (SetAirGapped(true) + SetRelays(nil)).
	status, err := svc.UpdateConfig(scopedCtx, "ten_e2e", "acct_airgap", companionclient.UpdateConfigInput{
		AirGapped: boolPtr(true),
	})
	if err != nil {
		t.Fatalf("enable Air-Gapped config: %v", err)
	}
	if !status.AirGapped || status.RelayEnabled {
		t.Fatalf("expected AirGapped=true, RelayEnabled=false; got %+v", status)
	}
	gw.SetAirGapped(true)
	gw.SetRelays(nil)

	// Assert Relay immediately disconnected both locally and on the real companion-cloud process.
	if len(gw.Relays()) != 0 || !gw.IsAirGapped() {
		t.Fatalf("gateway did not clear relays in Air-Gapped mode: relays=%+v airGapped=%v", gw.Relays(), gw.IsAirGapped())
	}
	waitUntil(t, 3*time.Second, "gateway RelayConnected false under Air-Gapped", func() bool {
		return !gw.RelayConnected(cloudProc.wsURL)
	})
	if activeRelays, err := svc.ActiveRelayNodes(scopedCtx); err != nil || len(activeRelays) != 0 {
		t.Fatalf("ActiveRelayNodes under Air-Gapped = %+v, %v; want empty", activeRelays, err)
	}
	// Verify real companion-cloud observes the host as offline (4404) after disconnect.
	waitUntil(t, 3*time.Second, "companion-cloud reports host offline after Air-Gapped SetRelays(nil)", func() bool {
		conn, resp, err := websocket.DefaultDialer.Dial(cloudProc.wsURL+"/v1/connect/"+gw.HostID(), nil)
		if resp != nil && resp.Body != nil {
			_ = resp.Body.Close()
		}
		if err != nil {
			return false
		}
		defer conn.Close()
		_ = conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		_, _, readErr := conn.ReadMessage()
		var ce *websocket.CloseError
		return errors.As(readErr, &ce) && ce.Code == 4404
	})

	// Attempt every outbound Companion operation while Air-Gapped -> all must be rejected with ErrAirGapped.
	if _, err := svc.Sync(scopedCtx, "ten_e2e", "acct_airgap"); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("Sync under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.PublishGarden(scopedCtx, "ten_e2e", "acct_airgap", companionclient.GardenPublishInput{
		Slug:  "airgap-garden",
		Title: "Airgap Garden",
		Pages: []companionclient.GardenPageSource{
			{PageKey: "topics/local-only.md", Title: "Local", Collection: "topics", PublishApproved: true, Markdown: "# Local"},
		},
	}); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("hosted PublishGarden under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.RelayStatus(scopedCtx, "ten_e2e", "acct_airgap", true); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("RelayStatus refresh under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if err := svc.UnpublishGarden(scopedCtx, "ten_e2e", "acct_airgap", "airgap-garden"); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("UnpublishGarden under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.BindGardenCustomDomain(scopedCtx, "ten_e2e", "acct_airgap", "airgap-garden", "offline.example.com", false); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("BindGardenCustomDomain under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.Entitlement(scopedCtx, "ten_e2e", "acct_airgap", true); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("Entitlement refresh under Air-Gapped err = %v, want ErrAirGapped", err)
	}
	if _, err := svc.RedeemEntitlement(scopedCtx, "ten_e2e", "acct_airgap", "LGRX-TEST-0000-0000", ""); !errors.Is(err, companionclient.ErrAirGapped) {
		t.Fatalf("RedeemEntitlement under Air-Gapped err = %v, want ErrAirGapped", err)
	}

	// Local-only static Garden export remains 100% functional offline with 0 network calls.
	localExport, err := svc.PublishGarden(scopedCtx, "ten_e2e", "acct_airgap", companionclient.GardenPublishInput{
		Slug:      "offline-export",
		Title:     "Offline Export",
		LocalOnly: true,
		Pages: []companionclient.GardenPageSource{
			{PageKey: "topics/local-only.md", Title: "Local", Collection: "topics", PublishApproved: true, Markdown: "# Local"},
		},
	})
	if err != nil || !localExport.LocalOnly || localExport.PageCount != 1 {
		t.Fatalf("offline local-only Garden export failed under Air-Gapped: %+v, err = %v", localExport, err)
	}

	// Hard assert strictly ZERO new HTTP requests reached the companion-cloud server after Air-Gapped enabled.
	if got := proxy.requests.Load(); got != hitsBeforeAirGap {
		t.Fatalf("companion-cloud received %d new requests while Air-Gapped, want 0", got-hitsBeforeAirGap)
	}

	// Hard assert networkactivity.Ledger accurately recorded blocked 0-byte events for sync, garden, and relay.
	events := ledger.Snapshot("acct_airgap")
	if len(events) < 7 {
		t.Fatalf("expected >= 7 blocked networkactivity events, got %d: %+v", len(events), events)
	}
	seenSources := map[string]bool{}
	for _, ev := range events {
		if ev.State != "blocked" || ev.Boundary != "blocked" || ev.Sent != 0 || ev.Received != 0 {
			t.Fatalf("unexpected non-blocked or non-zero-byte ledger event under Air-Gapped: %+v", ev)
		}
		seenSources[ev.Source] = true
	}
	for _, requiredSource := range []string{networkactivity.SourceSync, networkactivity.SourceGarden, networkactivity.SourceRelay} {
		if !seenSources[requiredSource] {
			t.Fatalf("networkactivity ledger missing blocked event for source=%q; got sources=%v", requiredSource, seenSources)
		}
	}
}
