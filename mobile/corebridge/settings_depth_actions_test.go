package corebridge

import (
	"encoding/json"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startConnectedSettingsDepthRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
	t.Helper()
	srv, err := testutil.NewFakeServer(false)
	if err != nil {
		t.Fatalf("NewFakeServer: %v", err)
	}
	t.Cleanup(srv.Close)
	srv.SeedAllFixtures()

	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })

	loginPayload, _ := json.Marshal(map[string]any{
		"url":              srv.URL,
		"email":            "alex@linger.dev",
		"password":         "linger-pass",
		"allow_plain_http": true,
	})
	loginReq, _ := json.Marshal(ActionRequest{ID: "r_login", Type: "auth.loginDirect", Payload: loginPayload})
	if raw, dErr := rt.Dispatch(loginReq); dErr != nil {
		t.Fatalf("auth.loginDirect: %v (%s)", dErr, string(raw))
	}
	return rt, srv
}

func startDemoSettingsDepthRuntime(t *testing.T) *Runtime {
	t.Helper()
	cfg, _ := json.Marshal(StartConfig{
		DataDir:  t.TempDir(),
		CacheDir: t.TempDir(),
		DemoMode: true,
	})
	rt, err := StartWithOptions(cfg, newFakeHostBridge(), StartOptions{CoalesceWindow: 5 * time.Millisecond})
	if err != nil {
		t.Fatalf("StartWithOptions demo: %v", err)
	}
	t.Cleanup(func() { _ = rt.Stop() })
	return rt
}

func dispatchSettingsDepthJSON(t *testing.T, rt *Runtime, actionType string, payload any) (ActionResponse, json.RawMessage, string, error) {
	t.Helper()
	var rawPayload json.RawMessage
	if payload != nil {
		b, err := json.Marshal(payload)
		if err != nil {
			t.Fatalf("marshal payload %s: %v", actionType, err)
		}
		rawPayload = b
	}
	reqBytes, err := json.Marshal(ActionRequest{
		ID:      "req_" + actionType,
		Type:    actionType,
		Payload: rawPayload,
	})
	if err != nil {
		t.Fatalf("marshal request %s: %v", actionType, err)
	}
	respBytes, dErr := rt.Dispatch(reqBytes)
	var envelope struct {
		V       int             `json:"v"`
		ID      string          `json:"id,omitempty"`
		OK      bool            `json:"ok"`
		Rev     uint64          `json:"rev"`
		Code    string          `json:"code,omitempty"`
		Message string          `json:"message,omitempty"`
		Data    json.RawMessage `json:"data,omitempty"`
	}
	if err := json.Unmarshal(respBytes, &envelope); err != nil {
		t.Fatalf("unmarshal response %s (%s): %v", actionType, string(respBytes), err)
	}
	return ActionResponse{
		V:       envelope.V,
		ID:      envelope.ID,
		OK:      envelope.OK,
		Rev:     envelope.Rev,
		Code:    envelope.Code,
		Message: envelope.Message,
	}, envelope.Data, string(respBytes), dErr
}

