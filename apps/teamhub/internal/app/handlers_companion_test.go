package app

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companionclient"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/companioncrypto"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/document"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilerelay"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func companionGinContext(method, targetURL, body string, extraParams ...gin.Param) (*gin.Context, *httptest.ResponseRecorder) {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	params := gin.Params{{Key: "tenantId", Value: "tenant_1"}}
	params = append(params, extraParams...)
	c.Params = params
	c.Set("request_id", "req_companion_test")
	c.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_1",
			HumanTenantID: "tenant_1",
		},
	})
	c.Request = httptest.NewRequest(method, targetURL, strings.NewReader(body))
	c.Request.Header.Set("Content-Type", "application/json")
	return c, rec
}

func newTestCompanionApp(t *testing.T, opts companionclient.Options) (*App, *companionclient.MemoryRepository) {
	t.Helper()
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x33}, 32)))
	if err != nil {
		t.Fatal(err)
	}
	repo := companionclient.NewMemoryRepository()
	secret := make([]byte, 32)
	_, _ = rand.Read(secret)
	gwKey, err := mobilegateway.NewStaticKey(secret)
	if err != nil {
		t.Fatal(err)
	}

	a := &App{}
	opts.ActivityLedger = &a.activity.ledger
	if opts.DeriveWrappingKeyForTest == nil {
		opts.DeriveWrappingKeyForTest = func(mnemonic string, salt []byte) ([]byte, error) {
			return companioncrypto.DeriveWrappingKeyWithParams(mnemonic, salt, 1, 1024, 1)
		}
	}
	a.companion = companionclient.NewService(repo, box, opts)
	a.mobileGateway = mobilegateway.New(mobilegateway.Config{
		Key:            gwKey,
		ComputerName:   "test-mac",
		ActivityLedger: &a.activity.ledger,
		AirGapped: func() bool {
			return a.isCompanionAirGapped(context.Background())
		},
	}, http.NotFoundHandler(), nil, nil)
	return a, repo
}

