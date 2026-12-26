package app

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func newMockAirlockPersistFailureServer(t *testing.T, failWrites *atomic.Bool) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Action string `json:"action"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		if failWrites.Load() && (req.Action == "update_policy" || req.Action == "update_glossary") {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":{"code":"AIRLOCK_PERSIST_FAILED","message":"Failed to persist Privacy Airlock configuration","retryable":true}}`))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"result":{"ok":true}}`))
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestAgentPrivacyEndpointsFailClosedOnDaemonAirlockPersistFailure(t *testing.T) {
	t.Parallel()

	var failWrites atomic.Bool
	mockNode := newMockAirlockPersistFailureServer(t, &failWrites)
	app, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	app.cfg.NodeServicesURL = mockNode.URL
	app.cfg.NodeServicesInternalToken = "test-internal-token"

	// Seed baseline policy + glossary while daemon writes succeed.
	seedPol := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode": "standard",
	})
	if seedPol.Code != http.StatusOK {
		t.Fatalf("seed policy status=%d body=%s", seedPol.Code, seedPol.Body.String())
	}
	seedGlossary := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":     "BaselineSecret",
		"category": "CONTRACT",
	})
	if seedGlossary.Code != http.StatusOK {
		t.Fatalf("seed glossary status=%d body=%s", seedGlossary.Code, seedGlossary.Body.String())
	}

	// Inject AIRLOCK_PERSIST_FAILED from online daemon.
	failWrites.Store(true)

	// 1. setAgentPrivacyPolicy (HTTP) must return 503 and NOT mutate TeamHub DB.
	polRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode": "strict",
	})
	if polRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("setAgentPrivacyPolicy on AIRLOCK_PERSIST_FAILED: status=%d want 503 body=%s", polRec.Code, polRec.Body.String())
	}
	if strings.Contains(polRec.Body.String(), `"applied":true`) {
		t.Fatalf("failed policy update must not report applied=true: %s", polRec.Body.String())
	}
	cfg, err := app.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
	if err != nil {
		t.Fatalf("GetPrivacyRouterConfig: %v", err)
	}
	if cfg.Policy.Mode != "standard" {
		t.Fatalf("TeamHub DB policy mutated despite daemon AIRLOCK_PERSIST_FAILED: got %q want standard", cfg.Policy.Mode)
	}

	// 2. applyPrivacyPolicyUpdate directly returns errPrivacyDaemonSyncFailed.
	comp, err := app.localComputerGetter(context.Background(), "lc_test_1")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := app.applyPrivacyPolicyUpdate(context.Background(), comp, localailab.PrivacyPolicyState{
		Mode:            "strict",
		BlockCategories: cfg.Policy.BlockCategories,
	}); !errors.Is(err, errPrivacyDaemonSyncFailed) {
		t.Fatalf("applyPrivacyPolicyUpdate err=%v, want errPrivacyDaemonSyncFailed", err)
	}

	// 3. addAgentPrivacyGlossaryTerm must return 503 and NOT mutate TeamHub DB glossary.
	addRec := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":     "UnpersistedTerm",
		"category": "CUSTOM_TERM",
	})
	if addRec.Code != http.StatusServiceUnavailable {
		t.Fatalf("addAgentPrivacyGlossaryTerm on AIRLOCK_PERSIST_FAILED: status=%d want 503 body=%s", addRec.Code, addRec.Body.String())
	}
	if strings.Contains(addRec.Body.String(), `"added":true`) {
		t.Fatalf("failed glossary add must not report added=true: %s", addRec.Body.String())
	}
	cfg, err = app.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
	if err != nil {
		t.Fatalf("GetPrivacyRouterConfig: %v", err)
	}
	if len(cfg.Glossary) != 1 || cfg.Glossary[0].Term != "BaselineSecret" {
		t.Fatalf("TeamHub DB glossary mutated despite daemon AIRLOCK_PERSIST_FAILED: %+v", cfg.Glossary)
	}
}

func TestW1ACliExecutorsFailClosedOnDaemonAirlockPersistFailure(t *testing.T) {
	t.Parallel()

	var failWrites atomic.Bool
	mockNode := newMockAirlockPersistFailureServer(t, &failWrites)
	app, cards := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	app.cfg.NodeServicesURL = mockNode.URL
	app.cfg.NodeServicesInternalToken = "test-internal-token"

	// Seed strict policy and a protected glossary term while daemon writes succeed.
	if rec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode": "strict",
	}); rec.Code != http.StatusOK {
		t.Fatalf("seed strict policy status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":     "ProjectValkyrie",
		"category": "CONTRACT",
	}); rec.Code != http.StatusOK {
		t.Fatalf("seed glossary status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Open Tier C confirmation cards for policy downgrade and glossary remove.
	downRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode":   "off",
		"reason": "debug test",
	})
	if downRec.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("policy downgrade card status=%d cards=%d body=%s", downRec.Code, len(*cards), downRec.Body.String())
	}
	policyReqBytes, _ := json.Marshal((*cards)[0].CliActionConfirmation.Request)

	rmRec := invokeAgentJSON(app.removeAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/remove", map[string]any{
		"term": "ProjectValkyrie",
	})
	if rmRec.Code != http.StatusOK || len(*cards) != 2 {
		t.Fatalf("glossary remove card status=%d cards=%d body=%s", rmRec.Code, len(*cards), rmRec.Body.String())
	}
	glossaryReqBytes, _ := json.Marshal((*cards)[1].CliActionConfirmation.Request)

	// Inject AIRLOCK_PERSIST_FAILED before executing approved Tier C cards.
	failWrites.Store(true)

	// 1. privacy.policy.downgrade executor must fail closed and leave TeamHub DB at strict.
	polRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_policy_persist_fail",
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            policyReqBytes,
	})
	if err != nil || polRes.Status != "failed" {
		t.Fatalf("privacy.policy.downgrade on AIRLOCK_PERSIST_FAILED: status=%q outcome=%q err=%v, want failed", polRes.Status, polRes.Outcome, err)
	}
	cfg, err := app.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Policy.Mode != "strict" {
		t.Fatalf("TeamHub DB policy downgraded despite daemon AIRLOCK_PERSIST_FAILED: got %q want strict", cfg.Policy.Mode)
	}

	// 2. privacy.glossary.mutate executor must fail closed and retain ProjectValkyrie in TeamHub DB.
	glossRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_glossary_persist_fail",
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            glossaryReqBytes,
	})
	if err != nil || glossRes.Status != "failed" {
		t.Fatalf("privacy.glossary.mutate on AIRLOCK_PERSIST_FAILED: status=%q outcome=%q err=%v, want failed", glossRes.Status, glossRes.Outcome, err)
	}
	cfg, err = app.localAiLabService().GetPrivacyRouterConfig(context.Background(), "tenant_1", "lc_test_1")
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Glossary) != 1 || cfg.Glossary[0].Term != "ProjectValkyrie" {
		t.Fatalf("TeamHub DB glossary mutated despite daemon AIRLOCK_PERSIST_FAILED: %+v", cfg.Glossary)
	}

	// 3. Offline computer continues saving to TeamHub DB cleanly without attempting daemon sync.
	offlineComp := agentruntimestate.LocalComputer{
		ComputerID: "lc_offline_1",
		Status:     "offline",
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	savedOffline, err := app.applyPrivacyPolicyUpdate(context.Background(), offlineComp, localailab.PrivacyPolicyState{
		Mode:            "strict",
		BlockCategories: []string{"PRIVATE_KEY"},
	})
	if err != nil || savedOffline.Mode != "strict" {
		t.Fatalf("offline applyPrivacyPolicyUpdate = (%+v, %v), want strict/nil", savedOffline, err)
	}
}