func TestSettingsDepthRulesRealHost(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedSettingsDepthRuntime(t)

	resp, raw, _, err := dispatchSettingsDepthJSON(t, rt, "settings.rules.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("settings.rules.list failed: err=%v resp=%+v", err, resp)
	}
	var book SettingsRulesDTO
	if err := json.Unmarshal(raw, &book); err != nil {
		t.Fatalf("decode rules: %v", err)
	}
	if len(book.Rules) == 0 {
		t.Fatalf("expected seeded rules from FakeServer")
	}

	var shadowID, activeID string
	for _, rule := range book.Rules {
		if rule.Status == "shadow" && shadowID == "" {
			shadowID = rule.ID
		} else if rule.Status != "shadow" && activeID == "" {
			activeID = rule.ID
		}
	}
	if shadowID == "" || activeID == "" {
		t.Fatalf("expected both shadow and active seeded rules, got %+v", book.Rules)
	}

	// Promote shadow rule.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.promote", map[string]any{"rule_id": shadowID})
	if err != nil || !resp.OK {
		t.Fatalf("settings.rules.promote failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &book); err != nil {
		t.Fatalf("decode promoted book: %v", err)
	}
	for _, r := range book.Rules {
		if r.ID == shadowID && r.Status != "active" {
			t.Fatalf("expected promoted rule %s active, got %q", shadowID, r.Status)
		}
	}

	// Pin, edit, mandate, delete.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.pin", map[string]any{"rule_id": activeID, "pinned": true})
	if err != nil || !resp.OK {
		t.Fatalf("settings.rules.pin failed: err=%v resp=%+v", err, resp)
	}
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.edit", map[string]any{
		"rule_id": activeID,
		"text":    "Always summarize release risks before standup.",
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.rules.edit failed: err=%v resp=%+v", err, resp)
	}
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.mandate", map[string]any{
		"rule_id": activeID,
		"mandate": "create_and_delegate",
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.rules.mandate failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &book); err != nil {
		t.Fatalf("decode mandate book: %v", err)
	}
	foundEdited := false
	for _, r := range book.Rules {
		if r.ID == activeID {
			foundEdited = true
			if !r.Pinned || r.Mandate != "create_and_delegate" || r.Text != "Always summarize release risks before standup." {
				t.Fatalf("unexpected edited rule state: %+v", r)
			}
		}
	}
	if !foundEdited {
		t.Fatalf("edited rule %s missing from rule book", activeID)
	}

	// Invalid mandate is rejected.
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.mandate", map[string]any{
		"rule_id": activeID,
		"mandate": "invalid_mandate",
	})
	if err == nil || resp.OK || resp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for invalid mandate, got err=%v resp=%+v", err, resp)
	}

	// Delete rule.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.delete", map[string]any{"rule_id": activeID})
	if err != nil || !resp.OK {
		t.Fatalf("settings.rules.delete failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &book); err != nil {
		t.Fatalf("decode delete book: %v", err)
	}
	for _, r := range book.Rules {
		if r.ID == activeID {
			t.Fatalf("expected deleted rule %s removed", activeID)
		}
	}
}

func TestSettingsDepthProfileRealHost(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedSettingsDepthRuntime(t)

	resp, raw, _, err := dispatchSettingsDepthJSON(t, rt, "settings.profile.get", nil)
	if err != nil || !resp.OK {
		t.Fatalf("settings.profile.get failed: err=%v resp=%+v", err, resp)
	}
	var prof SettingsProfileDTO
	if err := json.Unmarshal(raw, &prof); err != nil {
		t.Fatalf("decode profile: %v", err)
	}
	if prof.Account == nil || prof.Personal == nil || prof.Personal.Current == nil {
		t.Fatalf("expected account and personal profile seeded, got %+v", prof)
	}

	// Save account profile.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.profile.saveAccount", map[string]any{
		"name":         "Alex Builder",
		"organization": "Linger Labs",
		"bio":          "Shipping Hybrid v2",
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.profile.saveAccount failed: err=%v resp=%+v", err, resp)
	}
	var acctRes SettingsProfileAccountResultDTO
	if err := json.Unmarshal(raw, &acctRes); err != nil {
		t.Fatalf("decode saveAccount: %v", err)
	}
	if acctRes.Account.Name != "Alex Builder" || acctRes.Account.Organization != "Linger Labs" {
		t.Fatalf("unexpected saved account: %+v", acctRes.Account)
	}

	// Save personal profile markdown.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.profile.savePersonal", map[string]any{
		"base_revision_id": prof.Personal.Current.ID,
		"markdown":         "# Updated Profile\n\n- Prefers concise bullet diffs.",
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.profile.savePersonal failed: err=%v resp=%+v", err, resp)
	}
	var ppRes SettingsProfilePersonalResultDTO
	if err := json.Unmarshal(raw, &ppRes); err != nil {
		t.Fatalf("decode savePersonal: %v", err)
	}
	if !strings.Contains(ppRes.Revision.Markdown, "Updated Profile") {
		t.Fatalf("unexpected saved personal revision: %+v", ppRes.Revision)
	}

	// Delete an insight if present.
	if len(prof.Insights) > 0 {
		insID := prof.Insights[0].ID
		resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.profile.deleteInsight", map[string]any{
			"insight_id": insID,
		})
		if err != nil || !resp.OK {
			t.Fatalf("settings.profile.deleteInsight failed: err=%v resp=%+v", err, resp)
		}
		var delRes SettingsProfileInsightDeleteDTO
		if err := json.Unmarshal(raw, &delRes); err != nil {
			t.Fatalf("decode deleteInsight: %v", err)
		}
		if !delRes.Deleted || delRes.InsightID != insID {
			t.Fatalf("unexpected deleteInsight result: %+v", delRes)
		}
	}
}