func TestCompanionHandlersGardenSecret422LocalExportAndOfflineEntitlement(t *testing.T) {
	t.Parallel()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	cleanMD := "---\npublish: true\n---\n\n# Public Architecture\n\nLocal-first design.\n"
	secretMD := "---\npublish: true\n---\n\n# Broken Page\n\nToken: ghp_abcdefghijklmnopqrstuvwxyz1234567890\n"

	syncStore := &stubWikiSyncStore{
		wiki: document.PersonalWiki{TenantID: "tenant_1", OwnerActorID: "actor_1"},
		revision: document.WikiDocumentRevision{
			ID:          "rev_1",
			PublishedAt: now,
			Pages: []document.WikiDocumentPage{
				{PageKey: "topics/arch.md", DocumentID: "doc_arch", DocumentVersionID: "v_arch", SHA256: shaHex(cleanMD)},
				{PageKey: "topics/secret.md", DocumentID: "doc_secret", DocumentVersionID: "v_secret", SHA256: shaHex(secretMD)},
			},
		},
		bodies: map[string]string{
			"doc_arch:v_arch":     cleanMD,
			"doc_secret:v_secret": secretMD,
		},
	}

	a, _ := newTestCompanionApp(t, companionclient.Options{
		Clock:                  func() time.Time { return now },
		ExtraEntitlementPubKey: map[string][]byte{"test-kid": pub},
	})
	a.wikiSyncStoreOverride = syncStore
	a.wikiGardenStoreOverride = newMemoryWikiGardenStore()

	// 1. Default status is local_only + free with local_features_free=true.
	cStatus, recStatus := companionGinContext(http.MethodGet, "/v0/tenants/tenant_1/companion/status", "")
	a.getCompanionStatus(cStatus)
	if recStatus.Code != http.StatusOK {
		t.Fatalf("GET status = %d %s", recStatus.Code, recStatus.Body.String())
	}
	var statusResp httpapi.CompanionStatusResponse
	if err := json.Unmarshal(recStatus.Body.Bytes(), &statusResp); err != nil {
		t.Fatal(err)
	}
	if statusResp.Mode != httpapi.CompanionModeLocalOnly || statusResp.EndpointUrl != "" ||
		statusResp.Entitlement.State != httpapi.CompanionEntitlementStateFree || !statusResp.Entitlement.LocalFeaturesFree {
		t.Fatalf("unexpected default status: %+v", statusResp)
	}

	// 2. Public Garden publish with secret-bearing page returns HTTP 422 without leaking the raw token!
	c422, rec422 := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/gardens/publish",
		`{"slug":"demo-garden","title":"Demo","local_only":true,"page_keys":["topics/secret.md"]}`)
	a.publishCompanionGarden(c422)
	if rec422.Code != http.StatusUnprocessableEntity {
		t.Fatalf("secret garden publish = %d %s, want 422", rec422.Code, rec422.Body.String())
	}
	if strings.Contains(rec422.Body.String(), "ghp_abcdefghijklmnopqrstuvwxyz1234567890") {
		t.Fatal("422 blocked response leaked raw secret token!")
	}
	var blocked httpapi.CompanionSecretBlockedResponse
	if err := json.Unmarshal(rec422.Body.Bytes(), &blocked); err != nil {
		t.Fatal(err)
	}
	if blocked.Code != httpapi.CompanionSecretBlockedCodeGarden || len(blocked.Findings) == 0 {
		t.Fatalf("unexpected 422 payload: %+v", blocked)
	}

	// 3. Clean local_only static Garden export succeeds with HTTP 200 and strict CSP + base64 files.
	cLocal, recLocal := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/gardens/publish",
		`{"slug":"demo-garden","title":"Demo","local_only":true,"page_keys":["topics/arch.md"]}`)
	a.publishCompanionGarden(cLocal)
	if recLocal.Code != http.StatusOK {
		t.Fatalf("clean local garden publish = %d %s", recLocal.Code, recLocal.Body.String())
	}
	var pubResp httpapi.PublishCompanionGardenResponse
	if err := json.Unmarshal(recLocal.Body.Bytes(), &pubResp); err != nil {
		t.Fatal(err)
	}
	if !pubResp.LocalOnly || pubResp.PageCount != 1 || !strings.Contains(pubResp.CspPolicy, "default-src 'none'") || len(pubResp.Files) == 0 {
		t.Fatalf("unexpected local publish response: %+v", pubResp)
	}

	// 4. Offline Ed25519 LGRENT1 token activation via /entitlement/redeem & /entitlement.
	signedToken, err := companioncrypto.SignEntitlement(companioncrypto.EntitlementClaims{
		Version:    1,
		KeyID:      "test-kid",
		Issuer:     "lingerx",
		Subject:    "acct_1",
		Plan:       companioncrypto.PlanCompanionPro,
		Features:   []string{companioncrypto.FeatureE2EESync, companioncrypto.FeatureZeroConfigRelay, companioncrypto.FeaturePublicGardenHost},
		Quotas:     companioncrypto.EntitlementQuotas{SyncStorageBytes: 5 << 30, MaxDevices: 5, MaxGardens: 3, SnapshotRetentionDays: 30},
		IssuedAt:   now.Add(-time.Hour).Unix(),
		ExpiresAt:  now.Add(24 * time.Hour).Unix(),
		GraceUntil: now.Add(72 * time.Hour).Unix(),
		TokenID:    "jti_handler_1",
	}, priv)
	if err != nil {
		t.Fatal(err)
	}
	bodyJSON, _ := json.Marshal(map[string]string{"token": signedToken})
	cRedeem, recRedeem := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/entitlement/redeem", string(bodyJSON))
	a.redeemCompanionEntitlementCode(cRedeem)
	if recRedeem.Code != http.StatusOK {
		t.Fatalf("redeem offline token = %d %s", recRedeem.Code, recRedeem.Body.String())
	}
	var entResp httpapi.CompanionEntitlementResponse
	if err := json.Unmarshal(recRedeem.Body.Bytes(), &entResp); err != nil {
		t.Fatal(err)
	}
	if entResp.State != httpapi.CompanionEntitlementStateActive || entResp.Plan != httpapi.CompanionEntitlementPlanCompanionPro {
		t.Fatalf("unexpected redeemed entitlement: %+v", entResp)
	}
}

type testMobileRelayStore struct {
	*mobilerelay.Service
	enabled bool
	nodes   []mobilerelay.Node
	listErr error
}

