package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentregistry"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentruntimestate"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/localailab"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/roomagent"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
	"github.com/simplexai-labs/linger/contracts-go/nodeservicesinternal"
	teamhubagentapi "github.com/simplexai-labs/linger/contracts-go/teamhubagentapi"
	httpapi "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

type fakeW1AComputers struct {
	roomagent.LocalComputerManagement
	mu                 sync.Mutex
	modelActions       []roomagent.LocalModelActionCommand
	downloadPref       nodeservicesinternal.DownloadSourcePreference
	modelSourceStatus  nodeservicesinternal.ModelSourceStatus
	applyCalls         atomic.Int32
	onApplyModelSource func(cmd nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error)
	byokListCalls      []nodeservicesinternal.ByokEndpointInput
	byokTestCalls      []nodeservicesinternal.ByokTestRequest
	byokModels         []nodeservicesinternal.ByokModel
	kitCalls           []roomagent.LocalModelsKitActionCommand
	telemetrySnap      nodeservicesinternal.SystemTelemetrySnapshot
}

func (f *fakeW1AComputers) ActOnLocalModels(_ context.Context, cmd roomagent.LocalModelActionCommand) (*roomagent.LocalModelActionRefusal, error) {
	f.modelActions = append(f.modelActions, cmd)
	return nil, nil
}

func (f *fakeW1AComputers) LocalComputerDownloadSource(_ context.Context, _ roomagent.ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error) {
	pref := f.downloadPref
	if pref == "" {
		pref = nodeservicesinternal.DownloadSourcePreferenceAuto
	}
	region := nodeservicesinternal.DownloadSourceRegionGlobal
	return nodeservicesinternal.DownloadSourceState{Preference: pref, EffectiveRegion: &region}, nil
}

func (f *fakeW1AComputers) SetLocalComputerDownloadSource(_ context.Context, _ roomagent.ModelSourceTarget, pref nodeservicesinternal.DownloadSourcePreference) (nodeservicesinternal.DownloadSourceState, error) {
	f.downloadPref = pref
	region := nodeservicesinternal.DownloadSourceRegionGlobal
	if pref == nodeservicesinternal.DownloadSourcePreferenceCn {
		region = nodeservicesinternal.DownloadSourceRegionCn
	}
	return nodeservicesinternal.DownloadSourceState{Preference: pref, EffectiveRegion: &region}, nil
}

func (f *fakeW1AComputers) RedetectLocalComputerDownloadSource(_ context.Context, _ roomagent.ModelSourceTarget) (nodeservicesinternal.DownloadSourceState, error) {
	f.downloadPref = nodeservicesinternal.DownloadSourcePreferenceAuto
	region := nodeservicesinternal.DownloadSourceRegionGlobal
	return nodeservicesinternal.DownloadSourceState{Preference: f.downloadPref, EffectiveRegion: &region}, nil
}

func (f *fakeW1AComputers) LocalComputerModelSource(_ context.Context, _ roomagent.ModelSourceTarget) (nodeservicesinternal.ModelSourceStatus, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.modelSourceStatus, nil
}

