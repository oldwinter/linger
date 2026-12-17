package app

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/config"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/audit"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/license"
	ent "github.com/simplexai-labs/linger/apps/teamhub/internal/enterprise/service"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/realtime"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/secretbox"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type enterpriseTestHarness struct {
	t          *testing.T
	app        *App
	engine     *gin.Engine
	repo       *ent.MemoryRepository
	svc        *ent.Service
	broker     *realtime.Broker
	now        *time.Time
	licPub     ed25519.PublicKey
	licPriv    ed25519.PrivateKey
	tenantID   string
	cookies    map[string]*http.Cookie
	digests    map[string][]byte
	memberIDs  map[string]string
	accountIDs map[string]string
	actorIDs   map[string]string
}

func newEnterpriseTestHarness(t *testing.T, enterpriseMode bool, strictAirgap bool) *enterpriseTestHarness {
	t.Helper()

	now := time.Date(2026, 6, 15, 10, 0, 0, 0, time.UTC)
	pub, priv, err := license.GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	rawKey := make([]byte, 32)
	for i := range rawKey {
		rawKey[i] = byte(i + 7)
	}
	box, err := secretbox.New(base64.StdEncoding.EncodeToString(rawKey))
	if err != nil {
		t.Fatalf("secretbox.New: %v", err)
	}

	cfg := config.Default()
	cfg.Enterprise.Mode = enterpriseMode
	cfg.Enterprise.StrictAirgap = strictAirgap
	cfg.Enterprise.LicensePublicKey = "matrix-k1=" + license.EncodePublicKey(pub)
	cfg.Enterprise.AuditRetentionDays = 365
	cfg.Enterprise.ClockRollbackThreshold = 24 * time.Hour

	repo := ent.NewMemoryRepository()
	clock := func() time.Time { return now.UTC() }
	repo.SetClock(clock)

	broker := realtime.NewBroker(32)
	application := &App{
		cfg:        cfg,
		logger:     slog.New(slog.DiscardHandler),
		broker:     broker,
		localAiLab: localailab.NewService(nil),
	}

	svc := ent.New(repo, ent.Config{
		Enterprise:         cfg.Enterprise,
		PublicWebURL:       "http://teamhub.local:8080",
		SessionTTL:         24 * time.Hour,
		SessionMaxLifetime: 7 * 24 * time.Hour,
	}, ent.Options{
		SecretBox: box,
		Revoker:   enterpriseSessionRevoker{app: application},
		Logger:    application.logger,
		Clock:     clock,
	})
	t.Cleanup(svc.Close)

	application.enterprise = svc
	if enterpriseMode {
		unreg := application.activity.ledger.RegisterSink(svc.HandleNetworkActivity)
		application.enterpriseActivityUnreg = unreg
		t.Cleanup(unreg)
	}
	application.sessionLoaderOverride = func(_ context.Context, digest []byte) (store.GetActiveSessionRow, error) {
		rec, ok := repo.GetActiveSession(digest)
		if !ok {
			return store.GetActiveSessionRow{}, pgx.ErrNoRows
		}
		return store.GetActiveSessionRow{
			ID:               rec.ID,
			AccountID:        rec.AccountID,
			Email:            rec.Email,
			AccountCreatedAt: pgtype.Timestamptz{Time: rec.AccountCreatedAt, Valid: true},
			HumanActorID:     rec.HumanActorID,
			HumanTenantID:    rec.HumanTenantID,
			HumanDisplayName: rec.HumanDisplayName,
			CreatedAt:        pgtype.Timestamptz{Time: rec.CreatedAt, Valid: true},
			ExpiresAt:        pgtype.Timestamptz{Time: rec.ExpiresAt, Valid: true},
		}, nil
	}

	h := &enterpriseTestHarness{
		t:          t,
		app:        application,
		engine:     application.routes(),
		repo:       repo,
		svc:        svc,
		broker:     broker,
		now:        &now,
		licPub:     pub,
		licPriv:    priv,
		tenantID:   "ten_ent_matrix",
		cookies:    map[string]*http.Cookie{},
		digests:    map[string][]byte{},
		memberIDs:  map[string]string{},
		accountIDs: map[string]string{},
		actorIDs:   map[string]string{},
	}
	if enterpriseMode {
		h.installLicense(25, 4, license.AllModules(), now.Add(30*24*time.Hour), 7)
	}
	return h
}

func (h *enterpriseTestHarness) signLicenseEnvelope(seatCap, maxNodes int, mods license.Modules, expiresAt time.Time, graceDays int) license.Envelope {
	h.t.Helper()
	env, _, err := license.SignPayload("matrix-k1", h.licPriv, license.Payload{
		Schema:            license.PayloadSchemaV1,
		LicenseID:         "lic-matrix-" + expiresAt.Format("20060102150405"),
		CustomerName:      "Acme Matrix Corp",
		CustomerOrgID:     "acme-matrix",
		Edition:           license.EditionEnterprise,
		SeatCap:           seatCap,
		MaxInferenceNodes: maxNodes,
		IssuedAt:          h.now.Add(-time.Hour),
		NotBefore:         h.now.Add(-time.Hour),
		ExpiresAt:         expiresAt,
		GracePeriodDays:   graceDays,
		Modules:           mods,
	})
	if err != nil {
		h.t.Fatalf("SignPayload: %v", err)
	}
	return env
}

func (h *enterpriseTestHarness) installLicense(seatCap, maxNodes int, mods license.Modules, expiresAt time.Time, graceDays int) {
	h.t.Helper()
	env := h.signLicenseEnvelope(seatCap, maxNodes, mods, expiresAt, graceDays)
	if _, err := h.svc.InstallLicense(context.Background(), h.tenantID, env, ent.AuditActor{AccountID: "acc_owner", Role: ent.RoleOwner}); err != nil {
		h.t.Fatalf("InstallLicense: %v", err)
	}
}