func (s *testMobileRelayStore) Enabled(context.Context) (bool, error) { return s.enabled, nil }
func (s *testMobileRelayStore) SetAllEnabled(_ context.Context, enabled bool) (bool, error) {
	s.enabled = enabled
	return enabled, nil
}
func (s *testMobileRelayStore) List(context.Context) ([]mobilerelay.Node, error) {
	return s.nodes, s.listErr
}

func TestMobileRelayGateWithoutCompanion(t *testing.T) {
	t.Parallel()
	a, _ := newTestCompanionApp(t, companionclient.Options{})
	settings := &testMobileRelayStore{}
	a.mobileRelays = settings
	for _, enabled := range []bool{true, false} {
		body, _ := json.Marshal(map[string]bool{"enabled": enabled})
		c, rec := companionGinContext(http.MethodPatch, "/v0/mobile/relays", string(body))
		a.updateMobileRelays(c)
		var response httpapi.MobileRelayNodeList
		if rec.Code != http.StatusOK || json.Unmarshal(rec.Body.Bytes(), &response) != nil ||
			response.Enabled == nil || *response.Enabled != enabled || response.LinksOff || response.Items == nil || len(response.Items) != 0 || len(a.mobileGateway.Relays()) != 0 {
			t.Fatalf("empty deployment response: %d %s", rec.Code, rec.Body)
		}
	}
	// Refuse the old built-in before DNS, store uniqueness or network activity.
	c, rec := companionGinContext(http.MethodPost, "/v0/mobile/relays", `{"url":"wss://120.26.232.218:7787"}`)
	a.createMobileRelayNode(c)
	if rec.Code != http.StatusBadRequest || !strings.Contains(rec.Body.String(), "INVALID_RELAY_URL") {
		t.Fatalf("retired node creation: %d %s", rec.Code, rec.Body)
	}
}

func TestMobileRelayGateAfterAirGap(t *testing.T) {
	t.Parallel()
	blocked := true
	a, _ := newTestCompanionApp(t, companionclient.Options{ExternalAirGapChecker: func(context.Context, string, string) bool { return blocked }})
	a.logger = slog.Default()
	settings := &testMobileRelayStore{}
	a.mobileRelays = settings
	for _, name := range []string{"disabled", "list error"} {
		t.Run(name, func(t *testing.T) {
			settings.enabled = name == "list error"
			settings.listErr = errors.New("unavailable")
			blocked = true
			a.syncMobileRelays(t.Context())
			if !a.mobileGateway.IsAirGapped() {
				t.Fatal("gateway did not enter flight mode")
			}
			blocked = false
			a.syncMobileRelays(t.Context())
			if a.mobileGateway.IsAirGapped() || len(a.mobileGateway.Relays()) != 0 {
				t.Fatal("leaving flight mode must clear the global flag while keeping links off")
			}
		})
	}
}