func (f *fakeW1AComputers) ApplyLocalComputerModelSource(_ context.Context, _ roomagent.ModelSourceTarget, cmd nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error) {
	f.applyCalls.Add(1)
	f.mu.Lock()
	hook := f.onApplyModelSource
	f.mu.Unlock()
	if hook != nil {
		return hook(cmd)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	f.modelSourceStatus.Mode = cmd.Mode
	if cmd.Runtime != nil {
		f.modelSourceStatus.Runtime = *cmd.Runtime
	}
	if cmd.LocalModelId != nil {
		f.modelSourceStatus.RuntimeModel = "localmodels/" + *cmd.LocalModelId
	} else if cmd.Byok != nil {
		f.modelSourceStatus.RuntimeModel = cmd.Byok.ModelId
	}
	return f.modelSourceStatus, nil
}

func (f *fakeW1AComputers) TestLocalComputerByok(_ context.Context, _ roomagent.ModelSourceTarget, req nodeservicesinternal.ByokTestRequest) (nodeservicesinternal.ByokTestResult, error) {
	f.byokTestCalls = append(f.byokTestCalls, req)
	return nodeservicesinternal.ByokTestResult{
		Ok:            true,
		Protocol:      req.Byok.Protocol,
		Url:           req.Byok.BaseUrl + req.Byok.Path + req.Byok.Endpoint,
		ModelId:       req.Byok.ModelId,
		ContextWindow: 128000,
	}, nil
}

func (f *fakeW1AComputers) ListLocalComputerByokModels(_ context.Context, _ roomagent.ModelSourceTarget, ep nodeservicesinternal.ByokEndpointInput) (nodeservicesinternal.ByokModelList, error) {
	f.byokListCalls = append(f.byokListCalls, ep)
	models := f.byokModels
	if len(models) == 0 {
		models = []nodeservicesinternal.ByokModel{{Id: "gpt-4.1-mini"}}
	}
	return nodeservicesinternal.ByokModelList{
		Url:    ep.BaseUrl + ep.Path + "/models?secret=should_strip",
		Models: models,
	}, nil
}

func (f *fakeW1AComputers) ActOnLocalModelsKit(_ context.Context, cmd roomagent.LocalModelsKitActionCommand) (roomagent.LocalModelsKitActionResult, error) {
	f.kitCalls = append(f.kitCalls, cmd)
	return roomagent.LocalModelsKitActionResult{Accepted: true}, nil
}

func (f *fakeW1AComputers) LocalComputerSystemTelemetry(_ context.Context, _ roomagent.SystemTelemetryTarget) (nodeservicesinternal.SystemTelemetrySnapshot, error) {
	return f.telemetrySnap, nil
}

type fakeW1AModelsReader struct {
	computer agentruntimestate.LocalComputer
	record   agentruntimestate.LocalModelsRecord
}

func (f fakeW1AModelsReader) GetLocalComputer(_ context.Context, _ string) (agentruntimestate.LocalComputer, error) {
	return f.computer, nil
}

func (f fakeW1AModelsReader) LocalModels(_ context.Context, _, _, _ string) (agentruntimestate.LocalModelsRecord, error) {
	return f.record, nil
}

func newW1ATestApp(t *testing.T, computers *fakeW1AComputers, modelsSnap []byte) (*App, *[]typedcard.DecisionCommand) {
	t.Helper()
	now := time.Now().UTC()
	computer := agentruntimestate.LocalComputer{
		ComputerID:  "lc_test_1",
		DisplayName: "Mac Studio",
		Status:      "online",
		LastSeenAt:  &now,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	auth := agentauth.Authorization{
		Principal: &agentcredential.Principal{
			TenantID:       "tenant_1",
			AgentID:        "agent_1",
			AgentActorID:   "actor_agent_1",
			AgentType:      "anotherme",
			SponsorActorID: "actor_sponsor_1",
		},
		SponsorAccountID: "acct_host_1",
		RoomID:           "room_1",
		PolicyMode:       agentcredential.PolicyModeDefault,
	}
	var createdCards []typedcard.DecisionCommand
	app := &App{
		agentAuth:                stubCliFacadeAuthorizer{auth: auth},
		localAiLab:               localailab.NewService(nil),
		localComputers:           computers,
		cliActions:               NewCliActionRegistry(),
		hostOwnerAccountResolver: func(context.Context) (string, error) { return "acct_host_1", nil },
		agentPlacementResolver: func(context.Context, string, string) (string, string, error) {
			return computer.ComputerID, computer.Owner.OwnerActorID, nil
		},
		localComputerGetter:  func(context.Context, string) (agentruntimestate.LocalComputer, error) { return computer, nil },
		cliConfirmationRoom:  func(context.Context, agentauth.Authorization) (string, error) { return "room_1", nil },
		cliOwnershipVerifier: func(context.Context, string, string, string, string) error { return nil },
		cliCreateDecision: func(_ context.Context, _, _, _ string, _ []byte, cmd typedcard.DecisionCommand) (typedcard.CreateResult, error) {
			createdCards = append(createdCards, cmd)
			exp := time.Now().UTC().Add(10 * time.Minute)
			return typedcard.CreateResult{
				DecisionID: "dec_w1a_1",
				MessageID:  "msg_w1a_1",
				ExpiresAt:  &exp,
				Status:     http.StatusCreated,
			}, nil
		},
		localModelRuntimeReader: fakeW1AModelsReader{
			computer: computer,
			record: agentruntimestate.LocalModelsRecord{
				ComputerID:  computer.ComputerID,
				DisplayName: computer.DisplayName,
				Status:      "online",
				LastSeenAt:  &now,
				Owner:       computer.Owner,
				Snapshot:    modelsSnap,
			},
		},
	}
	app.registerW1ACliActionHandlers()
	return app, &createdCards
}

func invokeAgentJSON(handler gin.HandlerFunc, method, target string, body any) *httptest.ResponseRecorder {
	rec := httptest.NewRecorder()
	c, _ := gin.CreateTestContext(rec)
	var reader *bytes.Reader
	if body != nil {
		raw, _ := json.Marshal(body)
		reader = bytes.NewReader(raw)
	} else {
		reader = bytes.NewReader(nil)
	}
	req := httptest.NewRequest(method, target, reader)
	req.Header.Set("Authorization", "Bearer th_run_test")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	c.Request = req
	handler(c)
	return rec
}

func TestW1ARegistersAllTierCExecutors(t *testing.T) {
	t.Parallel()
	app, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	want := []string{
		"mcp.tools_baseline.approve",
		"models.custom.install",
		"models.custom.remove",
		"models.download",
		"models.kit.apply",
		"models.load.force_memory",
		"models.magpie.restore",
		"models.magpie.takeover",
		"models.multimodal.install",
		"models.multimodal.remove",
		"models.remove",
		"models.source.switch",
		"privacy.glossary.remove_or_clear",
		"privacy.policy.downgrade",
		"privacy.vault.clear",
	}
	got := app.cliActions.RegisteredActions()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("registered Tier C actions (%d)=%v want (%d)=%v", len(got), got, len(want), want)
	}
}

func TestW1APrivacyStatusHidesGlossaryPlaintextAndEnforcesTokenBudget(t *testing.T) {
	t.Parallel()
	app, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	// Add a sensitive glossary term first.
	addRec := invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":     "TOP_SECRET_PROJECT_PHOENIX",
		"category": "project_code",
	})
	if addRec.Code != http.StatusOK {
		t.Fatalf("add glossary status=%d body=%s", addRec.Code, addRec.Body.String())
	}
	if strings.Contains(addRec.Body.String(), "TOP_SECRET_PROJECT_PHOENIX") {
		t.Fatalf("add glossary echoed plaintext term: %s", addRec.Body.String())
	}

	statusRec := invokeAgentJSON(app.getAgentPrivacyStatus, http.MethodGet, "/api/agent/v1/privacy/status", nil)
	if statusRec.Code != http.StatusOK {
		t.Fatalf("privacy status=%d body=%s", statusRec.Code, statusRec.Body.String())
	}
	raw := statusRec.Body.String()
	if strings.Contains(raw, "TOP_SECRET_PROJECT_PHOENIX") {
		t.Fatalf("privacy status leaked raw glossary plaintext: %s", raw)
	}
	if len(raw) >= 900 {
		t.Fatalf("privacy status exceeded <250 token budget (len=%d): %s", len(raw), raw)
	}
	var resp teamhubagentapi.AgentPrivacyStatusResponse
	if err := json.Unmarshal(statusRec.Body.Bytes(), &resp); err != nil {
		t.Fatal(err)
	}
	if resp.GlossaryCount != 1 {
		t.Fatalf("glossary_count=%d want 1", resp.GlossaryCount)
	}
}

func TestW1APrivacyPolicyDynamicTierCEscalationAndTOCTOU(t *testing.T) {
	t.Parallel()
	app, cards := newW1ATestApp(t, &fakeW1AComputers{}, nil)

	// 1. Tightening privacy policy (standard -> strict) executes immediately (Tier B).
	tightRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode": "strict",
	})
	if tightRec.Code != http.StatusOK {
		t.Fatalf("tighten status=%d body=%s", tightRec.Code, tightRec.Body.String())
	}
	if len(*cards) != 0 {
		t.Fatalf("tightening policy must not open confirmation card, got %d", len(*cards))
	}

	// 2. Downgrading privacy policy (strict -> off) opens critical Tier C confirmation card.
	downRec := invokeAgentJSON(app.setAgentPrivacyPolicy, http.MethodPost, "/api/agent/v1/privacy/policy", map[string]any{
		"mode":   "off",
		"reason": "Temporarily disable for debugging",
	})
	if downRec.Code != http.StatusOK {
		t.Fatalf("downgrade status=%d body=%s", downRec.Code, downRec.Body.String())
	}
	var receipt CliPendingConfirmationResponse
	if err := json.Unmarshal(downRec.Body.Bytes(), &receipt); err != nil {
		t.Fatal(err)
	}
	if receipt.Status != "pending_confirmation" || receipt.ActionCode != "privacy.policy.downgrade" {
		t.Fatalf("unexpected receipt: %+v", receipt)
	}
	if len(*cards) != 1 {
		t.Fatalf("expected 1 confirmation card, got %d", len(*cards))
	}
	card := (*cards)[0].CliActionConfirmation
	if card.View.RiskLevel != "critical" || len(card.View.RiskFlags) != 1 || card.View.RiskFlags[0] != typedcard.CliActionRiskFlagSecurityDowngrade {
		t.Fatalf("unexpected downgrade view: %+v", card.View)
	}

	// 3. Approving executes the frozen policy downgrade cleanly via 5-step executor.
	reqBytes, _ := json.Marshal(card.Request)
	res, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_w1a_1",
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || res.Status != "succeeded" {
		t.Fatalf("executor status=%q err=%v outcome=%q", res.Status, err, res.Outcome)
	}

	// 4. Re-running with stale ExpectedStateVersion fails Step 5 TOCTOU!
	staleRes, err := app.runCliActionConfirmationDecision(context.Background(), typedcard.ClaimedDecision{
		ID:                 "dec_w1a_2",
		TenantID:           "tenant_1",
		RoomID:             "room_1",
		Kind:               typedcard.DecisionKindCliActionConfirmation,
		RequestedByActorID: "actor_agent_1",
		DeciderActorID:     "actor_sponsor_1",
		Request:            reqBytes,
	})
	if err != nil || staleRes.Status != "failed" || !strings.Contains(staleRes.Outcome, "state_conflict") {
		t.Fatalf("expected TOCTOU state_conflict, got status=%q outcome=%q err=%v", staleRes.Status, staleRes.Outcome, err)
	}

	// 5. Glossary remove masks sensitive term in FrozenDiff (no raw PII leak in Room).
	_ = invokeAgentJSON(app.addAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/add", map[string]any{
		"term":     "SuperSecretSSN1234",
		"category": "pii",
	})
	rmRec := invokeAgentJSON(app.removeAgentPrivacyGlossaryTerm, http.MethodPost, "/api/agent/v1/privacy/glossary/remove", map[string]any{
		"term": "SuperSecretSSN1234",
	})
	if rmRec.Code != http.StatusOK {
		t.Fatalf("glossary remove status=%d body=%s", rmRec.Code, rmRec.Body.String())
	}
	rmCard := (*cards)[1].CliActionConfirmation
	diffJSON, _ := json.Marshal(rmCard.View.FrozenDiff)
	if strings.Contains(string(diffJSON), "SuperSecretSSN1234") {
		t.Fatalf("glossary remove card leaked raw sensitive term in FrozenDiff: %s", string(diffJSON))
	}
}