func TestSettingsDepthIntegrationsRealHostAndZeroSecretEcho(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedSettingsDepthRuntime(t)

	resp, raw, _, err := dispatchSettingsDepthJSON(t, rt, "settings.integrations.get", nil)
	if err != nil || !resp.OK {
		t.Fatalf("settings.integrations.get failed: err=%v resp=%+v", err, resp)
	}
	var integ SettingsIntegrationsDTO
	if err := json.Unmarshal(raw, &integ); err != nil {
		t.Fatalf("decode integrations: %v", err)
	}
	if len(integ.Connections) == 0 || len(integ.WebSearch.Backends) == 0 || integ.VoicePolicy == nil {
		t.Fatalf("expected connections, web search, and voice policy seeded, got %+v", integ)
	}

	conn := integ.Connections[0]

	// Check connection status.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.checkConnection", map[string]any{
		"connection_id": conn.ID,
		"revision":      conn.Revision,
	})
	if err != nil || !resp.OK {
		t.Fatalf("checkConnection failed: err=%v resp=%+v", err, resp)
	}
	var connRes SettingsConnectionResultDTO
	if err := json.Unmarshal(raw, &connRes); err != nil {
		t.Fatalf("decode checkConnection: %v", err)
	}

	// Toggle auto reminders.
	nextRem := !connRes.Connection.AutoReminders
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.toggleAutoReminders", map[string]any{
		"connection_id": conn.ID,
		"enabled":       nextRem,
	})
	if err != nil || !resp.OK {
		t.Fatalf("toggleAutoReminders failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &connRes); err != nil {
		t.Fatalf("decode toggleAutoReminders: %v", err)
	}
	if connRes.Connection.AutoReminders != nextRem {
		t.Fatalf("expected auto_reminders=%v, got %v", nextRem, connRes.Connection.AutoReminders)
	}

	// List & update agent grants.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.grants.list", map[string]any{
		"connection_id": conn.ID,
	})
	if err != nil || !resp.OK {
		t.Fatalf("grants.list failed: err=%v resp=%+v", err, resp)
	}
	var grants SettingsConnectionGrantsDTO
	if err := json.Unmarshal(raw, &grants); err != nil {
		t.Fatalf("decode grants.list: %v", err)
	}
	if len(grants.Agents) > 0 {
		ag := grants.Agents[0]
		resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.grants.set", map[string]any{
			"connection_id":  conn.ID,
			"agent_actor_id": ag.AgentActorID,
			"granted":        true,
			"write_policy":   "always_ask",
		})
		if err != nil || !resp.OK {
			t.Fatalf("grants.set failed: err=%v resp=%+v", err, resp)
		}
		var grantRes SettingsConnectionGrantSetDTO
		if err := json.Unmarshal(raw, &grantRes); err != nil {
			t.Fatalf("decode grants.set: %v", err)
		}
		if !grantRes.Agent.Granted || grantRes.Agent.WritePolicy != "always_ask" {
			t.Fatalf("unexpected grant set response: %+v", grantRes.Agent)
		}
	}

	// Save & delete Web Search key — verify secret is NEVER echoed in response JSON.
	const searchSecret = "sk-super-secret-search-key-987654321"
	var keyBackendID string
	for _, b := range integ.WebSearch.Backends {
		if !b.Keyless {
			keyBackendID = b.ID
			break
		}
	}
	if keyBackendID == "" {
		t.Fatalf("expected at least one non-keyless web search backend")
	}
	resp, _, fullJSON, err := dispatchSettingsDepthJSON(t, rt, "settings.integrations.search.saveKey", map[string]any{
		"backend_id": keyBackendID,
		"api_key":    searchSecret,
	})
	if err != nil || !resp.OK {
		t.Fatalf("search.saveKey failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(fullJSON, searchSecret) {
		t.Fatalf("SECURITY VIOLATION: search.saveKey echoed raw secret in response: %s", fullJSON)
	}

	// Set & clear default web search.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.search.setDefault", map[string]any{
		"backend_id": keyBackendID,
	})
	if err != nil || !resp.OK {
		t.Fatalf("search.setDefault failed: err=%v resp=%+v", err, resp)
	}
	var wsRes SettingsWebSearchMutationDTO
	if err := json.Unmarshal(raw, &wsRes); err != nil {
		t.Fatalf("decode search.setDefault: %v", err)
	}
	if wsRes.DefaultSearch != keyBackendID {
		t.Fatalf("expected default_search=%q, got %q", keyBackendID, wsRes.DefaultSearch)
	}

	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.search.deleteKey", map[string]any{
		"backend_id": keyBackendID,
	})
	if err != nil || !resp.OK {
		t.Fatalf("search.deleteKey failed: err=%v resp=%+v", err, resp)
	}

	// Save voice provider key — verify secret is NEVER echoed.
	const voiceSecret = "sk-soniox-secret-never-echo-55555"
	resp, raw, fullJSON, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.voice.saveKey", map[string]any{
		"provider": "soniox",
		"api_key":  voiceSecret,
	})
	if err != nil || !resp.OK {
		t.Fatalf("voice.saveKey failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(fullJSON, voiceSecret) {
		t.Fatalf("SECURITY VIOLATION: voice.saveKey echoed raw secret in response: %s", fullJSON)
	}
	var voiceRes SettingsVoiceKeyMutationDTO
	if err := json.Unmarshal(raw, &voiceRes); err != nil {
		t.Fatalf("decode voice.saveKey: %v", err)
	}
	if voiceRes.Provider != "soniox" || !voiceRes.KeyStatus.Configured {
		t.Fatalf("unexpected voice.saveKey response: %+v", voiceRes)
	}

	// Disconnect connection.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.disconnectConnection", map[string]any{
		"connection_id": conn.ID,
		"revision":      connRes.Connection.Revision,
	})
	if err != nil || !resp.OK {
		t.Fatalf("disconnectConnection failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &connRes); err != nil {
		t.Fatalf("decode disconnectConnection: %v", err)
	}
	if connRes.Connection.Status != "disconnected" {
		t.Fatalf("expected disconnected status, got %q", connRes.Connection.Status)
	}
}