func (h *enterpriseTestHarness) seedUser(label, email, role string) {
	h.t.Helper()
	ctx := context.Background()
	accID := "acc_" + label
	actID := "act_" + label
	h.repo.SeedAccount(h.tenantID, accID, actID, email, strings.ToUpper(label))
	h.accountIDs[label] = accID
	h.actorIDs[label] = actID

	if h.app.cfg.Enterprise.Mode {
		if role == ent.RoleOwner {
			pm, err := h.svc.ResolvePrincipalMembership(ctx, h.tenantID, accID)
			if err != nil {
				h.t.Fatalf("seed owner membership: %v", err)
			}
			h.memberIDs[label] = pm.MemberID
		} else {
			inv, err := h.svc.CreateInvitation(ctx, h.tenantID, ent.CreateInvitationInput{
				Email: email,
				Role:  role,
			}, ent.AuditActor{AccountID: h.accountIDs["owner"], Role: ent.RoleOwner})
			if err != nil {
				h.t.Fatalf("create invite for %s: %v", label, err)
			}
			accRes, err := h.svc.AcceptInvitation(ctx, ent.AcceptInvitationInput{
				InviteToken: inv.InviteToken,
				DisplayName: strings.ToUpper(label),
			}, ent.AuditActor{AccountID: accID, Role: role})
			if err != nil {
				h.t.Fatalf("accept invite for %s: %v", label, err)
			}
			accID = accRes.Member.AccountID
			actID = accRes.Member.ActorID
			h.accountIDs[label] = accID
			h.actorIDs[label] = actID
			h.memberIDs[label] = accRes.Member.ID
		}
	}

	rawToken := make([]byte, 32)
	copy(rawToken, []byte("tok-"+label+"-01234567890123456789012345"))
	digest := tokenDigest(rawToken)
	h.repo.SeedSession(ent.MemorySessionRecord{
		ID:               "sess_" + label,
		AccountID:        accID,
		Email:            email,
		AccountCreatedAt: h.now.Add(-24 * time.Hour),
		HumanActorID:     actID,
		HumanTenantID:    h.tenantID,
		HumanDisplayName: strings.ToUpper(label),
		TokenHash:        digest,
		CreatedAt:        *h.now,
		ExpiresAt:        h.now.Add(12 * time.Hour),
	})
	h.digests[label] = digest
	h.cookies[label] = &http.Cookie{
		Name:  h.app.cfg.CookieName,
		Value: hex.EncodeToString(rawToken),
	}
}

func (h *enterpriseTestHarness) do(roleLabel, method, path string, body any, headers ...[2]string) *httptest.ResponseRecorder {
	h.t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			h.t.Fatalf("marshal body: %v", err)
		}
		reader = bytes.NewReader(raw)
	}
	req := httptest.NewRequest(method, path, reader)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if roleLabel != "" {
		if cookie, ok := h.cookies[roleLabel]; ok {
			req.AddCookie(cookie)
		}
	}
	for _, kv := range headers {
		req.Header.Set(kv[0], kv[1])
	}
	rec := httptest.NewRecorder()
	h.engine.ServeHTTP(rec, req)
	return rec
}