func TestW1AModelsByokSSRFAndNoPlaintextAPIKey(t *testing.T) {
	origLookup := lookupByokHostIPs
	t.Cleanup(func() { lookupByokHostIPs = origLookup })

	// 1. Direct SSRF + DNS-rebinding unit checks.
	lookupByokHostIPs = func(_ context.Context, host string) ([]netip.Addr, error) {
		switch host {
		case "api.openai.com":
			return []netip.Addr{netip.MustParseAddr("104.18.6.192")}, nil
		case "rebind.evil.test":
			return []netip.Addr{netip.MustParseAddr("93.184.216.34"), netip.MustParseAddr("169.254.169.254")}, nil
		default:
			return nil, errors.New("nxdomain")
		}
	}

	blockedURLs := []string{
		"http://api.openai.com",
		"https://user:pass@api.openai.com",
		"https://127.0.0.1:8080",
		"https://[::1]/v1",
		"https://169.254.169.254/latest/meta-data",
		"https://10.0.0.5/v1",
		"https://172.16.0.1/v1",
		"https://192.168.1.10/v1",
		"https://100.64.0.1/v1",
		"https://localhost/v1",
		"https://ollama.local/v1",
		"https://metadata.google.internal",
		"https://rebind.evil.test/v1",
		"https://[64:ff9b::169.254.169.254]/v1",
		"https://[64:ff9b:1::a9fe:a9fe]/v1",
		"https://[2002:a9fe:a9fe::1]/v1",
		"https://[fec0::1]/v1",
		"https://[2001::1]/v1",
		"https://[64:ff9b::7f00:1%25en0]/v1",
		"https://[::1%25lo0]/v1",
	}
	for _, raw := range blockedURLs {
		if err := validateByokProbeBaseURL(context.Background(), raw); err == nil {
			t.Errorf("expected SSRF block for %q", raw)
		}
	}
	for _, rawAddr := range []string{
		"64:ff9b::169.254.169.254",
		"64:ff9b:1::a9fe:a9fe",
		"2002:a9fe:a9fe::1",
		"fec0::1",
		"2001::1",
		"64:ff9b::7f00:1%en0",
		"1.1.1.1%en0",
	} {
		if addr, err := netip.ParseAddr(rawAddr); err == nil && isPublicRoutableByokAddr(addr) {
			t.Errorf("isPublicRoutableByokAddr(%q) = true, want false", rawAddr)
		}
	}
	if err := validateByokProbeBaseURL(context.Background(), "https://api.openai.com/v1"); err != nil {
		t.Fatalf("expected public HTTPS URL to pass, got %v", err)
	}

	// 2. Plaintext api_key or base_url in request body must be rejected (400).
	proto := nodeservicesinternal.ByokProtocolOpenaiChat
	base := "https://api.openai.com"
	path := "/v1"
	modelID := "gpt-4.1-mini"
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeByok,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: modelID,
			Byok: nodeservicesinternal.ByokSummary{
				Configured: true,
				KeySaved:   true,
				Protocol:   &proto,
				BaseUrl:    &base,
				Path:       &path,
				ModelId:    &modelID,
			},
		},
	}
	app, _ := newW1ATestApp(t, computers, nil)

	badKeyRec := invokeAgentJSON(app.testAgentByokModelSource, http.MethodPost, "/api/agent/v1/models/byok/test", map[string]any{
		"api_key": "sk-should-be-rejected",
	})
	if badKeyRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 when api_key is passed, got %d body=%s", badKeyRec.Code, badKeyRec.Body.String())
	}

	// 3. Valid saved-source probe forwards ReuseSavedKey=true and ApiKey=nil.
	okTestRec := invokeAgentJSON(app.testAgentByokModelSource, http.MethodPost, "/api/agent/v1/models/byok/test", map[string]any{})
	if okTestRec.Code != http.StatusOK {
		t.Fatalf("expected 200 for valid saved BYOK probe, got %d body=%s", okTestRec.Code, okTestRec.Body.String())
	}
	if len(computers.byokTestCalls) != 1 || computers.byokTestCalls[0].Byok.ApiKey != nil ||
		computers.byokTestCalls[0].Byok.ReuseSavedKey == nil || !*computers.byokTestCalls[0].Byok.ReuseSavedKey {
		t.Fatalf("unexpected BYOK test forwarding: %+v", computers.byokTestCalls)
	}

	// 4. List BYOK strips query string from returned URL.
	listRec := invokeAgentJSON(app.listAgentByokModels, http.MethodPost, "/api/agent/v1/models/byok/list", map[string]any{})
	if listRec.Code != http.StatusOK || strings.Contains(listRec.Body.String(), "should_strip") {
		t.Fatalf("unexpected BYOK list response: code=%d body=%s", listRec.Code, listRec.Body.String())
	}
}

func TestW1AModelsLoadForceMemoryAndSourceSwitchAlignment(t *testing.T) {
	t.Parallel()
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeLocal,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "localmodels/qwen3-4b:Q4_K_M",
		},
	}
	app, cards := newW1ATestApp(t, computers, nil)

	// Load without --force executes immediately (Tier B).
	loadRec := invokeAgentJSON(app.loadAgentModel, http.MethodPost, "/api/agent/v1/models/load", map[string]any{
		"model_id": "qwen3-4b:Q4_K_M",
	})
	if loadRec.Code != http.StatusOK || len(*cards) != 0 || len(computers.modelActions) != 1 {
		t.Fatalf("load without force failed: code=%d cards=%d actions=%d", loadRec.Code, len(*cards), len(computers.modelActions))
	}

	// Load with --force escalates to models.load.force_memory (Tier C).
	forceRec := invokeAgentJSON(app.loadAgentModel, http.MethodPost, "/api/agent/v1/models/load", map[string]any{
		"model_id": "qwen3-32b:Q4_K_M",
		"force":    true,
	})
	if forceRec.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("force load failed: code=%d cards=%d body=%s", forceRec.Code, len(*cards), forceRec.Body.String())
	}
	if (*cards)[0].CliActionConfirmation.Request.ActionCode != "models.load.force_memory" {
		t.Fatalf("expected models.load.force_memory, got %q", (*cards)[0].CliActionConfirmation.Request.ActionCode)
	}

	// models switch opens critical + security_downgrade card.
	switchRec := invokeAgentJSON(app.switchAgentModelSource, http.MethodPost, "/api/agent/v1/models/switch", map[string]any{
		"mode":    "subscription",
		"runtime": "claude",
	})
	if switchRec.Code != http.StatusOK || len(*cards) != 2 {
		t.Fatalf("models switch failed: code=%d cards=%d body=%s", switchRec.Code, len(*cards), switchRec.Body.String())
	}
	swCard := (*cards)[1].CliActionConfirmation
	if swCard.Request.ActionCode != "models.source.switch" || swCard.View.RiskLevel != "critical" ||
		len(swCard.View.RiskFlags) != 1 || swCard.View.RiskFlags[0] != typedcard.CliActionRiskFlagSecurityDowngrade {
		t.Fatalf("unexpected models.source.switch card: req=%+v view=%+v", swCard.Request, swCard.View)
	}
}