func TestCompanionHandlersRelayInjectionAndAirGappedCutoff(t *testing.T) {
	t.Parallel()
	pub, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	identity := base64.RawURLEncoding.EncodeToString(pub)
	var cloudHits atomic.Int32
	cloudSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cloudHits.Add(1)
		switch r.URL.Path {
		case "/v1/auth/login":
			_ = json.NewEncoder(w).Encode(companionclient.CloudAuthResponse{Token: "sess_tok", UserID: "usr_1"})
		case "/v1/relay/info":
			_ = json.NewEncoder(w).Encode(companionclient.CloudRelayInfo{
				RelayURL:        "wss://relay.selfhosted.example",
				StaticPublicKey: identity,
				SPKIPins:        []string{"pin_one", "pin_two"},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer cloudSrv.Close()

	a, _ := newTestCompanionApp(t, companionclient.Options{AllowPrivateEndpointsForTest: true})

	settings := &testMobileRelayStore{enabled: true}
	a.mobileRelays = settings

	// Configure Companion Cloud + enable Companion Relay.
	cfgBody, _ := json.Marshal(map[string]any{
		"endpoint_url":  cloudSrv.URL,
		"mode":          "self_hosted",
		"relay_enabled": true,
	})
	cCfg, recCfg := companionGinContext(http.MethodPatch, "/v0/tenants/tenant_1/companion/config", string(cfgBody))
	a.updateCompanionConfig(cCfg)
	if recCfg.Code != http.StatusOK {
		t.Fatalf("PATCH config = %d %s", recCfg.Code, recCfg.Body.String())
	}

	cAuth, recAuth := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/auth",
		`{"action":"login","email":"owner@example.com","password":"password1234"}`)
	a.authenticateCompanionCloud(cAuth)
	if recAuth.Code != http.StatusOK {
		t.Fatalf("POST auth = %d %s", recAuth.Code, recAuth.Body.String())
	}

	// Refresh Relay info -> injects Companion Relay with StaticPublicKey & SPKIPins into mobileGateway.
	cRelay, recRelay := companionGinContext(http.MethodGet, "/v0/tenants/tenant_1/companion/relay?refresh=true", "")
	a.getCompanionRelayStatus(cRelay)
	if recRelay.Code != http.StatusOK {
		t.Fatalf("GET relay?refresh=true = %d %s", recRelay.Code, recRelay.Body.String())
	}
	relays := a.mobileGateway.Relays()
	if len(relays) != 1 || relays[0].URL != "wss://relay.selfhosted.example" ||
		relays[0].StaticPublicKey != identity || len(relays[0].SPKIPins) != 2 {
		t.Fatalf("mobileGateway.Relays() = %+v, want injected Companion Relay with pins & static key", relays)
	}

	// The deployment switch must work without any custom nodes.
	toggle := func(enabled bool, want int) {
		t.Helper()
		body, _ := json.Marshal(map[string]bool{"enabled": enabled})
		c, rec := companionGinContext(http.MethodPatch, "/v0/mobile/relays", string(body))
		a.updateMobileRelays(c)
		if rec.Code != http.StatusOK || settings.enabled != enabled || len(a.mobileGateway.Relays()) != want {
			t.Fatalf("master %t, status %d, expected %d active routes", enabled, rec.Code, want)
		}
	}
	toggle(false, 0)
	toggle(true, 1)
	settings.nodes = []mobilerelay.Node{{ID: "relay_mine", URL: "wss://Relay.SelfHosted.Example:443", Enabled: false}}
	toggle(true, 0)
	toggle(false, 0)
	if settings.nodes[0].Enabled {
		t.Fatal("changed disabled custom node")
	}
	settings.nodes[0].Enabled = true
	toggle(true, 1)
	if got := a.mobileGateway.Relays()[0]; got.StaticPublicKey != identity || !got.PublicOnly {
		t.Fatal("custom duplicate replaced pinned Companion route")
	}
	settings.nodes = nil
	toggle(true, 1)

	// Enable Air-Gapped mode -> immediately disconnects all relays (SetRelays(nil)) and blocks subsequent sync with 403 + 0B egress.
	hitsBeforeAirGap := cloudHits.Load()
	cAir, recAir := companionGinContext(http.MethodPatch, "/v0/tenants/tenant_1/companion/config", `{"air_gapped":true}`)
	a.updateCompanionConfig(cAir)
	if recAir.Code != http.StatusOK {
		t.Fatalf("PATCH air_gapped=true = %d %s", recAir.Code, recAir.Body.String())
	}
	if len(a.mobileGateway.Relays()) != 0 {
		t.Fatalf("air_gapped=true did not clear mobileGateway relays: relays=%+v", a.mobileGateway.Relays())
	}
	if a.mobileGateway.IsAirGapped() {
		t.Fatal("personal air_gapped=true must not globally air-gap mobileGateway for other users")
	}
	// Another user in the same tenant remains unaffected by acct_1's personal air_gapped=true.
	cOther, recOther := companionGinContext(http.MethodGet, "/v0/tenants/tenant_1/companion/status", "")
	cOther.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{
			AccountID:     "acct_2",
			HumanTenantID: "tenant_1",
		},
	})
	a.getCompanionStatus(cOther)
	if recOther.Code != http.StatusOK {
		t.Fatalf("GET status for acct_2 = %d %s", recOther.Code, recOther.Body.String())
	}
	var otherStatus httpapi.CompanionStatusResponse
	if err := json.Unmarshal(recOther.Body.Bytes(), &otherStatus); err != nil {
		t.Fatal(err)
	}
	if otherStatus.AirGapped {
		t.Fatalf("acct_1 personal air_gapped leaked to acct_2: %+v", otherStatus)
	}

	cSync, recSync := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/sync", "")
	a.triggerCompanionSync(cSync)
	if recSync.Code != http.StatusForbidden || !strings.Contains(recSync.Body.String(), "COMPANION_AIR_GAPPED") {
		t.Fatalf("POST sync in Air-Gapped = %d %s, want 403 COMPANION_AIR_GAPPED", recSync.Code, recSync.Body.String())
	}
	if cloudHits.Load() != hitsBeforeAirGap {
		t.Fatalf("Companion Cloud received requests after Air-Gapped enabled: before=%d after=%d", hitsBeforeAirGap, cloudHits.Load())
	}
}

