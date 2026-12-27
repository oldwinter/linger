package corebridge

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/testutil"
)

func startConnectedOpsRuntime(t *testing.T) (*Runtime, *testutil.FakeServer) {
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

func startDemoOpsRuntime(t *testing.T) *Runtime {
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

func dispatchOpsJSON(t *testing.T, rt *Runtime, actionType string, payload any) (ActionResponse, json.RawMessage, error) {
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
	}, envelope.Data, dErr
}

func TestOpsAgentsAndSkillsLifecycleRealHost(t *testing.T) {
	t.Parallel()
	rt, _ := startConnectedOpsRuntime(t)

	// 1. ops.agents.list returns seeded agents, availability, skill manifests, and avatars.
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.agents.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.list failed: err=%v resp=%+v", err, resp)
	}
	var listed OpsAgentsListDTO
	if err := json.Unmarshal(rawData, &listed); err != nil {
		t.Fatalf("decode ops.agents.list: %v", err)
	}
	if len(listed.Agents) == 0 || len(listed.SkillManifests) == 0 {
		t.Fatalf("expected seeded agents and skill manifests, got agents=%d skills=%d", len(listed.Agents), len(listed.SkillManifests))
	}
	if len(listed.AgentAvailability) == 0 {
		t.Fatalf("expected agent availability map populated")
	}

	// 2. ops.agents.create creates a new agent.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.create", map[string]any{
		"name":         "Release Reviewer",
		"description":  "Checks APK and race tests",
		"instructions": "Verify every check gate before release.",
		"model":        "localmodels/qwen3-4b:Q4_K_M",
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.create failed: err=%v resp=%+v", err, resp)
	}
	var created OpsAgentMutationDTO
	if err := json.Unmarshal(rawData, &created); err != nil {
		t.Fatalf("decode ops.agents.create: %v", err)
	}
	if created.Agent.Actor.ID == "" || created.Agent.Actor.DisplayName != "Release Reviewer" {
		t.Fatalf("unexpected created agent: %+v", created.Agent)
	}

	// 3. ops.agents.update updates the agent's details and bumps revision.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.update", map[string]any{
		"agent_id":                        created.Agent.Actor.ID,
		"expected_configuration_revision": created.Agent.ConfigurationRevision,
		"name":                            "Release Reviewer v2",
		"description":                     "Updated description",
		"instructions":                    "Updated instructions",
		"model":                           "claude-3-7-sonnet",
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.update failed: err=%v resp=%+v", err, resp)
	}
	var updated OpsAgentMutationDTO
	if err := json.Unmarshal(rawData, &updated); err != nil {
		t.Fatalf("decode ops.agents.update: %v", err)
	}
	if updated.Agent.Actor.DisplayName != "Release Reviewer v2" || updated.Agent.ConfigurationRevision <= created.Agent.ConfigurationRevision {
		t.Fatalf("unexpected updated agent: %+v", updated.Agent)
	}

	// 4. ops.agents.skills.list + ops.agents.skills.set (enable & disable).
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.skills.list", map[string]any{
		"agent_id": created.Agent.Actor.ID,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.skills.list failed: err=%v resp=%+v", err, resp)
	}
	var skList OpsAgentSkillBindingsDTO
	if err := json.Unmarshal(rawData, &skList); err != nil {
		t.Fatalf("decode ops.agents.skills.list: %v", err)
	}
	if skList.AgentID != created.Agent.Actor.ID {
		t.Fatalf("unexpected skills list agent_id: %+v", skList)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.skills.set", map[string]any{
		"agent_id":                 created.Agent.Actor.ID,
		"skill_id":                 "skill.git-review",
		"enabled":                  true,
		"manifest_version":         "1.0.0",
		"expected_binding_version": 1,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.skills.set enable failed: err=%v resp=%+v", err, resp)
	}
	var skSet OpsAgentSkillSetDTO
	if err := json.Unmarshal(rawData, &skSet); err != nil {
		t.Fatalf("decode ops.agents.skills.set: %v", err)
	}
	if !skSet.Enabled || skSet.SkillID != "skill.git-review" {
		t.Fatalf("unexpected skill set enable result: %+v", skSet)
	}

	resp, _, err = dispatchOpsJSON(t, rt, "ops.agents.skills.set", map[string]any{
		"agent_id":                 created.Agent.Actor.ID,
		"skill_id":                 "skill.git-review",
		"enabled":                  false,
		"expected_binding_version": 1,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.skills.set disable failed: err=%v resp=%+v", err, resp)
	}

	// 5. ops.agents.delete removes the agent.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.delete", map[string]any{
		"agent_id": created.Agent.Actor.ID,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.agents.delete failed: err=%v resp=%+v", err, resp)
	}
	var deleted OpsAgentDeleteDTO
	if err := json.Unmarshal(rawData, &deleted); err != nil || !deleted.Deleted {
		t.Fatalf("unexpected delete response: err=%v dto=%+v", err, deleted)
	}
}