func TestSettingsDepthEdgeAIRealStore(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedSettingsDepthRuntime(t)

	// 1. Get initial edge status.
	resp, raw, _, err := dispatchSettingsDepthJSON(t, rt, "settings.edge.get", nil)
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.get failed: err=%v resp=%+v", err, resp)
	}
	var edge SettingsEdgeDTO
	if err := json.Unmarshal(raw, &edge); err != nil {
		t.Fatalf("decode edge.get: %v", err)
	}
	if len(edge.Status.Models) != 4 {
		t.Fatalf("expected 4 curated edge models, got %d", len(edge.Status.Models))
	}

	// 2. Enable Edge AI.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.setEnabled", map[string]any{"enabled": true})
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.setEnabled failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &edge); err != nil {
		t.Fatalf("decode edge.setEnabled: %v", err)
	}
	if !edge.Prefs.Enabled || !edge.Status.Enabled {
		t.Fatalf("expected edge AI enabled")
	}

	// 3. Update guardrails & scenarios.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.setPrefs", map[string]any{
		"backend":                  "builtin",
		"max_memory_mb":            2048,
		"min_battery_percent":      15,
		"thermal_guard":            "strict",
		"secret_guard_mode":        "warn",
		"voice_structure_disabled": true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.setPrefs failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &edge); err != nil {
		t.Fatalf("decode edge.setPrefs: %v", err)
	}
	if edge.Prefs.Backend != "builtin" || edge.Prefs.MaxMemoryMB != 2048 || edge.Prefs.MinBatteryPercent != 15 ||
		edge.Prefs.ThermalGuard != "strict" || edge.Prefs.SecretGuardMode != "warn" || !edge.Prefs.VoiceStructureDisabled {
		t.Fatalf("unexpected edge prefs after setPrefs: %+v", edge.Prefs)
	}

	// 4. Load & Unload model.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.loadModel", map[string]any{
		"model_id": string(edgemodel.ModelTinyText05B),
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.loadModel failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(raw, &edge); err != nil {
		t.Fatalf("decode edge.loadModel: %v", err)
	}
	foundLoaded := false
	for _, m := range edge.Status.Models {
		if m.ID == edgemodel.ModelTinyText05B && m.State == edgemodel.ModelStateLoaded {
			foundLoaded = true
		}
	}
	if !foundLoaded {
		t.Fatalf("expected %s loaded", edgemodel.ModelTinyText05B)
	}

	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.unloadModel", map[string]any{
		"model_id": string(edgemodel.ModelTinyText05B),
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.unloadModel failed: err=%v resp=%+v", err, resp)
	}

	// 5. Probe bridge & reindex cache embeddings.
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.probeBridge", map[string]any{
		"bridge_url": "http://127.0.0.1:1",
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.probeBridge failed: err=%v resp=%+v", err, resp)
	}

	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.reindex", nil)
	if err != nil || !resp.OK {
		t.Fatalf("settings.edge.reindex failed: err=%v resp=%+v", err, resp)
	}
	var reidx SettingsEdgeReindexDTO
	if err := json.Unmarshal(raw, &reidx); err != nil {
		t.Fatalf("decode edge.reindex: %v", err)
	}
	if reidx.ReindexedCount < 0 {
		t.Fatalf("unexpected reindexed count: %d", reidx.ReindexedCount)
	}
}