func TestW1ASystemStatusAndModelsBudgets(t *testing.T) {
	t.Parallel()
	pressure := nodeservicesinternal.SystemTelemetryMemoryPressureNormal
	thermal := nodeservicesinternal.SystemTelemetryThermalStateNominal
	freeDisk := int64(150 * 1024 * 1024 * 1024)
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeLocal,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "localmodels/qwen3-4b:Q4_K_M",
		},
		telemetrySnap: nodeservicesinternal.SystemTelemetrySnapshot{
			Hardware: nodeservicesinternal.SystemTelemetryHardware{
				Memory: nodeservicesinternal.SystemTelemetryMemory{
					TotalBytes:     24 * 1024 * 1024 * 1024,
					UsedBytes:      11 * 1024 * 1024 * 1024,
					MemoryPressure: &pressure,
				},
				Disk:    nodeservicesinternal.SystemTelemetryDisk{FreeBytes: &freeDisk},
				Thermal: nodeservicesinternal.SystemTelemetryThermal{State: &thermal},
			},
			Inference: nodeservicesinternal.SystemTelemetryInference{
				Bottleneck:   nodeservicesinternal.SystemTelemetryBottleneck{Kind: nodeservicesinternal.SystemTelemetryBottleneckHealthy},
				LoadedModels: []nodeservicesinternal.SystemTelemetryLoadedModel{{}},
			},
		},
	}
	engine := httpapi.LocalModelEngineLlamaCpp
	display := "Qwen3 4B"
	modelsSnap, _ := json.Marshal(storedLocalModelsSnapshot{
		Available: true,
		Pools:     []httpapi.LocalModelPool{{Id: "unified", Kind: "unified", TotalBytes: 24 << 30, UsedBytes: 12 << 30}},
		Models: []httpapi.LocalModel{
			{Id: "qwen3-4b:Q4_K_M", Name: "Qwen3 4B", DisplayName: &display, State: httpapi.LocalModelStateLoaded, Quant: "Q4_K_M", DownloadBytes: 2_600_000_000, ContextTokens: 32768, Fit: httpapi.LocalModelFit("fits"), Engine: &engine},
			{Id: "llama3-8b:Q4_K_M", Name: "Llama3 8B", State: httpapi.LocalModelStateIdle, Quant: "Q4_K_M", DownloadBytes: 4_800_000_000, ContextTokens: 8192, Fit: httpapi.LocalModelFit("fits"), Engine: &engine},
			{Id: "qwen3-72b:Q4_K_M", Name: "Qwen3 72B", State: httpapi.LocalModelStateAbsent, Quant: "Q4_K_M", DownloadBytes: 42_000_000_000, ContextTokens: 32768, Fit: httpapi.LocalModelFit("too_large")},
		},
	})
	app, _ := newW1ATestApp(t, computers, modelsSnap)

	sysRec := invokeAgentJSON(app.getAgentSystemStatus, http.MethodGet, "/api/agent/v1/system/status", nil)
	if sysRec.Code != http.StatusOK {
		t.Fatalf("system status=%d body=%s", sysRec.Code, sysRec.Body.String())
	}
	var sysObj map[string]any
	if err := json.Unmarshal(sysRec.Body.Bytes(), &sysObj); err != nil {
		t.Fatal(err)
	}
	if len(sysObj) != 10 {
		t.Fatalf("system status must have exactly 10 fields, got %d: %s", len(sysObj), sysRec.Body.String())
	}
	if len(sysRec.Body.String()) >= 900 {
		t.Fatalf("system status exceeded <250 token budget: len=%d", len(sysRec.Body.String()))
	}

	msRec := invokeAgentJSON(app.getAgentModelsStatus, http.MethodGet, "/api/agent/v1/models/status", nil)
	if msRec.Code != http.StatusOK || len(msRec.Body.String()) >= 900 {
		t.Fatalf("models status code=%d len=%d body=%s", msRec.Code, len(msRec.Body.String()), msRec.Body.String())
	}

	mlRec := invokeAgentJSON(app.listAgentModels, http.MethodGet, "/api/agent/v1/models/list", nil)
	if mlRec.Code != http.StatusOK || len(mlRec.Body.String()) >= 1400 {
		t.Fatalf("models list code=%d len=%d body=%s", mlRec.Code, len(mlRec.Body.String()), mlRec.Body.String())
	}
	var mlResp teamhubagentapi.AgentModelsListResponse
	if err := json.Unmarshal(mlRec.Body.Bytes(), &mlResp); err != nil {
		t.Fatal(err)
	}
	if mlResp.StateFilter != teamhubagentapi.AgentModelsListStateFilterActive || mlResp.ReturnedCount != 2 {
		t.Fatalf("expected default active filter returning 2 models (excluding absent), got %+v", mlResp)
	}
}