func TestOpsComputePermissionsGrantsBrowserScanRemoveRealHost(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedOpsRuntime(t)

	// Intercept DELETE /v0/tenants/:tid/local-computers/:cid for remove test.
	var removedID string
	var remMu sync.Mutex
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		prefix := "/v0/tenants/" + srv.TenantID + "/local-computers/"
		if r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, prefix) {
			rest := strings.TrimPrefix(r.URL.Path, prefix)
			if !strings.Contains(rest, "/") {
				remMu.Lock()
				removedID = rest
				remMu.Unlock()
				w.WriteHeader(http.StatusNoContent)
				return true
			}
		}
		return false
	})

	// 1. ops.compute.refresh loads computers, local models, model source, and companion health.
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.compute.refresh", nil)
	if err != nil || !resp.OK {
		t.Fatalf("ops.compute.refresh failed: err=%v resp=%+v", err, resp)
	}
	var snap OpsComputeSnapshotDTO
	if err := json.Unmarshal(rawData, &snap); err != nil {
		t.Fatalf("decode ops.compute.refresh: %v", err)
	}
	if len(snap.Computers) == 0 || snap.SelectedComputerID == "" {
		t.Fatalf("expected seeded computers, got %+v", snap)
	}
	if snap.LocalModels == nil || snap.ModelSource == nil {
		t.Fatalf("expected local_models and model_source populated, got lm=%v ms=%v", snap.LocalModels, snap.ModelSource)
	}
	compID := snap.SelectedComputerID

	// 2. Permissions get & act.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.permissions.get", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("permissions.get failed: err=%v resp=%+v", err, resp)
	}
	var perms OpsPermissionsDTO
	if err := json.Unmarshal(rawData, &perms); err != nil || len(perms.Status.Subjects) == 0 {
		t.Fatalf("unexpected permissions: err=%v dto=%+v", err, perms)
	}
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.permissions.act", map[string]any{
		"computer_id": compID,
		"subject":     "linger",
		"permission":  "accessibility",
		"action":      "open_settings",
	})
	if err != nil || !resp.OK {
		t.Fatalf("permissions.act failed: err=%v resp=%+v", err, resp)
	}

	// 3. App grants list & revoke.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.grants.list", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("grants.list failed: err=%v resp=%+v", err, resp)
	}
	var grants OpsAppGrantsDTO
	if err := json.Unmarshal(rawData, &grants); err != nil {
		t.Fatalf("decode grants.list: %v", err)
	}
	if len(grants.Grants) > 0 {
		targetGrant := grants.Grants[0].ID
		resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.grants.revoke", map[string]any{
			"computer_id": compID,
			"grant_id":    targetGrant,
		})
		if err != nil || !resp.OK {
			t.Fatalf("grants.revoke failed: err=%v resp=%+v", err, resp)
		}
		var revoked OpsAppGrantsDTO
		if err := json.Unmarshal(rawData, &revoked); err != nil || revoked.RevokedGrantID != targetGrant {
			t.Fatalf("unexpected revoke response: err=%v dto=%+v", err, revoked)
		}
	}

	// 4. Browser get -> startPairing -> cancelPairing -> connect -> disconnect.
	resp, _, err = dispatchOpsJSON(t, rt, "ops.computer.browser.get", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("browser.get failed: err=%v resp=%+v", err, resp)
	}
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.browser.startPairing", map[string]any{
		"computer_id": compID,
		"profile":     "Work",
	})
	if err != nil || !resp.OK {
		t.Fatalf("browser.startPairing failed: err=%v resp=%+v", err, resp)
	}
	var br OpsBrowserDTO
	if err := json.Unmarshal(rawData, &br); err != nil || br.Status.Pairing == nil || br.Status.Pairing.Code == nil || *br.Status.Pairing.Code != "4829" {
		t.Fatalf("expected pairing code 4829, got err=%v dto=%+v", err, br)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.browser.cancelPairing", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("browser.cancelPairing failed: err=%v resp=%+v", err, resp)
	}
	var brCanceled OpsBrowserDTO
	if err := json.Unmarshal(rawData, &brCanceled); err != nil || brCanceled.Status.Pairing != nil {
		t.Fatalf("expected pairing cleared, got err=%v dto=%+v", err, brCanceled)
	}

	const secretExtToken = "ext-secret-token-never-echo"
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.browser.connect", map[string]any{
		"computer_id":     compID,
		"extension_token": secretExtToken,
		"profile":         "Default",
	})
	if err != nil || !resp.OK {
		t.Fatalf("browser.connect failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(string(rawData), secretExtToken) {
		t.Fatalf("browser.connect echoed secret extension token in response")
	}
	var brConn OpsBrowserDTO
	if err := json.Unmarshal(rawData, &brConn); err != nil || brConn.Status.State != "connected" {
		t.Fatalf("expected connected browser status, got err=%v dto=%+v", err, brConn)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.browser.disconnect", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("browser.disconnect failed: err=%v resp=%+v", err, resp)
	}
	var brDisc OpsBrowserDTO
	if err := json.Unmarshal(rawData, &brDisc); err != nil || !brDisc.Disconnected {
		t.Fatalf("expected disconnected=true, got err=%v dto=%+v", err, brDisc)
	}

	// 5. Skill scan.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.skills.scan", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("skills.scan failed: err=%v resp=%+v", err, resp)
	}
	var scan OpsSkillScanDTO
	if err := json.Unmarshal(rawData, &scan); err != nil || scan.Scanned != 2 {
		t.Fatalf("expected scanned=2, got err=%v dto=%+v", err, scan)
	}

	// 6. Remove computer.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.computer.remove", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("computer.remove failed: err=%v resp=%+v", err, resp)
	}
	remMu.Lock()
	gotRemoved := removedID
	remMu.Unlock()
	if gotRemoved != compID {
		t.Fatalf("expected DELETE for %s, got %q", compID, gotRemoved)
	}
}