func TestSettingsDepthPrivacyRouterRealHost(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedSettingsDepthRuntime(t)

	resp, raw, fullJSON, err := dispatchSettingsDepthJSON(t, rt, "settings.privacy.overview", nil)
	if err != nil || !resp.OK {
		t.Fatalf("settings.privacy.overview failed: err=%v resp=%+v", err, resp)
	}
	// Raw glossary strings must never appear in mobile response JSON.
	if strings.Contains(fullJSON, `"glossary":[`) {
		t.Fatalf("SECURITY VIOLATION: raw glossary array leaked into overview JSON: %s", fullJSON)
	}
	var ov SettingsPrivacyOverviewDTO
	if err := json.Unmarshal(raw, &ov); err != nil {
		t.Fatalf("decode privacy.overview: %v", err)
	}
	if ov.ComputerID == "" || ov.Overview == nil {
		t.Fatalf("expected privacy overview populated, got %+v", ov)
	}

	// Update privacy policy mode & classifier toggle.
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.privacy.updatePolicy", map[string]any{
		"computer_id":              ov.ComputerID,
		"mode":                     "strict",
		"local_classifier_enabled": false,
	})
	if err != nil || !resp.OK {
		t.Fatalf("settings.privacy.updatePolicy failed: err=%v resp=%+v", err, resp)
	}
	var polRes SettingsPrivacyPolicyResultDTO
	if err := json.Unmarshal(raw, &polRes); err != nil {
		t.Fatalf("decode updatePolicy: %v", err)
	}
	if polRes.Policy.Mode != "strict" || polRes.Policy.LocalClassifierEnabled {
		t.Fatalf("unexpected updated policy: %+v", polRes.Policy)
	}

	// Submit a pending decision if seeded.
	if len(ov.Overview.PendingDecisions) > 0 {
		decID := ov.Overview.PendingDecisions[0].DecisionID
		resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.privacy.decide", map[string]any{
			"computer_id": ov.ComputerID,
			"decision_id": decID,
			"choice":      "pseudonymize_and_send",
		})
		if err != nil || !resp.OK {
			t.Fatalf("settings.privacy.decide failed: err=%v resp=%+v", err, resp)
		}
		var decRes SettingsPrivacyDecisionResultDTO
		if err := json.Unmarshal(raw, &decRes); err != nil {
			t.Fatalf("decode privacy.decide: %v", err)
		}
		if !decRes.Submitted || decRes.DecisionID != decID {
			t.Fatalf("unexpected privacy.decide result: %+v", decRes)
		}
	}
}