func TestCompanionRecoveryPhraseHandlerVaultIDAndErrorMapping(t *testing.T) {
	t.Parallel()
	a, repo := newTestCompanionApp(t, companionclient.Options{})

	validMnemonic, err := companioncrypto.GenerateMnemonic24()
	if err != nil {
		t.Fatalf("GenerateMnemonic24: %v", err)
	}

	// 1. Unlocking a missing vault_id maps ErrVaultNotFound -> HTTP 404 COMPANION_VAULT_NOT_FOUND.
	missingBody, _ := json.Marshal(map[string]string{
		"action":   "unlock",
		"mnemonic": validMnemonic,
		"vault_id": "cmpv_nonexistent",
	})
	c404, rec404 := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/recovery-phrase", string(missingBody))
	a.initializeCompanionRecoveryPhrase(c404)
	if rec404.Code != http.StatusNotFound || !strings.Contains(rec404.Body.String(), "COMPANION_VAULT_NOT_FOUND") {
		t.Fatalf("unlock missing vault = %d %s, want 404 COMPANION_VAULT_NOT_FOUND", rec404.Code, rec404.Body.String())
	}

	// 2. Generate offline recovery phrase, lock local vault, reject wrong mnemonic (400), then unlock with vault_id (200).
	cGen, recGen := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/recovery-phrase", `{"action":"generate"}`)
	a.initializeCompanionRecoveryPhrase(cGen)
	if recGen.Code != http.StatusOK {
		t.Fatalf("generate recovery phrase = %d %s", recGen.Code, recGen.Body.String())
	}
	var genResp httpapi.CompanionRecoveryPhraseResponse
	if err := json.Unmarshal(recGen.Body.Bytes(), &genResp); err != nil {
		t.Fatal(err)
	}
	if !genResp.Unlocked || genResp.Mnemonic == nil || *genResp.Mnemonic == "" || genResp.VaultId == "" {
		t.Fatalf("unexpected generate response: %+v", genResp)
	}

	st, found, err := repo.GetClientState(context.Background(), "tenant_1", "acct_1")
	if err != nil || !found {
		t.Fatalf("GetClientState: found=%v err=%v", found, err)
	}
	st.MasterKeySealed = nil
	if _, err := repo.UpsertClientState(context.Background(), st); err != nil {
		t.Fatalf("lock state: %v", err)
	}

	wrongMnemonic := "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"
	if wrongMnemonic == *genResp.Mnemonic {
		wrongMnemonic = "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote"
	}
	wrongBody, _ := json.Marshal(map[string]string{
		"action":   "unlock",
		"mnemonic": wrongMnemonic,
		"vault_id": genResp.VaultId,
	})
	cWrong, recWrong := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/recovery-phrase", string(wrongBody))
	a.initializeCompanionRecoveryPhrase(cWrong)
	if recWrong.Code != http.StatusBadRequest {
		t.Fatalf("unlock wrong mnemonic = %d %s, want 400", recWrong.Code, recWrong.Body.String())
	}

	okBody, _ := json.Marshal(map[string]string{
		"action":   "unlock",
		"mnemonic": *genResp.Mnemonic,
		"vault_id": genResp.VaultId,
	})
	cOK, recOK := companionGinContext(http.MethodPost, "/v0/tenants/tenant_1/companion/recovery-phrase", string(okBody))
	a.initializeCompanionRecoveryPhrase(cOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("unlock valid mnemonic with vault_id = %d %s", recOK.Code, recOK.Body.String())
	}
	var unlockResp httpapi.CompanionRecoveryPhraseResponse
	if err := json.Unmarshal(recOK.Body.Bytes(), &unlockResp); err != nil {
		t.Fatal(err)
	}
	if !unlockResp.Unlocked || unlockResp.VaultId != genResp.VaultId || unlockResp.VerifyTag != genResp.VerifyTag {
		t.Fatalf("unexpected unlock response: %+v (want vault=%s tag=%s)", unlockResp, genResp.VaultId, genResp.VerifyTag)
	}
}