func TestW1AMagpieRealDaemonContractAndListLimits(t *testing.T) {
	// Build a realistic LocalGatewayStatus and 30-item LocalGatewayModelList
	// matching contracts/openapi/components/local-gateway.yaml.
	rawModels := make([]map[string]any, 0, 30)
	for i := range 30 {
		rawModels = append(rawModels, map[string]any{
			"id":             fmt.Sprintf("magpie/model-%02d", i+1),
			"display_name":   fmt.Sprintf("Model %02d", i+1),
			"owned_by":       "omlx",
			"reasoning":      i%2 == 0,
			"context_window": 32768,
			"is_local_hint":  true,
			"local_backend":  "omlx",
		})
	}
	fakeDaemon := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		w.Header().Set("Content-Type", "application/json")
		switch body["action"] {
		case "local_gateway_status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"provider":                  "extgw-magpie",
					"enabled":                   true,
					"port":                      8421,
					"port_source":               "default",
					"taken_over_runtimes":       []string{"pi", "claude"},
					"fallback_policy":           "local_omlx",
					"airlock_active":            true,
					"proxy_running":             true,
					"active_leases":             2,
					"model_count":               30,
					"has_pre_takeover_snapshot": true,
					"probe": map[string]any{
						"ready":       true,
						"code":        "ready",
						"port":        8421,
						"port_source": "default",
					},
				},
			})
		case "local_gateway_models":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"result": map[string]any{
					"provider":    "extgw-magpie",
					"port":        8421,
					"port_source": "default",
					"total":       30,
					"models":      rawModels,
				},
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer fakeDaemon.Close()

	baseURL := "https://api.openai.com/v1"
	protocol := nodeservicesinternal.ByokProtocolOpenaiChat
	byokModels := make([]nodeservicesinternal.ByokModel, 0, 30)
	for i := range 30 {
		byokModels = append(byokModels, nodeservicesinternal.ByokModel{Id: fmt.Sprintf("byok-model-%02d", i+1)})
	}
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeByok,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "gpt-4.1-mini",
			Byok: nodeservicesinternal.ByokSummary{
				Configured: true,
				KeySaved:   true,
				BaseUrl:    &baseURL,
				Protocol:   &protocol,
			},
		},
		byokModels: byokModels,
	}
	app, cards := newW1ATestApp(t, computers, nil)
	app.cfg.NodeServicesURL = fakeDaemon.URL
	app.cfg.NodeServicesInternalToken = "test-internal-token"

	// 1. Real LocalGatewayStatus projection reads proxy_running/probe.ready, enabled, taken_over_runtimes.
	statusRec := invokeAgentJSON(app.getAgentMagpieStatus, http.MethodGet, "/api/agent/v1/models/magpie/status", nil)
	if statusRec.Code != http.StatusOK {
		t.Fatalf("magpie status=%d body=%s", statusRec.Code, statusRec.Body.String())
	}
	var st teamhubagentapi.AgentModelsMagpieStatusResponse
	if err := json.Unmarshal(statusRec.Body.Bytes(), &st); err != nil {
		t.Fatal(err)
	}
	if !st.Running || !st.ActiveTakeover || st.Port == nil || *st.Port != 8421 ||
		len(st.Runtimes) != 2 || st.Runtimes[0] != "claude" || st.Runtimes[1] != "pi" ||
		st.FallbackPolicy == nil || *st.FallbackPolicy != "local_omlx" ||
		st.AirlockActive == nil || !*st.AirlockActive ||
		st.ModelCount == nil || *st.ModelCount != 30 ||
		st.ProbeCode == nil || *st.ProbeCode != "ready" {
		t.Fatalf("unexpected real Magpie status projection: %+v", st)
	}

	// Probe-only readiness (proxy_running=false, probe.ready=true) must still report running=true.
	probeOnly := projectAgentMagpieStatus("lc_test_1", map[string]any{
		"enabled":       false,
		"proxy_running": false,
		"probe":         map[string]any{"ready": true, "code": "ready", "port": 11435},
	})
	if !probeOnly.Running || probeOnly.ActiveTakeover || probeOnly.Port == nil || *probeOnly.Port != 11435 {
		t.Fatalf("unexpected probe-only Magpie projection: %+v", probeOnly)
	}

	// 2. Real LocalGatewayModel projection + default limit 20 & custom limit 5.
	modelsRec := invokeAgentJSON(app.listAgentMagpieModels, http.MethodGet, "/api/agent/v1/models/magpie/models", nil)
	if modelsRec.Code != http.StatusOK {
		t.Fatalf("magpie models=%d body=%s", modelsRec.Code, modelsRec.Body.String())
	}
	var mm teamhubagentapi.AgentModelsMagpieModelsResponse
	if err := json.Unmarshal(modelsRec.Body.Bytes(), &mm); err != nil {
		t.Fatal(err)
	}
	if len(mm.Models) != 20 || mm.Total != 30 || !mm.Truncated {
		t.Fatalf("expected default limit=20 of 30 truncated, got len=%d total=%d truncated=%v", len(mm.Models), mm.Total, mm.Truncated)
	}
	first := mm.Models[0]
	if first.OwnedBy == nil || *first.OwnedBy != "omlx" ||
		first.IsLocalHint == nil || !*first.IsLocalHint ||
		first.LocalBackend == nil || *first.LocalBackend != "omlx" ||
		!first.Reasoning || first.ContextWindow == nil || *first.ContextWindow != 32768 {
		t.Fatalf("real LocalGatewayModel fields lost in projection: %+v", first)
	}
	limitRec := invokeAgentJSON(app.listAgentMagpieModels, http.MethodGet, "/api/agent/v1/models/magpie/models?limit=5", nil)
	if limitRec.Code != http.StatusOK {
		t.Fatalf("magpie models ?limit=5 failed: %d", limitRec.Code)
	}
	var mm5 teamhubagentapi.AgentModelsMagpieModelsResponse
	_ = json.Unmarshal(limitRec.Body.Bytes(), &mm5)
	if len(mm5.Models) != 5 || mm5.Total != 30 || !mm5.Truncated {
		t.Fatalf("expected 5 of 30, got len=%d total=%d truncated=%v", len(mm5.Models), mm5.Total, mm5.Truncated)
	}
	badLimitRec := invokeAgentJSON(app.listAgentMagpieModels, http.MethodGet, "/api/agent/v1/models/magpie/models?limit=101", nil)
	if badLimitRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for limit=101, got %d", badLimitRec.Code)
	}

	// 3. Real LocalGatewayFallbackPolicy enum (fail_fast | local_omlx | direct); reject invented values.
	for _, validPolicy := range []string{"fail_fast", "local_omlx", "direct"} {
		rec := invokeAgentJSON(app.takeoverAgentMagpieGateway, http.MethodPost, "/api/agent/v1/models/magpie/takeover", map[string]any{
			"runtimes":        []string{"claude"},
			"fallback_policy": validPolicy,
		})
		if rec.Code != http.StatusOK {
			t.Fatalf("expected valid fallback_policy %q to succeed, got %d: %s", validPolicy, rec.Code, rec.Body.String())
		}
	}
	if len(*cards) != 3 {
		t.Fatalf("expected 3 takeover confirmation cards, got %d", len(*cards))
	}
	badPolicyRec := invokeAgentJSON(app.takeoverAgentMagpieGateway, http.MethodPost, "/api/agent/v1/models/magpie/takeover", map[string]any{
		"fallback_policy": "strict_local",
	})
	if badPolicyRec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid fallback_policy strict_local, got %d", badPolicyRec.Code)
	}

	// 4. BYOK list default limit=20 and custom limit=5.
	origLookup := lookupByokHostIPs
	lookupByokHostIPs = func(_ context.Context, _ string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
	}
	t.Cleanup(func() { lookupByokHostIPs = origLookup })

	byokRec := invokeAgentJSON(app.listAgentByokModels, http.MethodPost, "/api/agent/v1/models/byok/list", map[string]any{})
	if byokRec.Code != http.StatusOK {
		t.Fatalf("byok list=%d body=%s", byokRec.Code, byokRec.Body.String())
	}
	var bl teamhubagentapi.AgentModelsByokListResponse
	_ = json.Unmarshal(byokRec.Body.Bytes(), &bl)
	if len(bl.Models) != 20 || bl.Total != 30 || !bl.Truncated {
		t.Fatalf("expected default byok limit=20 of 30, got len=%d total=%d truncated=%v", len(bl.Models), bl.Total, bl.Truncated)
	}
	byok5Rec := invokeAgentJSON(app.listAgentByokModels, http.MethodPost, "/api/agent/v1/models/byok/list", map[string]any{"limit": 5})
	if byok5Rec.Code != http.StatusOK {
		t.Fatalf("byok list limit=5=%d", byok5Rec.Code)
	}
	var bl5 teamhubagentapi.AgentModelsByokListResponse
	_ = json.Unmarshal(byok5Rec.Body.Bytes(), &bl5)
	if len(bl5.Models) != 5 || bl5.Total != 30 || !bl5.Truncated {
		t.Fatalf("expected byok limit=5 of 30, got len=%d total=%d truncated=%v", len(bl5.Models), bl5.Total, bl5.Truncated)
	}
}