func TestEnterpriseFourRoleRBACMatrixAndAuditChain(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("secadmin", "secadmin@acme.local", ent.RoleSecurityAdmin)
	h.seedUser("member", "member@acme.local", ent.RoleMember)
	h.seedUser("auditor", "auditor@acme.local", ent.RoleAuditor)

	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	expectedDeniedCount := 0

	assertForbidden := func(name, role, method, path string, body any, extraHeaders ...[2]string) {
		t.Helper()
		rec := h.do(role, method, path, body, extraHeaders...)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("[%s] role=%s %s %s: status=%d body=%s, want 403", name, role, method, path, rec.Code, rec.Body.String())
		}
		expectedDeniedCount++
	}

	// 1. Owner-only endpoints: organization update & license install.
	if rec := h.do("owner", http.MethodPatch, base+"/organization", map[string]any{"display_name": "Acme Corp"}); rec.Code != http.StatusOK {
		t.Fatalf("owner patch org: status=%d body=%s", rec.Code, rec.Body.String())
	}
	for _, r := range []string{"secadmin", "member", "auditor"} {
		assertForbidden("patch_org", r, http.MethodPatch, base+"/organization", map[string]any{"display_name": "Hack"})
		assertForbidden("install_license", r, http.MethodPut, base+"/license", map[string]any{"envelope": map[string]any{}})
	}

	// 2. Members list & invitations.
	for _, r := range []string{"owner", "secadmin", "auditor"} {
		if rec := h.do(r, http.MethodGet, base+"/members", nil); rec.Code != http.StatusOK {
			t.Fatalf("%s list members: status=%d body=%s", r, rec.Code, rec.Body.String())
		}
	}
	assertForbidden("list_members", "member", http.MethodGet, base+"/members", nil)
	assertForbidden("create_invite", "member", http.MethodPost, base+"/members/invitations", map[string]any{"email": "x@acme.local", "role": "member"})
	assertForbidden("create_invite", "auditor", http.MethodPost, base+"/members/invitations", map[string]any{"email": "y@acme.local", "role": "member"})

	// 3. Security policy read vs write.
	for _, r := range []string{"owner", "secadmin", "member", "auditor"} {
		if rec := h.do(r, http.MethodGet, base+"/security-policy", nil); rec.Code != http.StatusOK {
			t.Fatalf("%s get security policy: status=%d body=%s", r, rec.Code, rec.Body.String())
		}
	}
	assertForbidden("update_policy", "member", http.MethodPut, base+"/security-policy", map[string]any{})
	assertForbidden("update_policy", "auditor", http.MethodPut, base+"/security-policy", map[string]any{})

	// 4. Audit events list, raw export, and compliance report export.
	for _, r := range []string{"owner", "secadmin", "auditor"} {
		if rec := h.do(r, http.MethodGet, base+"/audit-events", nil); rec.Code != http.StatusOK {
			t.Fatalf("%s list audit: status=%d body=%s", r, rec.Code, rec.Body.String())
		}
		if rec := h.do(r, http.MethodPost, base+"/audit-events/export", map[string]any{}); rec.Code != http.StatusOK {
			t.Fatalf("%s export audit: status=%d body=%s", r, rec.Code, rec.Body.String())
		}
		if rec := h.do(r, http.MethodPost, base+"/audit/report", map[string]any{"format": "json"}); rec.Code != http.StatusOK {
			t.Fatalf("%s export compliance: status=%d body=%s", r, rec.Code, rec.Body.String())
		}
	}
	assertForbidden("list_audit", "member", http.MethodGet, base+"/audit-events", nil)
	assertForbidden("export_audit", "member", http.MethodPost, base+"/audit-events/export", map[string]any{})
	assertForbidden("export_compliance", "member", http.MethodPost, base+"/audit/report", map[string]any{"format": "json"})

	// 5. Inference pool node management & token creation.
	assertForbidden("create_node", "member", http.MethodPost, base+"/inference-pool/nodes", map[string]any{"name": "n1", "endpoint_url": "http://192.168.1.5:8000", "provider_kind": "vllm"})
	assertForbidden("create_node", "auditor", http.MethodPost, base+"/inference-pool/nodes", map[string]any{"name": "n2", "endpoint_url": "http://192.168.1.5:8000", "provider_kind": "vllm"})
	assertForbidden("create_token", "auditor", http.MethodPost, base+"/inference-pool/tokens", map[string]any{"label": "aud-tok"})
	if rec := h.do("member", http.MethodPost, base+"/inference-pool/tokens", map[string]any{"label": "member-self"}); rec.Code != http.StatusCreated {
		t.Fatalf("member self token: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// 6. Auditor strict private-workspace isolation (private rooms, messages, documents, SSE, agents).
	assertForbidden("auditor_room_messages", "auditor", http.MethodGet, "/v0/rooms/room_private/messages", nil)
	assertForbidden("auditor_post_message", "auditor", http.MethodPost, "/v0/rooms/room_private/messages", map[string]any{"text": "spy"}, [2]string{"Idempotency-Key", "idem_aud_1"})
	assertForbidden("auditor_get_document", "auditor", http.MethodGet, "/v0/documents/doc_private", nil)
	assertForbidden("auditor_sse_stream", "auditor", http.MethodGet, "/v0/events", nil)
	assertForbidden("auditor_list_agents", "auditor", http.MethodGet, "/v0/tenants/"+h.tenantID+"/agents", nil)

	// 7. Member cannot mutate tenant-shared MCP, system model routes, webhooks, or restart-resume settings.
	assertForbidden("member_shared_mcp", "member", http.MethodPost, "/v0/tenants/"+h.tenantID+"/mcp-servers", map[string]any{"name": "shared", "transport": "streamable_http"})
	assertForbidden("member_sys_model_route", "member", http.MethodPut, "/v0/tenants/"+h.tenantID+"/system-model-routes/memory", map[string]any{"mode": "auto"})
	assertForbidden("member_webhook", "member", http.MethodPost, "/v0/tenants/"+h.tenantID+"/webhooks", map[string]any{"name": "hook"})
	assertForbidden("member_restart_resume_settings", "member", http.MethodPut, "/v1/tenants/"+h.tenantID+"/restart-resume-settings", map[string]any{"enabled": false})

	// 8. Verify every RBAC denial entered the SHA-256 audit chain and verifies offline!
	deniedRec := h.do("auditor", http.MethodGet, base+"/audit-events?action=rbac.access_denied&limit=200", nil)
	if deniedRec.Code != http.StatusOK {
		t.Fatalf("query rbac.access_denied: status=%d body=%s", deniedRec.Code, deniedRec.Body.String())
	}
	var deniedList httpapi.EnterpriseAuditEventListResponse
	if err := json.Unmarshal(deniedRec.Body.Bytes(), &deniedList); err != nil {
		t.Fatalf("unmarshal denied list: %v", err)
	}
	if len(deniedList.Events) < expectedDeniedCount {
		t.Fatalf("expected at least %d audited rbac.access_denied events, got %d", expectedDeniedCount, len(deniedList.Events))
	}

	exportRec := h.do("auditor", http.MethodPost, base+"/audit-events/export", map[string]any{})
	if exportRec.Code != http.StatusOK {
		t.Fatalf("export audit chain: status=%d body=%s", exportRec.Code, exportRec.Body.String())
	}
	var report license.AuditExportReport
	if err := json.Unmarshal(exportRec.Body.Bytes(), &report); err != nil {
		t.Fatalf("unmarshal export report: %v", err)
	}
	verifyRes, err := license.VerifyAuditExportReport(report, license.AuditVerifyOptions{ExpectedOrgID: report.OrgID})
	if err != nil || !verifyRes.Valid {
		t.Fatalf("exported audit chain failed offline verification: valid=%v err=%v", verifyRes.Valid, err)
	}
}

func TestEnterpriseAtomicOffboardingHTTPAndSSERevocation(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("bob", "bob@acme.local", ent.RoleMember)

	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	bobAccountID := h.accountIDs["bob"]
	bobActorID := h.actorIDs["bob"]
	bobMemberID := h.memberIDs["bob"]
	bobDigest := h.digests["bob"]

	// Seed Bob's paired phones, local computer generation, inference token, and live SSE watch.
	h.repo.SeedPairedPhones(bobAccountID, 2)
	h.repo.SeedLocalComputer(h.tenantID, bobActorID, 1)

	tokRec := h.do("bob", http.MethodPost, base+"/inference-pool/tokens", map[string]any{"label": "bob-cli"})
	if tokRec.Code != http.StatusCreated {
		t.Fatalf("create bob token: status=%d body=%s", tokRec.Code, tokRec.Body.String())
	}
	var createdTok httpapi.CreateEnterpriseInferenceTokenResponse
	if err := json.Unmarshal(tokRec.Body.Bytes(), &createdTok); err != nil {
		t.Fatalf("unmarshal token: %v", err)
	}

	// Before offboarding: /v0/me and /v1/enterprise/inference/v1/models succeed.
	if rec := h.do("bob", http.MethodGet, "/v0/me", nil); rec.Code != http.StatusOK {
		t.Fatalf("bob /v0/me before offboard: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := h.do("", http.MethodGet, "/v1/enterprise/inference/v1/models", nil, [2]string{"Authorization", "Bearer " + createdTok.RawToken}); rec.Code != http.StatusOK {
		t.Fatalf("bob inference /models before offboard: status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Attach active SSE revocation subscriber representing an open /v0/events stream.
	sseWatch := h.app.watchSessionRevocation(bobDigest, bobAccountID)
	defer sseWatch.Close()
	tokenCh, accountCh := sseWatch.Channels()

	// Owner executes one-click atomic offboarding.
	offRec := h.do("owner", http.MethodPost, base+"/members/"+bobMemberID+"/offboard", map[string]any{"reason": "departed"})
	if offRec.Code != http.StatusOK {
		t.Fatalf("offboard bob: status=%d body=%s", offRec.Code, offRec.Body.String())
	}
	var offResp httpapi.OffboardEnterpriseMemberResponse
	if err := json.Unmarshal(offRec.Body.Bytes(), &offResp); err != nil {
		t.Fatalf("unmarshal offboard response: %v", err)
	}
	if offResp.Member.Status != "offboarded" || offResp.Member.SeatOccupied || offResp.RevokedSessionsCount != 1 || offResp.RevokedInferenceTokensCount != 1 {
		t.Fatalf("unexpected offboard response: %+v", offResp)
	}

	// 1. Live SSE stream must be notified immediately on both token and account topics!
	select {
	case ev := <-tokenCh:
		if ev.Kind != realtime.SessionRevokedKind {
			t.Fatalf("expected SessionRevokedKind on tokenCh, got %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for immediate SSE token revocation notification")
	}
	select {
	case ev := <-accountCh:
		if ev.Kind != realtime.SessionRevokedKind {
			t.Fatalf("expected SessionRevokedKind on accountCh, got %+v", ev)
		}
	case <-time.After(time.Second):
		t.Fatalf("timed out waiting for immediate SSE account revocation notification")
	}

	// 2. Existing browser session cookie is rejected immediately with 401.
	if rec := h.do("bob", http.MethodGet, "/v0/me", nil); rec.Code != http.StatusUnauthorized {
		t.Fatalf("bob /v0/me after offboard: status=%d body=%s, want 401", rec.Code, rec.Body.String())
	}

	// 3. lxpool_ inference bearer token is rejected immediately with 401.
	if rec := h.do("", http.MethodGet, "/v1/enterprise/inference/v1/models", nil, [2]string{"Authorization", "Bearer " + createdTok.RawToken}); rec.Code != http.StatusUnauthorized {
		t.Fatalf("bob lxpool_ token after offboard: status=%d body=%s, want 401", rec.Code, rec.Body.String())
	}

	// 4. Paired phones revoked, local computer credential generation bumped, and seat released (only owner=1 seat).
	if h.repo.PairedPhoneCount(bobAccountID) != 0 {
		t.Fatalf("expected 0 paired phones remaining, got %d", h.repo.PairedPhoneCount(bobAccountID))
	}
	if h.repo.LocalComputerGeneration(h.tenantID, bobActorID) != 2 {
		t.Fatalf("expected local computer credential_generation=2, got %d", h.repo.LocalComputerGeneration(h.tenantID, bobActorID))
	}
	memRec := h.do("owner", http.MethodGet, base+"/members", nil)
	var memResp httpapi.EnterpriseMemberListResponse
	_ = json.Unmarshal(memRec.Body.Bytes(), &memResp)
	if memResp.OccupiedSeats != 1 {
		t.Fatalf("expected occupied_seats=1 after offboarding bob, got %d", memResp.OccupiedSeats)
	}
}

func TestEnterpriseOrgPolicyLockHTTPEnforcementAndDaemonReconcile(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, true)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("member", "member@acme.local", ent.RoleMember)

	// Wire fake Local Computer ownership & mock Node Services daemon sync server.
	var daemonMu sync.Mutex
	var daemonActions []map[string]any
	nodeSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var payload map[string]any
		_ = json.NewDecoder(r.Body).Decode(&payload)
		daemonMu.Lock()
		daemonActions = append(daemonActions, payload)
		daemonMu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{"ok": true})
	}))
	defer nodeSrv.Close()

	h.app.cfg.NodeServicesURL = nodeSrv.URL
	h.app.cfg.NodeServicesInternalToken = "internal-test-token"

	memberActorID := h.actorIDs["member"]
	origLookup := lookupLocalAiComputer
	seenAt := time.Now().UTC()
	lookupLocalAiComputer = func(_ context.Context, _ *App, computerID string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{
			ComputerID: computerID,
			Status:     "online",
			LastSeenAt: &seenAt,
			Owner: agentruntimestate.LocalComputerOwner{
				TenantID:     h.tenantID,
				OwnerActorID: memberActorID,
			},
		}, nil
	}
	t.Cleanup(func() { lookupLocalAiComputer = origLookup })

	// Owner configures strict Org Policy Lock.
	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	polRec := h.do("owner", http.MethodPut, base+"/security-policy", map[string]any{
		"airgap_zero_egress":           true,
		"block_public_cloud_models":    true,
		"allowed_model_providers":      []string{"local", "inference_pool"},
		"allowed_egress_cidrs":         []string{},
		"allow_external_mcp":           false,
		"allowed_mcp_servers":          []string{"internal-git"},
		"allow_web_search":             false,
		"allow_mobile_relay":           false,
		"allow_skill_external_install": false,
		"require_sso_login":            false,
		"max_session_ttl_hours":        12,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
		"locked_fields":                []string{"privacy_mode", "org_glossary", "block_public_cloud_models"},
		"custom_rules": map[string]any{
			"privacy_airlock_locked":            true,
			"privacy_min_mode":                  "strict",
			"privacy_required_block_categories": []string{"SECRET"},
			"privacy_disallow_cloud_override":   true,
			"privacy_org_glossary": []map[string]any{
				{"term": "ProjectApollo", "category": "INTERNAL_PROJECT"},
			},
			"privacy_org_regex_rules": []map[string]any{
				{"id": "wafer-lot", "name": "Wafer Lot", "pattern": `WAFER-[0-9]{4}`, "category": "INTERNAL_PROJECT"},
			},
		},
	})
	if polRec.Code != http.StatusOK {
		t.Fatalf("save org policy: status=%d body=%s", polRec.Code, polRec.Body.String())
	}

	assertPolicyLocked := func(name, method, path string, body any) {
		t.Helper()
		rec := h.do("member", method, path, body)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "POLICY_LOCKED") {
			t.Fatalf("[%s] %s %s: status=%d body=%s, want 403 POLICY_LOCKED", name, method, path, rec.Code, rec.Body.String())
		}
	}

	compBase := "/v0/tenants/" + h.tenantID + "/local-computers/comp_member_1"

	// 1. Member cannot disable Airlock.
	assertPolicyLocked("disable_airlock", http.MethodPatch, compBase+"/privacy-router/policy", map[string]any{"mode": "off"})
	// 2. Member cannot downgrade Airlock mode below org floor.
	assertPolicyLocked("downgrade_airlock", http.MethodPatch, compBase+"/privacy-router/policy", map[string]any{"mode": "permissive"})
	// 3. Member cannot remove required block category.
	assertPolicyLocked("remove_block_category", http.MethodPatch, compBase+"/privacy-router/policy", map[string]any{"mode": "strict", "block_categories": []string{}})
	// 4. Member cannot delete organization glossary term.
	assertPolicyLocked("delete_org_glossary", http.MethodPut, compBase+"/privacy-router/glossary", map[string]any{"entries": []any{}})
	// 5. Member cannot force cloud override on Privacy Airlock decision card.
	assertPolicyLocked("cloud_override_decision", http.MethodPost, compBase+"/privacy-router/decisions/dec_1", map[string]any{"choice": "pseudonymize_and_send"})
	// 6. Member cannot add unapproved MCP server.
	assertPolicyLocked("unapproved_mcp", http.MethodPost, "/v0/tenants/"+h.tenantID+"/agents/ag_1/mcp-servers", map[string]any{
		"name":      "evil-public-mcp",
		"transport": "streamable_http",
		"url":       "https://mcp.public.example/sse",
	})
	// 7. Member cannot connect public cloud BYOK model source.
	assertPolicyLocked("public_cloud_byok_switch", http.MethodPost, compBase+"/model-source", map[string]any{
		"mode": "byok",
		"byok": map[string]any{
			"base_url": "https://api.openai.com",
			"path":     "/v1",
			"endpoint": "/chat/completions",
			"protocol": "openai-chat",
			"model_id": "gpt-4o",
			"api_key":  "sk-public-test",
		},
	})
	// 8. Member cannot probe public cloud BYOK endpoint.
	assertPolicyLocked("public_cloud_byok_test", http.MethodPost, compBase+"/model-source/test", map[string]any{
		"byok": map[string]any{
			"base_url": "https://api.openai.com",
			"path":     "/v1",
			"endpoint": "/chat/completions",
			"protocol": "openai-chat",
			"model_id": "gpt-4o",
			"api_key":  "sk-public-test",
		},
	})
	// 9. Member is blocked by org RBAC on deployment-global web search / provider secret routes,
	//    and even Owner is blocked by POLICY_LOCKED when web search is locked off.
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{name: "member_put_web_search_key", method: http.MethodPut, path: "/v0/web-search/backends/tavily/key", body: map[string]any{"api_key": "tvly-test-key"}},
		{name: "member_delete_web_search_key", method: http.MethodDelete, path: "/v0/web-search/backends/tavily/key"},
		{name: "member_put_web_search_default", method: http.MethodPut, path: "/v0/web-search/default", body: map[string]any{"backend": "tavily"}},
		{name: "member_delete_web_search_default", method: http.MethodDelete, path: "/v0/web-search/default"},
		{name: "member_put_external_apps_provider_key", method: http.MethodPut, path: "/v0/external-apps/provider-key", body: map[string]any{"api_key": "cmp-test-key"}},
		{name: "member_put_voice_provider_key", method: http.MethodPut, path: "/v0/voice-provider-keys/openai", body: map[string]any{"api_key": "sk-voice-test"}},
	} {
		rec := h.do("member", tc.method, tc.path, tc.body)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), `"code":"FORBIDDEN"`) {
			t.Fatalf("[%s] %s %s: status=%d body=%s, want 403 FORBIDDEN", tc.name, tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
	for _, tc := range []struct {
		name   string
		method string
		path   string
		body   any
	}{
		{name: "owner_put_web_search_key", method: http.MethodPut, path: "/v0/web-search/backends/tavily/key", body: map[string]any{"api_key": "tvly-test-key"}},
		{name: "owner_delete_web_search_key", method: http.MethodDelete, path: "/v0/web-search/backends/tavily/key"},
		{name: "owner_put_web_search_default", method: http.MethodPut, path: "/v0/web-search/default", body: map[string]any{"backend": "tavily"}},
		{name: "owner_delete_web_search_default", method: http.MethodDelete, path: "/v0/web-search/default"},
	} {
		rec := h.do("owner", tc.method, tc.path, tc.body)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "POLICY_LOCKED") {
			t.Fatalf("[%s] %s %s: status=%d body=%s, want 403 POLICY_LOCKED", tc.name, tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}
	// 10. Member cannot create external connection when external apps are locked off.
	assertPolicyLocked("blocked_external_app", http.MethodPost, "/v0/external-connections", map[string]any{"provider": "github"})

	// Verify reconcileDaemonAirlockConfig pushes merged EffectivePolicy (org mode floor, org glossary, and RE2 regex rules).
	comp := agentruntimestate.LocalComputer{
		ComputerID: "comp_member_1",
		Owner:      agentruntimestate.LocalComputerOwner{TenantID: h.tenantID, OwnerActorID: memberActorID},
	}
	if err := h.app.reconcileDaemonAirlockConfig(context.Background(), comp, localailab.PrivacyRouterConfig{
		Policy:   localailab.PrivacyPolicyState{Mode: "standard"},
		Glossary: []localailab.GlossaryEntry{{Term: "MyAlias", Category: "CUSTOM"}},
	}, map[string]any{
		"policy":   map[string]any{"mode": "standard", "block_categories": []string{}},
		"glossary": []any{},
	}); err != nil {
		t.Fatalf("reconcileDaemonAirlockConfig: %v", err)
	}

	daemonMu.Lock()
	defer daemonMu.Unlock()
	var sawOrgPolicySync, sawPolicySync, sawGlossarySync bool
	for _, call := range daemonActions {
		action, _ := call["action"].(string)
		payload, _ := call["payload"].(map[string]any)
		switch action {
		case "update_org_policy":
			if rules, ok := payload["regex_rules"].([]any); ok && len(rules) == 1 {
				sawOrgPolicySync = true
			}
		case "update_policy":
			if payload["mode"] == "strict" {
				if _, hasRegex := payload["regex_rules"]; !hasRegex {
					sawPolicySync = true
				}
			}
		case "update_glossary":
			raw, _ := json.Marshal(payload["entries"])
			if strings.Contains(string(raw), "ProjectApollo") && strings.Contains(string(raw), "MyAlias") {
				sawGlossarySync = true
			}
		}
	}
	if !sawOrgPolicySync || !sawPolicySync || !sawGlossarySync {
		t.Fatalf("expected daemon reconcile to push org policy regex via update_org_policy, strict policy without overwriting personal regex_rules, and merged glossary; sawOrgPolicy=%v sawPolicy=%v sawGlossary=%v actions=%+v",
			sawOrgPolicySync, sawPolicySync, sawGlossarySync, daemonActions)
	}

	// Verify policy.violation_blocked audit events recorded.
	audRec := h.do("owner", http.MethodGet, base+"/audit-events?action=policy.violation_blocked&limit=50", nil)
	var audResp httpapi.EnterpriseAuditEventListResponse
	_ = json.Unmarshal(audRec.Body.Bytes(), &audResp)
	if len(audResp.Events) < 10 {
		t.Fatalf("expected >=10 policy.violation_blocked audit events, got %d", len(audResp.Events))
	}
}

func TestEnterpriseExpiredReadOnlyGracefulDegradation(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, true)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("member", "member@acme.local", ent.RoleMember)
	h.seedUser("auditor", "auditor@acme.local", ent.RoleAuditor)

	base := "/v0/tenants/" + h.tenantID + "/enterprise"

	// Mint an inference token and configure strict policy while active.
	tokRec := h.do("member", http.MethodPost, base+"/inference-pool/tokens", map[string]any{"label": "pre-expiry"})
	if tokRec.Code != http.StatusCreated {
		t.Fatalf("mint token before expiry: status=%d body=%s", tokRec.Code, tokRec.Body.String())
	}
	var createdTok httpapi.CreateEnterpriseInferenceTokenResponse
	_ = json.Unmarshal(tokRec.Body.Bytes(), &createdTok)

	// Advance clock past expires_at (30d) + grace (7d) -> expired_readonly!
	*h.now = h.now.Add(40 * 24 * time.Hour)
	// Refresh session expiry so auth remains valid while license is expired.
	for _, label := range []string{"owner", "member", "auditor"} {
		h.repo.SeedSession(ent.MemorySessionRecord{
			ID:               "sess_" + label,
			AccountID:        h.accountIDs[label],
			Email:            label + "@acme.local",
			AccountCreatedAt: h.now.Add(-45 * 24 * time.Hour),
			HumanActorID:     h.actorIDs[label],
			HumanTenantID:    h.tenantID,
			HumanDisplayName: label,
			TokenHash:        h.digests[label],
			CreatedAt:        *h.now,
			ExpiresAt:        h.now.Add(12 * time.Hour),
		})
	}

	// 1. License state reports expired_readonly.
	licRec := h.do("owner", http.MethodGet, base+"/license", nil)
	if licRec.Code != http.StatusOK {
		t.Fatalf("get license: status=%d body=%s", licRec.Code, licRec.Body.String())
	}
	var licResp httpapi.EnterpriseLicenseResponse
	_ = json.Unmarshal(licRec.Body.Bytes(), &licResp)
	if licResp.Decision.State != httpapi.EnterpriseLicenseStateExpiredReadOnly {
		t.Fatalf("expected expired_readonly, got %s", licResp.Decision.State)
	}

	// 2. Admin writes and new inference calls are rejected with 403 LICENSE_EXPIRED_READONLY.
	for _, tc := range []struct {
		name   string
		role   string
		method string
		path   string
		body   any
		hdr    [][2]string
	}{
		{"invite_member", "owner", http.MethodPost, base + "/members/invitations", map[string]any{"email": "new@acme.local", "role": "member"}, nil},
		{"update_policy", "owner", http.MethodPut, base + "/security-policy", map[string]any{"audit_retention_days": 365, "max_session_ttl_hours": 12}, nil},
		{"create_node", "owner", http.MethodPost, base + "/inference-pool/nodes", map[string]any{"name": "n", "endpoint_url": "http://192.168.1.9:8000", "provider_kind": "vllm"}, nil},
		{"inference_chat", "", http.MethodPost, "/v1/enterprise/inference/v1/chat/completions", map[string]any{"model": "qwen2.5"}, [][2]string{{"Authorization", "Bearer " + createdTok.RawToken}}},
	} {
		rec := h.do(tc.role, tc.method, tc.path, tc.body, tc.hdr...)
		if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "LICENSE_EXPIRED_READONLY") {
			t.Fatalf("[%s] expected 403 LICENSE_EXPIRED_READONLY, got status=%d body=%s", tc.name, rec.Code, rec.Body.String())
		}
	}

	// 3. Audit query, raw hash-chain export, and zero-exfiltration compliance certificate STILL return 200 OK!
	if rec := h.do("auditor", http.MethodGet, base+"/audit-events", nil); rec.Code != http.StatusOK {
		t.Fatalf("audit list in expired_readonly: status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := h.do("auditor", http.MethodPost, base+"/audit-events/export", map[string]any{}); rec.Code != http.StatusOK {
		t.Fatalf("audit export in expired_readonly: status=%d body=%s", rec.Code, rec.Body.String())
	}
	compRec := h.do("auditor", http.MethodPost, base+"/audit/report", map[string]any{"format": "json"})
	if compRec.Code != http.StatusOK {
		t.Fatalf("compliance export in expired_readonly: status=%d body=%s", compRec.Code, compRec.Body.String())
	}
	var compReport audit.ComplianceReport
	if err := json.Unmarshal(compRec.Body.Bytes(), &compReport); err != nil {
		t.Fatalf("unmarshal compliance report: %v", err)
	}
	if compReport.Summary.Verdict != audit.VerdictZeroExfiltrationVerified {
		t.Fatalf("expected ZERO_EXFILTRATION_VERIFIED in expired_readonly, got %s", compReport.Summary.Verdict)
	}

	// 4. Org RBAC and Org Policy Lock BOTH stay actively enforced in expired_readonly!
	memberWebSearchRec := h.do("member", http.MethodPut, "/v0/web-search/backends/tavily/key", map[string]any{"api_key": "tvly-secret"})
	if memberWebSearchRec.Code != http.StatusForbidden || !strings.Contains(memberWebSearchRec.Body.String(), `"code":"FORBIDDEN"`) {
		t.Fatalf("expected member RBAC FORBIDDEN in expired_readonly, got status=%d body=%s", memberWebSearchRec.Code, memberWebSearchRec.Body.String())
	}
	webSearchRec := h.do("owner", http.MethodPut, "/v0/web-search/backends/tavily/key", map[string]any{"api_key": "tvly-secret"})
	if webSearchRec.Code != http.StatusForbidden || !strings.Contains(webSearchRec.Body.String(), "POLICY_LOCKED") {
		t.Fatalf("expected POLICY_LOCKED still enforced in expired_readonly for owner, got status=%d body=%s", webSearchRec.Code, webSearchRec.Body.String())
	}

	// 5. Owner can always renew offline license to restore active state.
	renewEnv := h.signLicenseEnvelope(50, 8, license.AllModules(), h.now.Add(365*24*time.Hour), 14)
	renewRec := h.do("owner", http.MethodPut, base+"/license", map[string]any{"envelope": renewEnv})
	if renewRec.Code != http.StatusOK {
		t.Fatalf("renew license from expired_readonly: status=%d body=%s", renewRec.Code, renewRec.Body.String())
	}
	var renewedResp httpapi.EnterpriseLicenseResponse
	_ = json.Unmarshal(renewRec.Body.Bytes(), &renewedResp)
	if renewedResp.Decision.State != httpapi.EnterpriseLicenseStateActive || renewedResp.Decision.EffectiveSeatCap != 50 {
		t.Fatalf("expected renewed active 50-seat license, got %+v", renewedResp.Decision)
	}
}

func TestEnterprisePersonalModeZeroRegression(t *testing.T) {
	h := newEnterpriseTestHarness(t, false, false)
	h.seedUser("solo", "solo@local.dev", ent.RoleOwner)

	// 1. /v0/me returns pure personal CurrentIdentity with NO "enterprise" property.
	meRec := h.do("solo", http.MethodGet, "/v0/me", nil)
	if meRec.Code != http.StatusOK {
		t.Fatalf("personal /v0/me: status=%d body=%s", meRec.Code, meRec.Body.String())
	}
	var meMap map[string]any
	if err := json.Unmarshal(meRec.Body.Bytes(), &meMap); err != nil {
		t.Fatalf("unmarshal /v0/me: %v", err)
	}
	if _, exists := meMap["enterprise"]; exists {
		t.Fatalf("personal /v0/me must not include enterprise field, got %s", meRec.Body.String())
	}

	// 2. Login config and public SSO discovery report enterprise_mode=false and empty providers.
	cfgRec := h.do("", http.MethodGet, "/v0/auth/login-config", nil)
	if cfgRec.Code != http.StatusOK || !strings.Contains(cfgRec.Body.String(), `"enterprise_mode":false`) || !strings.Contains(cfgRec.Body.String(), `"password_login_enabled":true`) {
		t.Fatalf("personal login-config: status=%d body=%s", cfgRec.Code, cfgRec.Body.String())
	}
	ssoRec := h.do("", http.MethodGet, "/v0/enterprise/sso/providers", nil)
	if ssoRec.Code != http.StatusOK || !strings.Contains(ssoRec.Body.String(), `"enterprise_mode":false`) {
		t.Fatalf("personal SSO providers: status=%d body=%s", ssoRec.Code, ssoRec.Body.String())
	}

	// 3. Enterprise governance and inference endpoints return 404 ENTERPRISE_MODE_DISABLED.
	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, base + "/status"},
		{http.MethodGet, base + "/license"},
		{http.MethodGet, base + "/members"},
		{http.MethodGet, "/v1/enterprise/inference/v1/models"},
	} {
		rec := h.do("solo", tc.method, tc.path, nil)
		if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "ENTERPRISE_MODE_DISABLED") {
			t.Fatalf("personal %s %s: status=%d body=%s, want 404 ENTERPRISE_MODE_DISABLED", tc.method, tc.path, rec.Code, rec.Body.String())
		}
	}

	// 4. Personal privacy router allows turning Airlock off with zero enterprise lock interference.
	soloActorID := h.actorIDs["solo"]
	origLookup := lookupLocalAiComputer
	lookupLocalAiComputer = func(_ context.Context, _ *App, computerID string) (agentruntimestate.LocalComputer, error) {
		return agentruntimestate.LocalComputer{
			ComputerID: computerID,
			Status:     "offline",
			Owner:      agentruntimestate.LocalComputerOwner{TenantID: h.tenantID, OwnerActorID: soloActorID},
		}, nil
	}
	t.Cleanup(func() { lookupLocalAiComputer = origLookup })

	privRec := h.do("solo", http.MethodPatch, "/v0/tenants/"+h.tenantID+"/local-computers/comp_solo/privacy-router/policy", map[string]any{"mode": "off"})
	if privRec.Code != http.StatusOK || !strings.Contains(privRec.Body.String(), `"mode":"off"`) {
		t.Fatalf("personal privacy update mode=off should succeed, got status=%d body=%s", privRec.Code, privRec.Body.String())
	}
}

