package app

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"testing"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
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
	modelActions      []roomagent.LocalModelActionCommand
	downloadPref      nodeservicesinternal.DownloadSourcePreference
	modelSourceStatus nodeservicesinternal.ModelSourceStatus
	byokListCalls     []nodeservicesinternal.ByokEndpointInput
	byokTestCalls     []nodeservicesinternal.ByokTestRequest
	kitCalls          []roomagent.LocalModelsKitActionCommand
	telemetrySnap     nodeservicesinternal.SystemTelemetrySnapshot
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
	return f.modelSourceStatus, nil
}

func (f *fakeW1AComputers) ApplyLocalComputerModelSource(_ context.Context, _ roomagent.ModelSourceTarget, cmd nodeservicesinternal.ModelSourceApplyCommand) (nodeservicesinternal.ModelSourceStatus, error) {
	f.modelSourceStatus.Mode = nodeservicesinternal.ModelSourceMode(cmd.Mode)
	if cmd.Runtime != nil {
		f.modelSourceStatus.Runtime = nodeservicesinternal.ModelSourceRuntime(*cmd.Runtime)
	}
	if cmd.LocalModelId != nil {
		f.modelSourceStatus.RuntimeModel = "localmodels/" + string(*cmd.LocalModelId)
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
	return nodeservicesinternal.ByokModelList{
		Url: ep.BaseUrl + ep.Path + "/models?secret=should_strip",
		Models: []nodeservicesinternal.ByokModel{
			{Id: "gpt-4.1-mini"},
		},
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

func TestW1ARegistersAllElevenTierCExecutors(t *testing.T) {
	t.Parallel()
	app, _ := newW1ATestApp(t, &fakeW1AComputers{}, nil)
	want := []string{
		"models.download",
		"models.kit.apply",
		"models.load.force_memory",
		"models.magpie.restore",
		"models.magpie.takeover",
		"models.remove",
		"models.source.switch",
		"privacy.glossary.remove_or_clear",
		"privacy.policy.downgrade",
		"privacy.routing.downgrade",
		"privacy.vault.clear",
	}
	got := app.cliActions.RegisteredActions()
	if strings.Join(got, ",") != strings.Join(want, ",") {
		t.Fatalf("registered Tier C actions=%v want %v", got, want)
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

func TestW1APrivacyPolicyAndRoutingDynamicTierCEscalationAndTOCTOU(t *testing.T) {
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

	// 5. Privacy routing downgrade (local_only -> cloud_direct) escalates to Tier C with HostOwnerRequired.
	rtRec := invokeAgentJSON(app.setAgentPrivacyRouting, http.MethodPost, "/api/agent/v1/privacy/routing/set", map[string]any{
		"task_kind": "background_memory",
		"tier":      "cloud_direct",
	})
	if rtRec.Code != http.StatusOK {
		t.Fatalf("routing downgrade status=%d body=%s", rtRec.Code, rtRec.Body.String())
	}
	if len(*cards) != 2 {
		t.Fatalf("expected routing downgrade card, got %d", len(*cards))
	}
	rtCard := (*cards)[1].CliActionConfirmation
	if rtCard.Request.ActionCode != "privacy.routing.downgrade" || !rtCard.Request.HostOwnerRequired || rtCard.View.RiskLevel != "critical" {
		t.Fatalf("unexpected routing card: req=%+v view=%+v", rtCard.Request, rtCard.View)
	}

	// 6. Glossary remove masks sensitive term in FrozenDiff (no raw PII leak in Room).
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
	rmCard := (*cards)[2].CliActionConfirmation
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
	}
	for _, raw := range blockedURLs {
		if err := validateByokProbeBaseURL(context.Background(), raw); err == nil {
			t.Errorf("expected SSRF block for %q", raw)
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