func TestOpsLocalModelsAndModelSourceRealHost(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedOpsRuntime(t)

	compID := srv.Computers[0].ComputerID
	if len(srv.LocalModels.Models) == 0 {
		t.Fatalf("expected seeded local models in FakeServer")
	}
	firstModelID := srv.LocalModels.Models[0].Model.ID
	secondModelID := firstModelID
	if len(srv.LocalModels.Models) > 1 {
		secondModelID = srv.LocalModels.Models[1].Model.ID
	}

	// 1. Trigger LOCAL_MODEL_NO_ROOM conflict on load -> structured conflict returned with OK=true.
	srv.ForceLoadModels = map[string]bool{secondModelID: true}
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
		"computer_id": compID,
		"model_id":    secondModelID,
		"action":      "load",
	})
	if err != nil || !resp.OK {
		t.Fatalf("expected structured conflict OK response, got err=%v resp=%+v", err, resp)
	}
	var actRes OpsLocalModelActionResultDTO
	if err := json.Unmarshal(rawData, &actRes); err != nil {
		t.Fatalf("decode conflict result: %v", err)
	}
	if actRes.Accepted || actRes.Conflict == nil {
		t.Fatalf("expected conflict with accepted=false, got %+v", actRes)
	}
	if actRes.Conflict.Code != "LOCAL_MODEL_NO_ROOM" || !actRes.Conflict.CanForce || actRes.Conflict.ShortfallBytes != 1073741824 {
		t.Fatalf("unexpected conflict details: %+v", actRes.Conflict)
	}

	// 2. Force load succeeds.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
		"computer_id": compID,
		"model_id":    secondModelID,
		"action":      "load",
		"force":       true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("force load failed: err=%v resp=%+v", err, resp)
	}
	var forceRes OpsLocalModelActionResultDTO
	if err := json.Unmarshal(rawData, &forceRes); err != nil || !forceRes.Accepted || forceRes.Conflict != nil {
		t.Fatalf("expected accepted force load, got err=%v dto=%+v", err, forceRes)
	}

	// 3. Make Room & Load (unload_first) + unload + download + cancel + remove + recheck.
	srv.ForceLoadModels = nil
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
		"computer_id":  compID,
		"model_id":     firstModelID,
		"action":       "load",
		"unload_first": []string{secondModelID},
	})
	if err != nil || !resp.OK {
		t.Fatalf("make room & load failed: err=%v resp=%+v", err, resp)
	}
	var makeRoomRes OpsLocalModelActionResultDTO
	if err := json.Unmarshal(rawData, &makeRoomRes); err != nil || !makeRoomRes.Accepted {
		t.Fatalf("expected accepted make room load, got err=%v dto=%+v", err, makeRoomRes)
	}

	for _, action := range []string{"unload", "remove", "download", "cancel"} {
		resp, _, err = dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
			"computer_id": compID,
			"model_id":    firstModelID,
			"action":      action,
		})
		if err != nil || !resp.OK {
			t.Fatalf("model action %s failed: err=%v resp=%+v", action, err, resp)
		}
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.models.recheck", map[string]any{"computer_id": compID})
	if err != nil || !resp.OK {
		t.Fatalf("ops.models.recheck failed: err=%v resp=%+v", err, resp)
	}
	var recheck OpsLocalModelsRecheckDTO
	if err := json.Unmarshal(rawData, &recheck); err != nil || recheck.LocalModels == nil {
		t.Fatalf("expected local_models after recheck, got err=%v dto=%+v", err, recheck)
	}

	// 4. Model Source: test BYOK, browse provider models, switch subscription & BYOK (verify API key not echoed).
	const secretAPIKey = "sk-never-echo-me-99999"
	byokInput := api.ByokInput{
		BaseURL:  "https://api.openai.com",
		Path:     "/v1",
		Endpoint: "/chat/completions",
		Protocol: "openai-chat",
		ModelID:  "gpt-4o-mini",
		APIKey:   strPtr(secretAPIKey),
	}
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.modelSource.test", map[string]any{
		"computer_id": compID,
		"byok":        byokInput,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.modelSource.test failed: err=%v resp=%+v", err, resp)
	}
	var testRes OpsByokTestDTO
	if err := json.Unmarshal(rawData, &testRes); err != nil || !testRes.Result.Ok || testRes.Result.ModelID != "gpt-4o-mini" {
		t.Fatalf("unexpected BYOK test result: err=%v dto=%+v", err, testRes)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.modelSource.byokModels", map[string]any{
		"computer_id": compID,
		"byok":        byokInput,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.modelSource.byokModels failed: err=%v resp=%+v", err, resp)
	}
	var modelsRes OpsByokModelsDTO
	if err := json.Unmarshal(rawData, &modelsRes); err != nil || len(modelsRes.Models) < 2 {
		t.Fatalf("expected BYOK provider models, got err=%v dto=%+v", err, modelsRes)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.modelSource.switch", map[string]any{
		"computer_id": compID,
		"mode":        "byok",
		"runtime":     "pi",
		"byok":        byokInput,
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.modelSource.switch byok failed: err=%v resp=%+v", err, resp)
	}
	if strings.Contains(string(rawData), secretAPIKey) {
		t.Fatalf("ops.modelSource.switch echoed raw API key in response")
	}
	var swRes OpsModelSourceDTO
	if err := json.Unmarshal(rawData, &swRes); err != nil || swRes.ModelSource.Status == nil || swRes.ModelSource.Status.Mode != "byok" || !swRes.ModelSource.Status.Byok.KeySaved {
		t.Fatalf("unexpected BYOK switch result: err=%v dto=%+v", err, swRes)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.modelSource.switch", map[string]any{
		"computer_id": compID,
		"mode":        "subscription",
		"runtime":     "claude",
	})
	if err != nil || !resp.OK {
		t.Fatalf("ops.modelSource.switch subscription failed: err=%v resp=%+v", err, resp)
	}
	if err := json.Unmarshal(rawData, &swRes); err != nil || swRes.ModelSource.Status == nil || swRes.ModelSource.Status.Mode != "subscription" {
		t.Fatalf("unexpected subscription switch result: err=%v dto=%+v", err, swRes)
	}
}