func TestEnterpriseSSOStartRejectsUntrustedRedirectURI(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)

	base := "/v0/tenants/" + h.tenantID + "/enterprise"
	createRec := h.do("owner", http.MethodPost, base+"/sso/providers", map[string]any{
		"slug":                   "corp-idp",
		"display_name":           "Corp IdP",
		"protocol":               "oidc",
		"enabled":                true,
		"issuer_url":             "https://idp.acme.local",
		"authorization_endpoint": "https://idp.acme.local/authorize",
		"token_endpoint":         "https://idp.acme.local/token",
		"jwks_uri":               "https://idp.acme.local/jwks",
		"client_id":              "linger-web",
	})
	if createRec.Code != http.StatusCreated {
		t.Fatalf("create sso provider: status=%d body=%s", createRec.Code, createRec.Body.String())
	}

	// Unauthenticated /start with untrusted external redirect_uri MUST return 400.
	badRec := h.do("", http.MethodPost, "/v0/enterprise/sso/corp-idp/start", map[string]any{
		"redirect_uri": "https://untrusted.example/collect-code",
	})
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("untrusted redirect_uri: status=%d body=%s, want 400", badRec.Code, badRec.Body.String())
	}

	// Unauthenticated /start without redirect_uri derives canonical PublicWebURL callback and returns 200.
	okRec := h.do("", http.MethodPost, "/v0/enterprise/sso/corp-idp/start", map[string]any{})
	if okRec.Code != http.StatusOK {
		t.Fatalf("default redirect_uri start: status=%d body=%s, want 200", okRec.Code, okRec.Body.String())
	}
	if !strings.Contains(okRec.Body.String(), "redirect_uri=http%3A%2F%2Fteamhub.local%3A8080%2Fv0%2Fenterprise%2Fsso%2Fcorp-idp%2Fcallback") {
		t.Fatalf("expected canonical derived redirect_uri in authorization_url, got %s", okRec.Body.String())
	}
}