func TestCompanionUpdateConfigEnterpriseAdminOnlyEndpointAndSSRFReject(t *testing.T) {
	t.Parallel()
	a, _ := newTestCompanionApp(t, companionclient.Options{})
	a.cfg.Enterprise.Mode = true
	a.enterprise = ent.New(ent.NewMemoryRepository(), ent.Config{Enterprise: a.cfg.Enterprise}, ent.Options{})

	// 1. Enterprise RoleMember cannot set a custom Companion endpoint_url (403 FORBIDDEN).
	cMember, recMember := companionGinContext(http.MethodPatch, "/v0/tenants/tenant_1/companion/config",
		`{"endpoint_url":"https://companion.example.com","mode":"self_hosted"}`)
	cMember.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{AccountID: "acct_member", HumanTenantID: "tenant_1"},
		OrgID:   "org_1",
		OrgRole: ent.RoleMember,
	})
	a.updateCompanionConfig(cMember)
	if recMember.Code != http.StatusForbidden {
		t.Fatalf("enterprise RoleMember PATCH endpoint_url = %d %s, want 403", recMember.Code, recMember.Body.String())
	}

	// 2. Enterprise RoleMember CAN still toggle personal air_gapped=true without touching endpoint_url.
	cMemberAir, recMemberAir := companionGinContext(http.MethodPatch, "/v0/tenants/tenant_1/companion/config",
		`{"air_gapped":true}`)
	cMemberAir.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{AccountID: "acct_member", HumanTenantID: "tenant_1"},
		OrgID:   "org_1",
		OrgRole: ent.RoleMember,
	})
	a.updateCompanionConfig(cMemberAir)
	if recMemberAir.Code != http.StatusOK {
		t.Fatalf("enterprise RoleMember PATCH air_gapped = %d %s, want 200", recMemberAir.Code, recMemberAir.Body.String())
	}

	// 3. Enterprise RoleOwner still cannot set an SSRF endpoint (IMDS or loopback -> 400).
	for _, badEndpoint := range []string{"http://169.254.169.254", "http://127.0.0.1:8080"} {
		body, _ := json.Marshal(map[string]any{"endpoint_url": badEndpoint, "mode": "self_hosted"})
		cOwner, recOwner := companionGinContext(http.MethodPatch, "/v0/tenants/tenant_1/companion/config", string(body))
		cOwner.Set(principalKey, principal{
			Session: store.GetActiveSessionRow{AccountID: "acct_owner", HumanTenantID: "tenant_1"},
			OrgID:   "org_1",
			OrgRole: ent.RoleOwner,
		})
		a.updateCompanionConfig(cOwner)
		if recOwner.Code != http.StatusBadRequest {
			t.Fatalf("enterprise RoleOwner PATCH SSRF %q = %d %s, want 400", badEndpoint, recOwner.Code, recOwner.Body.String())
		}
	}

	// 4. Enterprise RoleOwner can set a valid public HTTPS endpoint.
	cOwnerOK, recOwnerOK := companionGinContext(http.MethodPatch, "/v0/tenants/tenant_1/companion/config",
		`{"endpoint_url":"https://companion.example.com","mode":"self_hosted"}`)
	cOwnerOK.Set(principalKey, principal{
		Session: store.GetActiveSessionRow{AccountID: "acct_owner", HumanTenantID: "tenant_1"},
		OrgID:   "org_1",
		OrgRole: ent.RoleOwner,
	})
	a.updateCompanionConfig(cOwnerOK)
	if recOwnerOK.Code != http.StatusOK {
		t.Fatalf("enterprise RoleOwner PATCH public endpoint = %d %s, want 200", recOwnerOK.Code, recOwnerOK.Body.String())
	}
}