func TestOpsDemoModeInteractiveAndRaceSafe(t *testing.T) {
	t.Parallel()
	rt := startDemoOpsRuntime(t)

	// Agents list, create, update, skills toggle, delete.
	resp, rawData, err := dispatchOpsJSON(t, rt, "ops.agents.list", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo ops.agents.list failed: %v %+v", err, resp)
	}
	var listed OpsAgentsListDTO
	if err := json.Unmarshal(rawData, &listed); err != nil || !listed.Demo || len(listed.Agents) == 0 || len(listed.SkillManifests) == 0 {
		t.Fatalf("unexpected demo agents list: err=%v dto=%+v", err, listed)
	}

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.create", map[string]any{
		"name":         "Incident Triage",
		"description":  "Tracks regressions",
		"instructions": "Collect logs and propose root-cause fixes.",
		"model":        "localmodels/qwen3-4b:Q4_K_M",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo create agent failed: %v %+v", err, resp)
	}
	var created OpsAgentMutationDTO
	_ = json.Unmarshal(rawData, &created)

	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.agents.skills.set", map[string]any{
		"agent_id": created.Agent.Actor.ID,
		"skill_id": "skill.git-review",
		"enabled":  true,
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo skills.set failed: %v %+v", err, resp)
	}
	var skSet OpsAgentSkillSetDTO
	if err := json.Unmarshal(rawData, &skSet); err != nil || len(skSet.Bindings) != 1 {
		t.Fatalf("expected 1 demo skill binding, got err=%v dto=%+v", err, skSet)
	}

	// Compute refresh + local model Make Room conflict + Make Room & Load + Force Load.
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.compute.refresh", nil)
	if err != nil || !resp.OK {
		t.Fatalf("demo compute.refresh failed: %v %+v", err, resp)
	}
	var compSnap OpsComputeSnapshotDTO
	if err := json.Unmarshal(rawData, &compSnap); err != nil || !compSnap.Demo || len(compSnap.Computers) < 2 {
		t.Fatalf("unexpected demo compute snapshot: err=%v dto=%+v", err, compSnap)
	}

	// Studio Mac has 24 GiB total, 14 GiB used (10 GiB free). qwen3-14b needs 12 GiB -> conflict!
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
		"computer_id": "comp_studio_mac",
		"model_id":    "qwen3-14b:Q4_K_M",
		"action":      "load",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo model conflict load failed: %v %+v", err, resp)
	}
	var actRes OpsLocalModelActionResultDTO
	if err := json.Unmarshal(rawData, &actRes); err != nil || actRes.Accepted || actRes.Conflict == nil || !actRes.Conflict.CanForce {
		t.Fatalf("expected demo LOCAL_MODEL_NO_ROOM conflict, got err=%v dto=%+v", err, actRes)
	}

	// Make Room & Load unloads qwen3-4b (4 GiB) -> 14 GiB free -> loads qwen3-14b!
	resp, rawData, err = dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
		"computer_id":  "comp_studio_mac",
		"model_id":     "qwen3-14b:Q4_K_M",
		"action":       "load",
		"unload_first": []string{"qwen3-4b:Q4_K_M"},
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo make room & load failed: %v %+v", err, resp)
	}
	var demoMakeRoomRes OpsLocalModelActionResultDTO
	if err := json.Unmarshal(rawData, &demoMakeRoomRes); err != nil || !demoMakeRoomRes.Accepted {
		t.Fatalf("expected demo make room & load accepted, got err=%v dto=%+v", err, demoMakeRoomRes)
	}

	// Concurrent race check across demo readers/writers.
	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _, _ = dispatchOpsJSON(t, rt, "ops.agents.list", nil)
			_, _, _ = dispatchOpsJSON(t, rt, "ops.compute.refresh", map[string]any{"computer_id": "comp_studio_mac"})
			_, _, _ = dispatchOpsJSON(t, rt, "ops.computer.permissions.get", map[string]any{"computer_id": "comp_studio_mac"})
			_, _, _ = dispatchOpsJSON(t, rt, "ops.computer.grants.list", map[string]any{"computer_id": "comp_studio_mac"})
			_, _, _ = dispatchOpsJSON(t, rt, "ops.computer.browser.get", map[string]any{"computer_id": "comp_studio_mac"})
			_, _, _ = dispatchOpsJSON(t, rt, "ops.models.recheck", map[string]any{"computer_id": "comp_studio_mac"})
		}()
	}
	wg.Wait()

	// Validation errors.
	if resp, _, err := dispatchOpsJSON(t, rt, "ops.agents.create", map[string]any{"name": "No Prompt"}); err == nil || resp.OK || resp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for missing instructions, got err=%v resp=%+v", err, resp)
	}
	if resp, _, err := dispatchOpsJSON(t, rt, "ops.models.act", map[string]any{
		"computer_id": "comp_studio_mac",
		"model_id":    "qwen3-4b:Q4_K_M",
		"action":      "explode",
	}); err == nil || resp.OK || resp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for unsupported model action, got err=%v resp=%+v", err, resp)
	}
	if resp, _, err := dispatchOpsJSON(t, rt, "ops.modelSource.test", map[string]any{
		"computer_id": "comp_studio_mac",
		"byok": map[string]any{
			"base_url": "https://api.openai.com",
			"protocol": "invalid-proto",
			"model_id": "gpt-4o-mini",
		},
	}); err == nil || resp.OK || resp.Code != "INVALID_PAYLOAD" {
		t.Fatalf("expected INVALID_PAYLOAD for unsupported BYOK protocol, got err=%v resp=%+v", err, resp)
	}
}