func TestW1AExecutorFailClosedAndRoutingDowngradeHardening(t *testing.T) {
	t.Parallel()

	// 1. privacyVaultClearExecutor must fail closed when the Local Computer is offline.
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeLocal,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "localmodels/qwen3-4b:Q4_K_M",
		},
	}
	app, cards := newW1ATestApp(t, computers, nil)
	staleTime := time.Now().UTC().Add(-24 * time.Hour)
	offlineComp := agentruntimestate.LocalComputer{
		ComputerID:  "lc_test_1",
		DisplayName: "Offline Mac",
		Status:      "offline",
		LastSeenAt:  &staleTime,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	app.localComputerGetter = func(context.Context, string) (agentruntimestate.LocalComputer, error) {
		return offlineComp, nil
	}
	vaultParams, _ := json.Marshal(privacyVaultClearParams{SessionID: "sess_1"})
	vaultRes, err := app.privacyVaultClearExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID: "lc_test_1",
		Params:     vaultParams,
	})
	if err != nil || vaultRes.Status != "failed" || vaultRes.Outcome != "local computer is offline" {
		t.Fatalf("offline vault clear must fail closed, got status=%q outcome=%q err=%v", vaultRes.Status, vaultRes.Outcome, err)
	}

	// 2. modelsSourceSwitchExecutor must fail on BusyAgents, SwitchComputerRuntime error, or empty/mismatched status.
	now := time.Now().UTC()
	onlineComp := agentruntimestate.LocalComputer{
		ComputerID:  "lc_test_1",
		DisplayName: "Mac Studio",
		Status:      "online",
		LastSeenAt:  &now,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	app.localComputerGetter = func(context.Context, string) (agentruntimestate.LocalComputer, error) {
		return onlineComp, nil
	}
	switchParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:    "subscription",
		Runtime: "claude",
	})
	switchReq := typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         switchParams,
	}

	app.cliComputerRuntimeSwitcher = func(_ context.Context, _ agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error) {
		return agentregistry.ComputerRuntimeSwitchResult{
			BusyAgents: []agentregistry.BusyComputerAgent{{AgentID: "actor_busy_1", Name: "Coder"}},
		}, nil
	}
	busyRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, switchReq)
	if err != nil || busyRes.Status != "failed" || !strings.Contains(busyRes.Outcome, "busy agent") {
		t.Fatalf("expected busy agents failure, got status=%q outcome=%q err=%v", busyRes.Status, busyRes.Outcome, err)
	}

	app.cliComputerRuntimeSwitcher = func(_ context.Context, _ agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error) {
		return agentregistry.ComputerRuntimeSwitchResult{}, errors.New("db unavailable")
	}
	errRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, switchReq)
	if err != nil || errRes.Status != "failed" || !strings.Contains(errRes.Outcome, "switching agent runtimes failed") {
		t.Fatalf("expected runtime switch error failure, got status=%q outcome=%q err=%v", errRes.Status, errRes.Outcome, err)
	}

	// Empty RuntimeModel returned from ApplyLocalComputerModelSource must fail closed.
	computers.modelSourceStatus.RuntimeModel = ""
	app.cliComputerRuntimeSwitcher = func(_ context.Context, _ agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error) {
		return agentregistry.ComputerRuntimeSwitchResult{UpdatedAgents: 1}, nil
	}
	emptyModelRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, switchReq)
	if err != nil || emptyModelRes.Status != "failed" {
		t.Fatalf("expected empty runtime_model apply to fail, got status=%q outcome=%q err=%v", emptyModelRes.Status, emptyModelRes.Outcome, err)
	}

	// 3. Canonical FrozenDiff keys & enriched CommandPreview on kit apply and magpie takeover.
	kitRec := invokeAgentJSON(app.applyAgentModelsKitUpdate, http.MethodPost, "/api/agent/v1/models/kit/apply", map[string]any{
		"channel":     "beta",
		"force_retry": true,
	})
	if kitRec.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("kit apply failed: code=%d cards=%d", kitRec.Code, len(*cards))
	}
	if !strings.Contains((*cards)[0].CliActionConfirmation.View.CommandPreview, "--force-retry") {
		t.Fatalf("expected --force-retry in kit CommandPreview, got %q", (*cards)[0].CliActionConfirmation.View.CommandPreview)
	}

	mpRec := invokeAgentJSON(app.takeoverAgentMagpieGateway, http.MethodPost, "/api/agent/v1/models/magpie/takeover", map[string]any{
		"runtimes":        []string{"claude", "codex"},
		"port":            8421,
		"fallback_policy": "local_omlx",
	})
	if mpRec.Code != http.StatusOK || len(*cards) != 2 {
		t.Fatalf("magpie takeover failed: code=%d cards=%d", mpRec.Code, len(*cards))
	}
	mpView := (*cards)[1].CliActionConfirmation.View
	if !strings.Contains(mpView.CommandPreview, "--fallback-policy local_omlx") ||
		!strings.Contains(mpView.CommandPreview, "--port 8421") ||
		!strings.Contains(mpView.CommandPreview, "--runtimes claude,codex") {
		t.Fatalf("expected rich Magpie CommandPreview, got %q", mpView.CommandPreview)
	}
	hasGatewayPort := false
	for _, item := range mpView.FrozenDiff {
		if item.Field == "gateway_port" && item.After == "8421" {
			hasGatewayPort = true
		}
	}
	if !hasGatewayPort {
		t.Fatalf("expected canonical gateway_port diff key, got %+v", mpView.FrozenDiff)
	}
}