func TestSettingsDepthDemoModeFullLifecycleAndConcurrency(t *testing.T) {
	t.Parallel()
	rt := startDemoSettingsDepthRuntime(t)

	// 1. Rules
	resp, raw, _, err := dispatchSettingsDepthJSON(t, rt, "settings.rules.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo rules.list failed: %v %+v", err, resp)
	}
	var rules SettingsRulesDTO
	if err := json.Unmarshal(raw, &rules); err != nil || !rules.Demo || len(rules.Rules) < 2 {
		t.Fatalf("unexpected demo rules: err=%v dto=%+v", err, rules)
	}
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.rules.promote", map[string]any{"rule_id": "rule_shadow_1"})
	if err != nil || !resp.OK {
		t.Fatalf("demo rules.promote failed: %v", err)
	}

	// 2. Profile
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.profile.get", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo profile.get failed: %v", err)
	}
	var prof SettingsProfileDTO
	if err := json.Unmarshal(raw, &prof); err != nil || !prof.Demo || prof.Account == nil || prof.Personal == nil {
		t.Fatalf("unexpected demo profile: %v %+v", err, prof)
	}
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.profile.savePersonal", map[string]any{
		"base_revision_id": prof.Personal.Current.ID,
		"markdown":         "# Demo Revised",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo profile.savePersonal failed: %v", err)
	}
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.profile.deleteInsight", map[string]any{"insight_id": "ins_1"})
	if err != nil || !resp.OK {
		t.Fatalf("demo profile.deleteInsight failed: %v", err)
	}

	// 3. Integrations (with secret no-echo check)
	const demoKey = "sk-demo-secret-key-000111222"
	resp, _, fullJSON, err := dispatchSettingsDepthJSON(t, rt, "settings.integrations.search.saveKey", map[string]any{
		"backend_id": "exa",
		"api_key":    demoKey,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo search.saveKey failed: %v", err)
	}
	if strings.Contains(fullJSON, demoKey) {
		t.Fatalf("SECURITY VIOLATION: demo search.saveKey echoed secret")
	}
	resp, _, fullJSON, err = dispatchSettingsDepthJSON(t, rt, "settings.integrations.voice.saveKey", map[string]any{
		"provider": "xai",
		"api_key":  demoKey,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo voice.saveKey failed: %v", err)
	}
	if strings.Contains(fullJSON, demoKey) {
		t.Fatalf("SECURITY VIOLATION: demo voice.saveKey echoed secret")
	}

	// 4. Edge AI
	resp, raw, _, err = dispatchSettingsDepthJSON(t, rt, "settings.edge.reindex", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo edge.reindex failed: %v", err)
	}
	var reidx SettingsEdgeReindexDTO
	if err := json.Unmarshal(raw, &reidx); err != nil || !reidx.Demo || reidx.ReindexedCount == 0 {
		t.Fatalf("unexpected demo reindex: %v %+v", err, reidx)
	}

	// 5. Privacy Router
	resp, _, _, err = dispatchSettingsDepthJSON(t, rt, "settings.privacy.decide", map[string]any{
		"computer_id": "comp_studio_mac",
		"decision_id": "dec_airlock_1",
		"choice":      "fallback_local",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo privacy.decide failed: %v", err)
	}

	// 6. Push configure — verify token is masked and raw token is never echoed.
	const rawPushToken = "fcm_demo_registration_token_super_secret_abcdef123456"
	resp, raw, fullJSON, err = dispatchSettingsDepthJSON(t, rt, "push.configure", map[string]any{
		"enabled":      true,
		"replies":      true,
		"decisions":    true,
		"when_active":  false,
		"service_url":  "https://relay.heylinger.com",
		"manual_token": rawPushToken,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo push.configure failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(fullJSON, rawPushToken) {
		t.Fatalf("SECURITY VIOLATION: push.configure echoed raw push token in response")
	}
	var pushState SettingsPushStateDTO
	if err := json.Unmarshal(raw, &pushState); err != nil {
		t.Fatalf("decode push.configure: %v", err)
	}
	if !pushState.PushEnabled || !pushState.Status.GrantActive || pushState.Status.TokenPreview == "" {
		t.Fatalf("unexpected demo push state after configure: %+v", pushState)
	}

	// 6b. Push configure must reject plaintext HTTP, embedded credentials, query/fragment, and control chars.
	for _, badURL := range []string{
		"http://push.example.invalid",
		"http://127.0.0.1:8080",
		"https://alice:hunter2@push.example.invalid",
		"https://push.example.invalid?token=leak999",
		"https://push.example.invalid\r\n",
	} {
		badResp, _, badJSON, badErr := dispatchSettingsDepthJSON(t, rt, "push.configure", map[string]any{
			"enabled":     true,
			"service_url": badURL,
		})
		if badErr == nil || badResp.OK || badResp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("push.configure(%q) = (ok=%v code=%q err=%v), want INVALID_PAYLOAD failure", badURL, badResp.OK, badResp.Code, badErr)
		}
		if strings.Contains(badJSON, "hunter2") || strings.Contains(badJSON, "leak999") {
			t.Fatalf("SECURITY VIOLATION: push.configure(%q) echoed secret in response: %s", badURL, badJSON)
		}
	}
	// Verify stored demo push_service_url remained intact after rejected attempts.
	checkResp, checkRaw, _, checkErr := dispatchSettingsDepthJSON(t, rt, "settings.push.get", nil)
	if checkErr != nil || !checkResp.OK {
		t.Fatalf("settings.push.get after invalid configure failed: err=%v resp=%+v", checkErr, checkResp)
	}
	var afterPush SettingsPushStateDTO
	if err := json.Unmarshal(checkRaw, &afterPush); err != nil {
		t.Fatalf("decode settings.push.get: %v", err)
	}
	if afterPush.PushServiceURL != "https://relay.heylinger.com" {
		t.Fatalf("demo PushServiceURL mutated after rejected configure: %q", afterPush.PushServiceURL)
	}

	// Concurrent reads/writes under -race detector.
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.rules.list", nil)
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.profile.get", nil)
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.integrations.get", nil)
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.edge.get", nil)
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.privacy.overview", nil)
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.push.get", nil)
			_, _, _, _ = dispatchSettingsDepthJSON(t, rt, "settings.edge.setPrefs", map[string]any{
				"max_memory_mb": 512 + (idx%3)*512,
			})
		}(i)
	}
	wg.Wait()
}

func TestSettingsDepthPushConfigureRejectsInvalidServiceURLRealHost(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedSettingsDepthRuntime(t)
	for _, badURL := range []string{
		"http://push.example.invalid",
		"http://127.0.0.1:8080",
		"https://alice:hunter2@push.example.invalid",
		"https://push.example.invalid?token=leak999",
		"https://push.example.invalid\r\n",
	} {
		resp, _, fullJSON, err := dispatchSettingsDepthJSON(t, rt, "push.configure", map[string]any{
			"enabled":      true,
			"service_url":  badURL,
			"manual_token": "ExpoPushToken[should_not_persist_1234]",
		})
		if err == nil || resp.OK || resp.Code != "INVALID_PAYLOAD" {
			t.Fatalf("real-host push.configure(%q) = (ok=%v code=%q err=%v), want INVALID_PAYLOAD failure", badURL, resp.OK, resp.Code, err)
		}
		if strings.Contains(fullJSON, "hunter2") || strings.Contains(fullJSON, "leak999") || strings.Contains(fullJSON, "should_not_persist_1234") {
			t.Fatalf("SECURITY VIOLATION: real-host push.configure(%q) leaked secret: %s", badURL, fullJSON)
		}
	}
	checkResp, checkRaw, _, checkErr := dispatchSettingsDepthJSON(t, rt, "settings.push.get", nil)
	if checkErr != nil || !checkResp.OK {
		t.Fatalf("settings.push.get failed: err=%v resp=%+v", checkErr, checkResp)
	}
	var st SettingsPushStateDTO
	if err := json.Unmarshal(checkRaw, &st); err != nil {
		t.Fatalf("decode settings.push.get: %v", err)
	}
	if st.Status.TokenPreview != "" || st.PushEnabled {
		t.Fatalf("rejected push.configure unexpectedly mutated real-host state: %+v", st)
	}
}