func TestOpsComputeTargetIsolation(t *testing.T) {
	t.Parallel()
	rt, srv := startConnectedOpsRuntime(t)
	a := srv.Computers[0].ComputerID
	const b = "comp_b"
	if err := rt.store.RecheckLocalModels(t.Context(), a); err != nil {
		t.Fatal(err)
	}
	if lm := rt.store.Snapshot().LocalModels; lm == nil || lm.Computer.ComputerID != a {
		t.Fatal("expected a cached model snapshot for A")
	}

	prefix := "/v0/tenants/" + srv.TenantID + "/local-computers/"
	var mu sync.Mutex
	var posts []string
	srv.SetBeforeServe(func(w http.ResponseWriter, r *http.Request) bool {
		path, ok := strings.CutPrefix(r.URL.Path, prefix)
		if !ok {
			return false
		}
		if r.Method == http.MethodPost {
			mu.Lock()
			posts = append(posts, path)
			mu.Unlock()
			if path == b+"/model-source" {
				_ = json.NewEncoder(w).Encode(api.ModelSourceView{ComputerID: a})
				return true
			}
			w.WriteHeader(http.StatusNoContent)
			return true
		}
		if path == b+"/local-models" {
			http.Error(w, "timeout", http.StatusGatewayTimeout)
			return true
		}
		if path == b+"/system-telemetry" {
			_ = json.NewEncoder(w).Encode(api.SystemTelemetryView{ComputerID: a})
			return true
		}
		return false
	})

	t.Run("explicit target survives a stale computer list", func(t *testing.T) {
		// The list and model source still refer to A. B's model query fails.
		resp, data, err := dispatchOpsJSON(t, rt, "ops.compute.refresh", map[string]string{"computer_id": b})
		var snap OpsComputeSnapshotDTO
		if err != nil || !resp.OK || json.Unmarshal(data, &snap) != nil {
			t.Fatalf("refresh failed: %v %+v", err, resp)
		}
		if snap.SelectedComputerID != b || snap.LocalModels != nil || snap.ModelSource != nil || snap.SystemTelemetry != nil ||
			snap.Errors.LocalModels == "" || snap.Errors.ModelSource == "" {
			t.Fatalf("selected=%q models=%t source=%t telemetry=%t errors=%+v", snap.SelectedComputerID,
				snap.LocalModels != nil, snap.ModelSource != nil, snap.SystemTelemetry != nil, snap.Errors)
		}
	})
	t.Run("only a matching cache or response is usable", func(t *testing.T) {
		client := rt.store.Client()
		if lm := rt.latestLocalModelsView(t.Context(), client, srv.TenantID, a); lm == nil || lm.Computer.ComputerID != a {
			t.Fatal("lost same-computer cache")
		}
		for _, target := range []string{b, "comp_wrong_response"} {
			if lm := rt.latestLocalModelsView(t.Context(), client, srv.TenantID, target); lm != nil {
				t.Errorf("target %q received models from %q", target, lm.Computer.ComputerID)
			}
		}
	})
	t.Run("model operations never attach A after B times out", func(t *testing.T) {
		for _, op := range []string{"ops.models.act", "ops.models.recheck"} {
			payload := map[string]string{"computer_id": b}
			if op == "ops.models.act" {
				payload["model_id"], payload["action"] = "shared", "load"
			}
			resp, data, err := dispatchOpsJSON(t, rt, op, payload)
			var result OpsLocalModelsRecheckDTO
			if err != nil || !resp.OK || json.Unmarshal(data, &result) != nil || result.ComputerID != b {
				t.Fatalf("%s failed: %v %+v", op, err, resp)
			}
			if result.LocalModels != nil {
				t.Errorf("%s on B returned models from %q", op, result.LocalModels.Computer.ComputerID)
			}
		}
		resp, data, err := dispatchOpsJSON(t, rt, "ops.modelSource.switch", map[string]string{"computer_id": b, "mode": "local"})
		if err == nil || resp.OK || resp.Code != "ACTION_FAILED" || len(data) != 0 {
			t.Fatalf("expected a mismatched model source to be rejected: %v %+v", err, resp)
		}
		mu.Lock()
		defer mu.Unlock()
		if len(posts) != 3 || posts[0] != b+"/local-models/shared/actions" || posts[1] != b+"/local-models" || posts[2] != b+"/model-source" {
			t.Fatalf("unexpected command targets: %v", posts)
		}
	})
}