func TestW1AModelsSwitchBulkModelEffortAndOnBusyPolicies(t *testing.T) {
	t.Parallel()
	now := time.Now().UTC()
	diagnostics := json.RawMessage(`[
		{"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-08T00:00:00Z","models":[
			{"id":"gemini-4-neon","label":"Gemini 4 Neon","allowed_reasoning_effort":["low","medium","high","xhigh"],"default_reasoning_effort":"medium","is_default":true}
		]}
	]`)
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeSubscription,
			Runtime:      nodeservicesinternal.ModelSourceRuntimeAntigravity,
			RuntimeModel: "antigravity-default",
		},
	}
	app, cards := newW1ATestApp(t, computers, nil)
	onlineComp := agentruntimestate.LocalComputer{
		ComputerID:         "lc_test_1",
		DisplayName:        "Mac Studio",
		Status:             "online",
		LastSeenAt:         &now,
		RuntimeDiagnostics: diagnostics,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	app.localComputerGetter = func(context.Context, string) (agentruntimestate.LocalComputer, error) {
		return onlineComp, nil
	}

	// 1. Valid Antigravity + Gemini 4 Neon + XHigh + defer produces rich confirmation card without Irreversible flag.
	rec := invokeAgentJSON(app.switchAgentModelSource, http.MethodPost, "/api/agent/v1/models/switch", map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "xhigh",
		"on_busy":          "defer",
	})
	if rec.Code != http.StatusOK || len(*cards) != 1 {
		t.Fatalf("antigravity defer switch failed: code=%d cards=%d body=%s", rec.Code, len(*cards), rec.Body.String())
	}
	card := (*cards)[0].CliActionConfirmation
	wantPreview := "teamhub models switch --mode subscription --runtime antigravity --model gemini-4-neon --effort xhigh --on-busy defer"
	if card.View.CommandPreview != wantPreview {
		t.Fatalf("CommandPreview = %q, want %q", card.View.CommandPreview, wantPreview)
	}
	for _, flag := range card.View.RiskFlags {
		if flag == typedcard.CliActionRiskFlagIrreversible {
			t.Fatalf("defer policy must not mark Irreversible risk flag: %+v", card.View.RiskFlags)
		}
	}

	// 2. Invalid effort or conflicting force_terminate + defer fail fast with 400.
	badEffortRec := invokeAgentJSON(app.switchAgentModelSource, http.MethodPost, "/api/agent/v1/models/switch", map[string]any{
		"mode":             "subscription",
		"runtime":          "antigravity",
		"model":            "gemini-4-neon",
		"reasoning_effort": "ultra",
	})
	if badEffortRec.Code != http.StatusBadRequest {
		t.Fatalf("unsupported effort code=%d body=%s, want 400", badEffortRec.Code, badEffortRec.Body.String())
	}
	conflictRec := invokeAgentJSON(app.switchAgentModelSource, http.MethodPost, "/api/agent/v1/models/switch", map[string]any{
		"mode":            "subscription",
		"runtime":         "antigravity",
		"on_busy":         "defer",
		"force_terminate": true,
	})
	if conflictRec.Code != http.StatusBadRequest {
		t.Fatalf("conflicting force_terminate+defer code=%d body=%s, want 400", conflictRec.Code, conflictRec.Body.String())
	}

	// 3. Executor passes explicit Model, ReasoningEffort, BusyPolicy=defer and returns deferred summary.
	var captured agentregistry.ComputerRuntimeSwitch
	app.cliComputerRuntimeSwitcher = func(_ context.Context, input agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error) {
		captured = input
		return agentregistry.ComputerRuntimeSwitchResult{
			UpdatedAgents: 3,
			DeferredAgents: []agentregistry.AffectedComputerAgent{
				{ActorID: "actor_busy", AgentID: "agent_busy", Name: "Coder"},
			},
		}, nil
	}
	execRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, card.Request)
	if err != nil || execRes.Status != "succeeded" {
		t.Fatalf("executor defer failed: status=%q outcome=%q err=%v", execRes.Status, execRes.Outcome, err)
	}
	if captured.RuntimeType != "antigravity" || captured.Model != "gemini-4-neon" || captured.ReasoningEffort != "xhigh" || captured.BusyPolicy != agentregistry.BusyAgentPolicyDefer {
		t.Fatalf("unexpected SwitchComputerRuntime input: %+v", captured)
	}
	dataMap, ok := execRes.Data.(map[string]any)
	if !ok || dataMap["deferred_agent_count"] != 1 || dataMap["updated_agent_count"] != 3 || dataMap["reasoning_effort"] != "xhigh" {
		t.Fatalf("unexpected executor result data: %+v", execRes.Data)
	}
}

func TestW1AModelsSourceSwitchHardening717(t *testing.T) {
	t.Parallel()

	now := time.Now().UTC()
	diagnostics := json.RawMessage(`[
		{
			"type":"antigravity","status":"ready","protocol":"acp","checked_at":"2026-12-08T00:00:00Z",
			"models":[
				{"id":"gemini-4-neon","label":"Gemini 4 Neon","allowed_reasoning_effort":["low","medium","high","xhigh"],"default_reasoning_effort":"medium","is_default":true},
				{"id":"gemini-flash-plain","label":"Gemini Flash Plain","allowed_reasoning_effort":[]}
			]
		},
		{
			"type":"claude","status":"not_installed","protocol":"stream-json","checked_at":"2026-12-08T00:00:00Z"
		}
	]`)

	byokBase := "https://api.example.com"
	byokProto := nodeservicesinternal.ByokProtocolOpenaiChat
	byokModel := "gpt-4.1-mini"
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeByok,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "localmodels-byok/" + byokModel,
			Byok: nodeservicesinternal.ByokSummary{
				Configured: true,
				KeySaved:   true,
				BaseUrl:    &byokBase,
				Protocol:   &byokProto,
				ModelId:    &byokModel,
			},
		},
	}
	app, _ := newW1ATestApp(t, computers, nil)
	onlineComp := agentruntimestate.LocalComputer{
		ComputerID:         "lc_test_1",
		DisplayName:        "Mac Studio",
		Status:             "online",
		LastSeenAt:         &now,
		RuntimeDiagnostics: diagnostics,
		Owner: agentruntimestate.LocalComputerOwner{
			TenantID:     "tenant_1",
			OwnerActorID: "actor_sponsor_1",
		},
	}
	app.localComputerGetter = func(context.Context, string) (agentruntimestate.LocalComputer, error) {
		return onlineComp, nil
	}

	// 1. Bug #4: byok and local reject invalid reasoning_effort in both HTTP request & CLI executor.
	for _, payload := range []map[string]any{
		{"mode": "byok", "runtime": "pi", "reasoning_effort": "bad\n!@#$"},
		{"mode": "local", "local_model_id": "qwen3-4b:Q4_K_M", "reasoning_effort": "high\r\n"},
	} {
		rec := invokeAgentJSON(app.switchAgentModelSource, http.MethodPost, "/api/agent/v1/models/switch", payload)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("expected 400 for invalid reasoning_effort %+v, got %d body=%s", payload, rec.Code, rec.Body.String())
		}
	}
	badExecParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:            "local",
		LocalModelID:    "qwen3-4b:Q4_K_M",
		ReasoningEffort: "bad\n!@#$",
	})
	badExecRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         badExecParams,
	})
	if err != nil || badExecRes.Status != "failed" || computers.applyCalls.Load() != 0 {
		t.Fatalf("executor must reject invalid effort before host apply: res=%+v err=%v applyCalls=%d", badExecRes, err, computers.applyCalls.Load())
	}

	// 2. Bug #2: Partial/scoped subscription switches ("selected" & "follow_default")
	// do NOT overwrite global host model-source.json (applyCalls stays 0) and fail closed when runtime is not ready.
	var captured agentregistry.ComputerRuntimeSwitch
	app.cliComputerRuntimeSwitcher = func(_ context.Context, input agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error) {
		captured = input
		return agentregistry.ComputerRuntimeSwitchResult{UpdatedAgents: 1}, nil
	}
	selectedParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:            "subscription",
		Runtime:         "antigravity",
		Model:           "gemini-4-neon",
		ReasoningEffort: "xhigh",
		AgentScope:      "selected",
		AgentIDs:        []string{"actor_selected_1"},
		OnBusy:          "defer",
	})
	selRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         selectedParams,
	})
	if err != nil || selRes.Status != "succeeded" {
		t.Fatalf("selected subscription switch failed: res=%+v err=%v", selRes, err)
	}
	if computers.applyCalls.Load() != 0 {
		t.Fatalf("selected subscription switch must not call ApplyLocalComputerModelSource, got %d calls", computers.applyCalls.Load())
	}
	if captured.Scope != agentregistry.ComputerAgentScopeSelected || captured.Model != "gemini-4-neon" || captured.ReasoningEffort != "xhigh" {
		t.Fatalf("unexpected selected switch input: %+v", captured)
	}

	unreadyParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:       "subscription",
		Runtime:    "claude",
		AgentScope: "follow_default",
	})
	unreadyRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         unreadyParams,
	})
	if err != nil || unreadyRes.Status != "failed" || computers.applyCalls.Load() != 0 {
		t.Fatalf("unready scoped runtime must fail closed without host apply: res=%+v err=%v applyCalls=%d", unreadyRes, err, computers.applyCalls.Load())
	}

	// 3. Bug #3: Omitted model + reasoning_effort="xhigh" preserves pre-validated "gemini-4-neon"
	// even when ApplyLocalComputerModelSource returns fallback "gemini-flash-plain" (no effort support).
	computers.onApplyModelSource = func(_ nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error) {
		return nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeSubscription,
			Runtime:      nodeservicesinternal.ModelSourceRuntimeAntigravity,
			RuntimeModel: "gemini-flash-plain",
		}, nil
	}
	omittedModelParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:            "subscription",
		Runtime:         "antigravity",
		ReasoningEffort: "xhigh",
		OnBusy:          "defer",
	})
	omittedRes, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         omittedModelParams,
	})
	if err != nil || omittedRes.Status != "succeeded" {
		t.Fatalf("omitted model + xhigh must preserve preModel instead of failing post-apply: res=%+v err=%v", omittedRes, err)
	}
	if captured.Model != "gemini-4-neon" || captured.ReasoningEffort != "xhigh" {
		t.Fatalf("expected preserved preModel gemini-4-neon/xhigh, got %+v", captured)
	}

	// 4. Bug #1: CLI modelsSourceSwitchExecutor serializes with Web via acquireModelSourceSwitchLock.
	var activeApplies atomic.Int32
	var maxConcurrent atomic.Int32
	applyEntered := make(chan struct{}, 2)
	computers.onApplyModelSource = func(_ nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error) {
		cur := activeApplies.Add(1)
		for {
			prev := maxConcurrent.Load()
			if cur <= prev || maxConcurrent.CompareAndSwap(prev, cur) {
				break
			}
		}
		select {
		case applyEntered <- struct{}{}:
		default:
		}
		time.Sleep(40 * time.Millisecond)
		activeApplies.Add(-1)
		return nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeSubscription,
			Runtime:      nodeservicesinternal.ModelSourceRuntimeAntigravity,
			RuntimeModel: "gemini-4-neon",
		}, nil
	}
	// Hold the computer lock as if a Web POST /model-source is in flight.
	releaseWebLock, err := app.acquireModelSourceSwitchLock(context.Background(), "lc_test_1")
	if err != nil {
		t.Fatalf("acquireModelSourceSwitchLock: %v", err)
	}
	cliDone := make(chan typedcard.DecisionResult, 1)
	go func() {
		res, _ := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
			ComputerID:     "lc_test_1",
			SponsorActorID: "actor_sponsor_1",
			Params:         omittedModelParams,
		})
		cliDone <- res
	}()
	select {
	case <-applyEntered:
		t.Fatal("CLI executor bypassed acquireModelSourceSwitchLock while Web lock was held")
	case <-time.After(50 * time.Millisecond):
	}
	releaseWebLock()
	select {
	case res := <-cliDone:
		if res.Status != "succeeded" {
			t.Fatalf("CLI switch after lock release failed: %+v", res)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for CLI switch after lock release")
	}
	if maxConcurrent.Load() != 1 {
		t.Fatalf("maxConcurrent applies = %d, want 1", maxConcurrent.Load())
	}
}