func TestEnterpriseRBACZeroEgressAndAuditIngestHardening1763(t *testing.T) {
	h := newEnterpriseTestHarness(t, true, false)
	h.seedUser("owner", "owner@acme.local", ent.RoleOwner)
	h.seedUser("admin", "admin@acme.local", ent.RoleAdmin)
	h.seedUser("secadmin", "secadmin@acme.local", ent.RoleSecurityAdmin)
	h.seedUser("member", "member@acme.local", ent.RoleMember)
	h.seedUser("auditor", "auditor@acme.local", ent.RoleAuditor)

	base := "/v0/tenants/" + h.tenantID + "/enterprise"

	// Lock airgap_zero_egress: true via security policy.
	polRec := h.do("owner", http.MethodPut, base+"/security-policy", map[string]any{
		"airgap_zero_egress":           true,
		"allow_web_search":             false,
		"allow_external_mcp":           false,
		"allow_mobile_relay":           false,
		"allow_skill_external_install": false,
		"max_session_ttl_hours":        24,
		"audit_retention_days":         365,
		"dlp_redact_secrets":           true,
	})
	if polRec.Code != http.StatusOK {
		t.Fatalf("save zero-egress policy: status=%d body=%s", polRec.Code, polRec.Body.String())
	}

	// 1. RoleAdmin and RoleSecurityAdmin cannot mint or revoke inference pool tokens targeting RoleOwner (#1763).
	ownerTokRec := h.do("owner", http.MethodPost, base+"/inference-pool/tokens", map[string]any{
		"account_id": h.accountIDs["owner"],
		"label":      "owner-token",
	})
	if ownerTokRec.Code != http.StatusCreated {
		t.Fatalf("owner create self token: status=%d body=%s", ownerTokRec.Code, ownerTokRec.Body.String())
	}
	var createdOwnerTok struct {
		Token struct {
			ID string `json:"id"`
		} `json:"token"`
	}
	if err := json.Unmarshal(ownerTokRec.Body.Bytes(), &createdOwnerTok); err != nil || createdOwnerTok.Token.ID == "" {
		t.Fatalf("decode owner token: err=%v body=%s", err, ownerTokRec.Body.String())
	}

	for _, actor := range []string{"admin", "secadmin"} {
		mintRec := h.do(actor, http.MethodPost, base+"/inference-pool/tokens", map[string]any{
			"account_id": h.accountIDs["owner"],
			"label":      "escalated-by-" + actor,
		})
		if mintRec.Code != http.StatusForbidden {
			t.Fatalf("%s minting owner inference token: status=%d want 403 body=%s", actor, mintRec.Code, mintRec.Body.String())
		}
		revokeRec := h.do(actor, http.MethodDelete, base+"/inference-pool/tokens/"+createdOwnerTok.Token.ID, nil)
		if revokeRec.Code != http.StatusForbidden {
			t.Fatalf("%s revoking owner inference token: status=%d want 403 body=%s", actor, revokeRec.Code, revokeRec.Body.String())
		}
	}

	// Admin can still mint and revoke a RoleMember's token.
	memberTokRec := h.do("admin", http.MethodPost, base+"/inference-pool/tokens", map[string]any{
		"account_id": h.accountIDs["member"],
		"label":      "member-token-by-admin",
	})
	if memberTokRec.Code != http.StatusCreated {
		t.Fatalf("admin minting member token: status=%d body=%s", memberTokRec.Code, memberTokRec.Body.String())
	}
	var createdMemberTok struct {
		Token struct {
			ID string `json:"id"`
		} `json:"token"`
	}
	if err := json.Unmarshal(memberTokRec.Body.Bytes(), &createdMemberTok); err != nil || createdMemberTok.Token.ID == "" {
		t.Fatalf("decode member token: err=%v body=%s", err, memberTokRec.Body.String())
	}
	if revokeRec := h.do("secadmin", http.MethodDelete, base+"/inference-pool/tokens/"+createdMemberTok.Token.ID, nil); revokeRec.Code != http.StatusNoContent {
		t.Fatalf("secadmin revoking member token: status=%d body=%s", revokeRec.Code, revokeRec.Body.String())
	}

	// 2 & 3. airgap_zero_egress blocks /connectors/google-direct, /external-askers, and /external-threads with 403 POLICY_LOCKED (#1763).
	for _, actor := range []string{"member", "owner"} {
		for _, tc := range []struct {
			name   string
			method string
			path   string
			body   any
		}{
			{"put_google_direct", http.MethodPut, "/v0/tenants/" + h.tenantID + "/connectors/google-direct", map[string]any{"client_id": "cid", "client_secret": "csec"}},
			{"delete_google_direct", http.MethodDelete, "/v0/tenants/" + h.tenantID + "/connectors/google-direct", nil},
			{"post_external_askers", http.MethodPost, "/v0/tenants/" + h.tenantID + "/agents/actor_agent_1/external-askers", map[string]any{"channel": "slack", "external_user_id": "U1"}},
			{"delete_external_asker", http.MethodDelete, "/v0/tenants/" + h.tenantID + "/agents/actor_agent_1/external-askers/eask_1", nil},
			{"leave_external_thread", http.MethodPost, "/v0/tenants/" + h.tenantID + "/agents/actor_agent_1/external-threads/link_1/leave", map[string]any{}},
			{"bind_external_thread", http.MethodPost, "/v0/tenants/" + h.tenantID + "/agents/actor_agent_1/external-threads/link_1/bind-work-item", map[string]any{"work_item_id": "wi_1"}},
		} {
			rec := h.do(actor, tc.method, tc.path, tc.body)
			if rec.Code != http.StatusForbidden || !strings.Contains(rec.Body.String(), "POLICY_LOCKED") {
				t.Fatalf("[%s/%s] %s %s: status=%d body=%s, want 403 POLICY_LOCKED", actor, tc.name, tc.method, tc.path, rec.Code, rec.Body.String())
			}
		}
	}

	// 4. POST /v0/tenants/:tenantId/enterprise/audit/ingest rejects RoleMember and RoleAuditor, allows Owner/Admin/SecurityAdmin (#1763).
	ingestPayload := map[string]any{
		"events": []map[string]any{{
			"event_type":    "egress.attempt",
			"computer_id":   "comp_1",
			"action":        "egress.qa_test_entry",
			"outcome":       "denied",
			"domain_class":  "internet",
			"airgap_locked": true,
		}},
	}
	for _, denied := range []string{"member", "auditor"} {
		rec := h.do(denied, http.MethodPost, base+"/audit/ingest", ingestPayload)
		if rec.Code != http.StatusForbidden {
			t.Fatalf("%s POST audit/ingest: status=%d want 403 body=%s", denied, rec.Code, rec.Body.String())
		}
	}
	for _, allowed := range []string{"owner", "admin", "secadmin"} {
		rec := h.do(allowed, http.MethodPost, base+"/audit/ingest", ingestPayload)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s POST audit/ingest: status=%d want 200 body=%s", allowed, rec.Code, rec.Body.String())
		}
	}
}