func TestW1AModelsByokSelectorLengthRejectedBeforeCardAndApply(t *testing.T) {
	origLookup := lookupByokHostIPs
	t.Cleanup(func() { lookupByokHostIPs = origLookup })
	lookupByokHostIPs = func(_ context.Context, host string) ([]netip.Addr, error) {
		if host == "api.openai.com" {
			return []netip.Addr{netip.MustParseAddr("104.18.6.192")}, nil
		}
		return nil, errors.New("nxdomain")
	}

	proto := nodeservicesinternal.ByokProtocolOpenaiChat
	base := "https://api.openai.com"
	path := "/v1"
	endpoint := "/chat/completions"
	defaultModel := "gpt-4.1-mini"
	applyCalls := 0
	computers := &fakeW1AComputers{
		modelSourceStatus: nodeservicesinternal.ModelSourceStatus{
			Mode:         nodeservicesinternal.ModelSourceModeByok,
			Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
			RuntimeModel: "localmodels-byok/" + defaultModel,
			Byok: nodeservicesinternal.ByokSummary{
				Configured: true,
				KeySaved:   true,
				Protocol:   &proto,
				BaseUrl:    &base,
				Path:       &path,
				Endpoint:   &endpoint,
				ModelId:    &defaultModel,
			},
		},
		onApplyModelSource: func(_ nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error) {
			applyCalls++
			return nodeservicesinternal.ModelSourceStatus{
				Mode:         nodeservicesinternal.ModelSourceModeByok,
				Runtime:      nodeservicesinternal.ModelSourceRuntimePi,
				RuntimeModel: "localmodels-byok/" + strings.Repeat("x", 104), // 121 chars from legacy daemon
			}, nil
		},
	}
	app, _ := newW1ATestApp(t, computers, nil)
	switchCalls := 0
	app.cliComputerRuntimeSwitcher = func(_ context.Context, _ agentregistry.ComputerRuntimeSwitch) (agentregistry.ComputerRuntimeSwitchResult, error) {
		switchCalls++
		return agentregistry.ComputerRuntimeSwitchResult{}, nil
	}

	// 1. Contract server must reject a 104-char BYOK model_id (121-char qualified
	//    selector) with HTTP 400 BEFORE creating any confirmation card.
	overLimitID := strings.Repeat("m", 104)
	rec := invokeAgentJSON(app.switchAgentModelSource, http.MethodPost, "/api/agent/v1/models/source", map[string]any{
		"mode":     "byok",
		"model_id": overLimitID,
	})
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for 104-char BYOK model_id, got %d body=%s", rec.Code, rec.Body.String())
	}

	// 2. W1A executor must reject a 104-char BYOK model_id BEFORE calling
	//    ApplyLocalComputerModelSource or SwitchComputerRuntime.
	overParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:    "byok",
		ModelID: overLimitID,
		OnBusy:  "defer",
	})
	res, err := app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         overParams,
	})
	if err != nil || res.Status != "failed" {
		t.Fatalf("expected W1A executor failure for 104-char BYOK model_id, got res=%+v err=%v", res, err)
	}
	if applyCalls != 0 || switchCalls != 0 {
		t.Fatalf("oversized BYOK model_id mutated state: applyCalls=%d switchCalls=%d", applyCalls, switchCalls)
	}

	// 3. Even if a legacy Daemon returns a 121-char RuntimeModel for a valid 103-char
	//    request, W1A executor must fail closed before calling SwitchComputerRuntime.
	okParams, _ := json.Marshal(modelsSourceSwitchParams{
		Mode:    "byok",
		ModelID: strings.Repeat("m", 103),
		OnBusy:  "defer",
	})
	res, err = app.modelsSourceSwitchExecutor().Execute(context.Background(), typedcard.ClaimedDecision{}, typedcard.CliActionConfirmationRequest{
		ComputerID:     "lc_test_1",
		SponsorActorID: "actor_sponsor_1",
		Params:         okParams,
	})
	if err != nil || res.Status != "failed" {
		t.Fatalf("expected W1A executor failure when daemon returns 121-char RuntimeModel, got res=%+v err=%v", res, err)
	}
	if switchCalls != 0 {
		t.Fatalf("expected 0 SwitchComputerRuntime calls when daemon returned 121-char RuntimeModel, got %d", switchCalls)
	}
}
