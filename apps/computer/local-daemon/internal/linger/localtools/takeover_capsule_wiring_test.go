package localtools

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/uiruntime"
)

func TestOpenKitchenHTTP_HumanTakeoverHintsLifecycleAndRecall(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	wsDir := t.TempDir()

	var calls atomic.Int32
	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
		HumanTakeoverBoundarySnapshotter: func(_ context.Context, _ uiruntime.HumanTakeoverOperation) (uiruntime.TakeoverBoundarySnapshot, error) {
			if calls.Add(1) == 1 {
				return uiruntime.TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Quarterly Report",
					Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			}
			return uiruntime.TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Quarterly Report",
				Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Last Month", State: "selected"}},
			}, nil
		},
	})
	if err != nil {
		t.Fatalf("Manager New failed: %v", err)
	}
	defer m.Close()

	ht := m.HumanTakeover()
	expectedHintsDir := filepath.Join(stateDir, "computer-tools", "cua-hints", "agent-1")
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID: "op-http-1",
		RoomID:      "room-1",
		AgentID:     "agent-1",
	})
	defer release()

	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after pause: %v", err)
	}
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after resume: %v", err)
	}

	snap := ht.Snapshot()
	if snap.PendingCapsule == nil {
		t.Fatalf("expected pending capsule after non-sensitive resume")
	}
	capsuleID := snap.PendingCapsule.CapsuleID

	// Zero silent writes before explicit remember POST.
	hintsFile := filepath.Join(expectedHintsDir, uiruntime.CUAHintsFileName)
	if _, err := os.Stat(hintsFile); !os.IsNotExist(err) {
		t.Fatalf("expected no hints file before remember, err=%v", err)
	}

	handler := m.OpenKitchenHTTPHandler()

	// H-01 red-team check: client-supplied workspace_dir overrides MUST be
	// rejected on GET, remember, and delete with zero disk side effects.
	badDir := filepath.Join(wsDir, "forbidden-escape")
	badGetReq := httptest.NewRequest(http.MethodGet, "/open-kitchen/human-takeover/hints?agent_id=agent-1&workspace_dir="+url.QueryEscape(badDir), nil)
	badGetRec := httptest.NewRecorder()
	handler.ServeHTTP(badGetRec, badGetReq)
	if badGetRec.Code != http.StatusBadRequest || !strings.Contains(badGetRec.Body.String(), "UNSAFE_HINT_PATH") {
		t.Fatalf("expected 400 UNSAFE_HINT_PATH on GET workspace_dir, got %d: %s", badGetRec.Code, badGetRec.Body.String())
	}
	if strings.Contains(badGetRec.Body.String(), badDir) || strings.Contains(badGetRec.Body.String(), stateDir) {
		t.Fatalf("error response must not leak host paths, got: %s", badGetRec.Body.String())
	}
	badRemBody, _ := json.Marshal(map[string]any{"capsule_id": capsuleID, "room_id": "room-1", "workspace_dir": badDir})
	badRemReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/remember", bytes.NewReader(badRemBody))
	badRemRec := httptest.NewRecorder()
	handler.ServeHTTP(badRemRec, badRemReq)
	if badRemRec.Code != http.StatusBadRequest || !strings.Contains(badRemRec.Body.String(), "UNSAFE_HINT_PATH") {
		t.Fatalf("expected 400 UNSAFE_HINT_PATH on remember workspace_dir, got %d: %s", badRemRec.Code, badRemRec.Body.String())
	}
	if _, err := os.Stat(badDir); !os.IsNotExist(err) {
		t.Fatalf("rejected workspace_dir must not be created on disk, err=%v", err)
	}

	// Explicit POST /open-kitchen/human-takeover/hints/remember (server-side path).
	remBody, _ := json.Marshal(map[string]any{
		"capsule_id": capsuleID,
		"room_id":    "room-1",
	})
	req := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/remember", bytes.NewReader(remBody))
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 on remember, got %d: %s", rec.Code, rec.Body.String())
	}
	var remEnv struct {
		OK   bool `json:"ok"`
		Data struct {
			Hint uiruntime.CUAHintEntry `json:"hint"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &remEnv); err != nil || !remEnv.OK || remEnv.Data.Hint.ID == "" {
		t.Fatalf("unexpected remember response: %s", rec.Body.String())
	}

	// GET /open-kitchen/human-takeover/hints lists the persisted entry both for
	// agent-scoped callers and for the global Settings view (no agent_id param).
	listReq := httptest.NewRequest(http.MethodGet, "/open-kitchen/human-takeover/hints?agent_id=agent-1", nil)
	listRec := httptest.NewRecorder()
	handler.ServeHTTP(listRec, listReq)
	if listRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on list, got %d: %s", listRec.Code, listRec.Body.String())
	}
	if !strings.Contains(listRec.Body.String(), remEnv.Data.Hint.ID) {
		t.Fatalf("expected saved hint in agent-scoped list response: %s", listRec.Body.String())
	}
	globalListReq := httptest.NewRequest(http.MethodGet, "/open-kitchen/human-takeover/hints", nil)
	globalListRec := httptest.NewRecorder()
	handler.ServeHTTP(globalListRec, globalListReq)
	if globalListRec.Code != http.StatusOK || !strings.Contains(globalListRec.Body.String(), remEnv.Data.Hint.ID) {
		t.Fatalf("expected saved hint in global Settings list response, got %d: %s", globalListRec.Code, globalListRec.Body.String())
	}

	// Verify uiExecution window-entry recall injects prompt-isolated hints once per window.
	u := &uiExecution{
		manager:                   m,
		humanTakeover:             ht,
		takeoverHintsWorkspaceDir: expectedHintsDir,
		goos:                      "darwin",
	}
	callArgs := json.RawMessage(`{"bundle_id":"com.acme.bi","window_title":"Quarterly Report"}`)
	obsResult := json.RawMessage(`{"text":"Window \"Quarterly Report\"\n[1] AXButton \"Gear\""}`)
	u.observeAppHint(context.Background(), callArgs, obsResult)
	if len(u.pendingTakeoverHints) != 1 {
		t.Fatalf("expected 1 recalled takeover hint block on window entry, got %d", len(u.pendingTakeoverHints))
	}
	if !strings.Contains(u.pendingTakeoverHints[0], "historical_reference_not_hard_instruction") {
		t.Fatalf("expected prompt isolation wrapper, got: %s", u.pendingTakeoverHints[0])
	}
	// Second observation of the exact same window is deduplicated.
	u.pendingTakeoverHints = nil
	u.observeAppHint(context.Background(), callArgs, obsResult)
	if len(u.pendingTakeoverHints) != 0 {
		t.Fatalf("expected duplicate window recall to be suppressed, got %d", len(u.pendingTakeoverHints))
	}

	// Sync #1952 privacy shield exclusions via HTTP PUT and verify recall stops immediately.
	privBody := []byte(`{"exclusions":[{"id":"p1","pattern":"com.acme.bi","policy":"block_all"}]}`)
	privReq := httptest.NewRequest(http.MethodPut, "/open-kitchen/human-takeover/privacy-exclusions", bytes.NewReader(privBody))
	privRec := httptest.NewRecorder()
	handler.ServeHTTP(privRec, privReq)
	if privRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on privacy-exclusions PUT, got %d: %s", privRec.Code, privRec.Body.String())
	}
	u.injectedTakeoverHints = nil
	u.observeAppHint(context.Background(), callArgs, obsResult)
	if len(u.pendingTakeoverHints) != 0 {
		t.Fatalf("expected 0 hints recalled after Privacy Shield exclusion, got %d", len(u.pendingTakeoverHints))
	}

	// H-01 red-team check on delete workspace_dir override.
	badDelBody, _ := json.Marshal(map[string]any{
		"hint_id":       remEnv.Data.Hint.ID,
		"workspace_dir": badDir,
	})
	badDelReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/delete", bytes.NewReader(badDelBody))
	badDelRec := httptest.NewRecorder()
	handler.ServeHTTP(badDelRec, badDelReq)
	if badDelRec.Code != http.StatusBadRequest || !strings.Contains(badDelRec.Body.String(), "UNSAFE_HINT_PATH") {
		t.Fatalf("expected 400 UNSAFE_HINT_PATH on delete workspace_dir, got %d: %s", badDelRec.Code, badDelRec.Body.String())
	}

	// Explicit DELETE via POST /open-kitchen/human-takeover/hints/delete works
	// from global Settings (no agent_id) as well as agent-scoped callers.
	delBody, _ := json.Marshal(map[string]any{
		"hint_id": remEnv.Data.Hint.ID,
	})
	delReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/delete", bytes.NewReader(delBody))
	delRec := httptest.NewRecorder()
	handler.ServeHTTP(delRec, delReq)
	if delRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on global delete, got %d: %s", delRec.Code, delRec.Body.String())
	}
	remaining, err := uiruntime.NewCUAHintsStore(expectedHintsDir).List()
	if err != nil || len(remaining) != 0 {
		t.Fatalf("expected 0 remaining hints after global delete, got %d (err=%v)", len(remaining), err)
	}

	// Verify global Settings list & clear_all also reach hints saved in an
	// assistant's custom WorkspaceDir (recorded in workspaces.json on Remember).
	release()
	ht.SetPrivacyExclusions(nil)
	customWS := t.TempDir()
	_, releaseCustom := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID:  "op-custom-ws",
		RoomID:       "room-custom",
		AgentID:      "agent-custom",
		WorkspaceDir: customWS,
	})
	defer releaseCustom()
	calls.Store(0)
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindPointer})
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle custom pause: %v", err)
	}
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle custom resume: %v", err)
	}
	customSnap := ht.Snapshot()
	if customSnap.PendingCapsule == nil {
		t.Fatalf("expected pending capsule for custom workspace")
	}
	customRemBody, _ := json.Marshal(map[string]any{
		"capsule_id": customSnap.PendingCapsule.CapsuleID,
		"room_id":    "room-custom",
	})
	customRemReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/remember", bytes.NewReader(customRemBody))
	customRemRec := httptest.NewRecorder()
	handler.ServeHTTP(customRemRec, customRemReq)
	if customRemRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on custom remember, got %d: %s", customRemRec.Code, customRemRec.Body.String())
	}
	globalList2Req := httptest.NewRequest(http.MethodGet, "/open-kitchen/human-takeover/hints", nil)
	globalList2Rec := httptest.NewRecorder()
	handler.ServeHTTP(globalList2Rec, globalList2Req)
	if globalList2Rec.Code != http.StatusOK || !strings.Contains(globalList2Rec.Body.String(), "Last Month") {
		t.Fatalf("expected custom-workspace hint in global Settings list, got %d: %s", globalList2Rec.Code, globalList2Rec.Body.String())
	}
	clearAllReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/delete", bytes.NewReader([]byte(`{"clear_all":true}`)))
	clearAllRec := httptest.NewRecorder()
	handler.ServeHTTP(clearAllRec, clearAllReq)
	if clearAllRec.Code != http.StatusOK {
		t.Fatalf("expected 200 on global clear_all, got %d: %s", clearAllRec.Code, clearAllRec.Body.String())
	}
	customRemaining, err := uiruntime.NewCUAHintsStore(customWS).List()
	if err != nil || len(customRemaining) != 0 {
		t.Fatalf("expected 0 hints in custom workspace after global clear_all, got %d (err=%v)", len(customRemaining), err)
	}
}

type noopTakeoverMonitor struct{}

func (noopTakeoverMonitor) Start(func(uiruntime.InputSignal)) (bool, error) { return true, nil }
func (noopTakeoverMonitor) Stop()                                           {}

// TestTakeoverCapsule_DefaultPathFreshObservationAndLivePrivacySwitch verifies
// the real production default wiring (HumanTakeoverBoundarySnapshotter == nil):
//  1. Pre-takeover observeAppHint -> pause -> resume -> post-resume
//     FreshObservation synthesizes & surfaces the capsule end-to-end, with
//     zero disk writes until explicit Remember.
//  2. Mid-takeover switch to a sensitive app (1Password) or Private/Incognito
//     browser window detected by the live foreground probe immediately trips
//     sensitive_skipped=true, suppresses any popup, writes 0 bytes, and cannot
//     be resurrected by a subsequent post-resume observeAppHint.
func TestTakeoverCapsule_DefaultPathFreshObservationAndLivePrivacySwitch(t *testing.T) {
	stateDir := t.TempDir()
	wsDir := t.TempDir()

	var currentLive atomic.Value
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.bi",
		AppName:     "BI Studio",
		WindowTitle: "Quarterly Report",
	})
	restoreProbe := setTakeoverLiveForegroundProbeForTest(func(_ context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
		v, ok := currentLive.Load().(uiruntime.TakeoverBoundarySnapshot)
		return v, ok
	})
	defer restoreProbe()

	// Production default: HumanTakeoverBoundarySnapshotter is explicitly nil.
	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
	})
	if err != nil {
		t.Fatalf("Manager New failed: %v", err)
	}
	defer m.Close()

	ht := m.HumanTakeover()
	op := &operation{
		manager: m,
		htOpID:  "op-default-1",
	}
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID:  op.humanTakeoverOpID(),
		RoomID:       "room-default",
		AgentID:      "agent-default",
		WorkspaceDir: wsDir,
	})
	defer release()

	u := &uiExecution{
		manager:                   m,
		humanTakeover:             ht,
		humanTakeoverOp:           op,
		takeoverHintsWorkspaceDir: wsDir,
		goos:                      "darwin",
	}

	// Step 1: Pre-takeover CUA observation records AX elements.
	preArgs := json.RawMessage(`{"bundle_id":"com.acme.bi","app_name":"BI Studio","window_title":"Quarterly Report"}`)
	preResult := json.RawMessage(`{"text":"Window \"Quarterly Report\"\n[1] AXButton \"Gear\" [enabled]"}`)
	u.observeAppHint(context.Background(), preArgs, preResult)

	// Step 2: Human takes over and resumes on the same window title (before CUA
	// runs its post-resume FreshObservation).
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindPointer})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after pause: %v", err)
	}
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after resume: %v", err)
	}
	if snap := ht.Snapshot(); snap.PendingCapsule != nil {
		t.Fatalf("expected no premature capsule before FreshObservation diff, got %+v", snap.PendingCapsule)
	}

	// Step 3: Post-resume FreshObservation arrives via observeAppHint with new AX state.
	postResult := json.RawMessage(`{"text":"Window \"Quarterly Report\"\n[1] AXMenuItem \"Last Month\" [selected]"}`)
	u.observeAppHint(context.Background(), preArgs, postResult)
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after FreshObservation: %v", err)
	}

	snap := ht.Snapshot()
	if snap.PendingCapsule == nil {
		t.Fatalf("expected pending capsule synthesized from post-resume FreshObservation on default path")
	}
	if !strings.Contains(snap.PendingCapsule.Summary, "Last Month") {
		t.Fatalf("expected FreshObservation AX diff in capsule summary, got %q", snap.PendingCapsule.Summary)
	}
	if _, err := os.Stat(filepath.Join(wsDir, uiruntime.CUAHintsFileName)); !os.IsNotExist(err) {
		t.Fatalf("expected zero disk writes before explicit Remember, err=%v", err)
	}
	if _, _, err := ht.RememberTakeoverCapsule(snap.PendingCapsule.CapsuleID, "room-default", ""); err != nil {
		t.Fatalf("RememberTakeoverCapsule failed: %v", err)
	}

	// Step 4: Mid-takeover switch to 1Password detected by live foreground probe
	// MUST trigger sensitive_skipped=true immediately and NEVER be resurrected by
	// a later safe observeAppHint.
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle before 1Password switch: %v", err)
	}
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.1password.1password",
		AppName:     "1Password",
		WindowTitle: "All Vaults",
	})
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after 1Password resume: %v", err)
	}

	secSnap := ht.Snapshot()
	if secSnap.PendingCapsule != nil {
		t.Fatalf("expected nil PendingCapsule after 1Password switch, got %+v", secSnap.PendingCapsule)
	}
	if secSnap.LastCapsuleOutcome == nil || !secSnap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true after 1Password switch, got %+v", secSnap.LastCapsuleOutcome)
	}

	// Subsequent safe FreshObservation MUST NOT resurrect a capsule for the skipped pause.
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.bi",
		AppName:     "BI Studio",
		WindowTitle: "Quarterly Report",
	})
	laterResult := json.RawMessage(`{"text":"Window \"Quarterly Report\"\n[2] AXButton \"Export CSV\" [enabled]"}`)
	u.observeAppHint(context.Background(), preArgs, laterResult)
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after safe post-skip obs: %v", err)
	}
	if afterSkip := ht.Snapshot(); afterSkip.PendingCapsule != nil {
		t.Fatalf("post-skip FreshObservation must not resurrect a capsule, got %+v", afterSkip.PendingCapsule)
	}

	// Step 5: Same-browser Incognito tab switch detected by live window title probe
	// must also trip sensitive_skipped=true immediately.
	chromeArgs := json.RawMessage(`{"bundle_id":"com.google.chrome","app_name":"Google Chrome","window_title":"Analytics Dashboard"}`)
	chromePre := json.RawMessage(`{"text":"Window \"Analytics Dashboard\"\n[1] AXButton \"Refresh\" [enabled]"}`)
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Analytics Dashboard",
	})
	u.observeAppHint(context.Background(), chromeArgs, chromePre)
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindPointer})
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle before Incognito switch: %v", err)
	}
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Portal Login - Incognito",
	})
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatalf("WaitCapsuleIdle after Incognito resume: %v", err)
	}
	incSnap := ht.Snapshot()
	if incSnap.PendingCapsule != nil {
		t.Fatalf("expected nil PendingCapsule on Incognito tab switch, got %+v", incSnap.PendingCapsule)
	}
	if incSnap.LastCapsuleOutcome == nil || !incSnap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true on Incognito switch, got %+v", incSnap.LastCapsuleOutcome)
	}

	// H-03 red-team check 1: untitled AXSecureTextField rows ("" or no quotes)
	// MUST set isSecureFocused=true so the privacy fuse never misses password inputs.
	for _, sample := range []string{
		`{"text":"[4] AXSecureTextField \"\""}`,
		`{"text":"[4] AXSecureTextField [focused]"}`,
		`{"text":"[9] PasswordField [secure]"}`,
	} {
		parsed := parseObservedToolCallPayload(nil, json.RawMessage(sample))
		snap := buildObservedTakeoverBoundaryFromBody(uiruntime.TakeoverBoundarySnapshot{
			WindowTitle:      parsed.title,
			IsSecureFocused:  parsed.isSecureFocused,
			HasSecureElement: parsed.isSecureFocused,
		}, parsed.body, nil)
		if !snap.IsSecureFocused {
			t.Fatalf("expected untitled secure AX row %s to set isSecureFocused=true", sample)
		}
	}

	// H-03 red-team check 2: no cross-operation _latest bleed when live probe is
	// unavailable — op-room-B must NOT inherit op-default-1's cached boundary.
	restoreNilProbe := setTakeoverLiveForegroundProbeForTest(func(_ context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
		return uiruntime.TakeoverBoundarySnapshot{}, false
	})
	defer restoreNilProbe()
	otherSnap, err := m.captureTakeoverBoundarySnapshot(context.Background(), uiruntime.HumanTakeoverOperation{
		OperationID: "op-isolated-other-room",
		RoomID:      "room-other",
	})
	if err != nil {
		t.Fatalf("captureTakeoverBoundarySnapshot unexpected error: %v", err)
	}
	if otherSnap.AppBundleID != "" || otherSnap.WindowTitle != "" {
		t.Fatalf("expected empty boundary for unobserved op (no _latest bleed), got %+v", otherSnap)
	}
}

func TestTakeoverReadsRetainedWindowContent(t *testing.T) {
	raw := json.RawMessage(`{"content":[{"type":"text","text":"Window \"Inventory\"\n  - [17] AXButton \"Refresh\" [enabled]"}]}`)
	tree := json.RawMessage(`{"structuredContent":{"tree_markdown":"- [0] AXWindow \"Inventory\"\n  - [17] AXButton \"Refresh\" [enabled]"}}`)
	for _, payload := range []json.RawMessage{raw, tree} {
		u := &uiExecution{}
		retained, err := u.retainImages(payload, uiruntime.Call{Namespace: "computer", Method: "get_window_state"})
		if err != nil {
			t.Fatal(err)
		}
		parsed := parseObservedToolCallPayload(nil, retained)
		snap := buildObservedTakeoverBoundaryFromBody(uiruntime.TakeoverBoundarySnapshot{
			WindowTitle:      parsed.title,
			IsSecureFocused:  parsed.isSecureFocused,
			HasSecureElement: parsed.isSecureFocused,
		}, parsed.body, nil)
		if parsed.title != "Inventory" || snap.IsSecureFocused || len(snap.Elements) != 1 || snap.Elements[0].Title != "Refresh" {
			t.Fatalf("lost window observation: %q %+v", parsed.title, snap.Elements)
		}
	}
}

func TestTakeoverGuideFollowsCurrentWindow(t *testing.T) {
	dir := t.TempDir()
	store := uiruntime.NewCUAHintsStore(dir)
	if _, err := store.Remember(uiruntime.CUAHintEntry{
		AppBundleID: "com.example.inventory", WindowTitlePattern: "Stock", ConciseHint: "Choose warehouse",
	}, nil); err != nil {
		t.Fatal(err)
	}
	u := &uiExecution{takeoverHintsWorkspaceDir: dir}
	u.observeTakeoverWorkspaceHints("com.example.inventory", "Stock")
	if len(u.pendingTakeoverHints) != 1 {
		t.Fatal("expected one hint for the first window")
	}
	u.observeTakeoverWorkspaceHints("com.example.inventory", "Orders")
	if u.reloadTakeoverWorkspaceHintsAfterGuide() != "" {
		t.Fatal("guide replayed hints from the previous window")
	}
	u.observeTakeoverWorkspaceHints("com.example.inventory", "Stock")
	if !strings.Contains(u.reloadTakeoverWorkspaceHintsAfterGuide(), "Choose warehouse") {
		t.Fatal("guide did not follow the return to Stock")
	}
}

func TestTakeoverSettingsReportsIncompleteWorkspaceUpdate(t *testing.T) {
	dir := t.TempDir()
	m, err := New(Options{StateDirectory: dir, HumanTakeoverMonitor: noopTakeoverMonitor{}})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()
	if err := os.MkdirAll(filepath.Join(m.cuaHintsBaseDir(), "example", uiruntime.CUAHintsFileName), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, body := range []string{`{"clear_all":true}`, `{"hint_id":"hint-1"}`} {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/delete", strings.NewReader(body))
		m.OpenKitchenHTTPHandler().ServeHTTP(rec, req)
		if rec.Code < 400 || strings.Contains(rec.Body.String(), dir) {
			t.Fatalf("unexpected workspace failure result: %d %s", rec.Code, rec.Body)
		}
	}
}

func TestTakeoverWorkspaceDoesNotBorrowAnotherRoom(t *testing.T) {
	other := &operation{htOpID: "other"}
	other.spec.AgentID = "shared"
	other.spec.ScopeID = "two"
	other.spec.WorkingDirectory = t.TempDir()
	m := &Manager{operations: map[*operation]bool{other: true}, options: Options{StateDirectory: t.TempDir()}}
	got := m.resolveTakeoverHintsWorkspaceDir(uiruntime.HumanTakeoverOperation{
		OperationID: "active", RoomID: "one", AgentID: "shared",
	})
	if got != filepath.Join(m.cuaHintsBaseDir(), "shared") {
		t.Fatalf("unexpected workspace: %s", got)
	}
}

func TestTakeoverCapsule_P1_1_DefaultWiringTitleChangeThenLateSensitiveFreshObs(t *testing.T) {
	stateDir := t.TempDir()
	wsDir := t.TempDir()

	var currentLive atomic.Value
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.portal",
		AppName:     "Acme Portal",
		WindowTitle: "Analytics Dashboard",
	})
	restoreProbe := setTakeoverLiveForegroundProbeForTest(func(_ context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
		v, ok := currentLive.Load().(uiruntime.TakeoverBoundarySnapshot)
		return v, ok
	})
	defer restoreProbe()

	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
	})
	if err != nil {
		t.Fatalf("Manager New failed: %v", err)
	}
	defer m.Close()

	ht := m.HumanTakeover()
	op := &operation{manager: m, htOpID: "op-p1-1-wire"}
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID:  op.humanTakeoverOpID(),
		RoomID:       "room-p1-1-wire",
		AgentID:      "agent-p1-1-wire",
		WorkspaceDir: wsDir,
	})
	defer release()

	u := &uiExecution{
		manager:                   m,
		humanTakeover:             ht,
		humanTakeoverOp:           op,
		takeoverHintsWorkspaceDir: wsDir,
		goos:                      "darwin",
	}

	preArgs := json.RawMessage(`{"bundle_id":"com.acme.portal","app_name":"Acme Portal","window_title":"Analytics Dashboard"}`)
	preResult := json.RawMessage(`{"text":"Window \"Analytics Dashboard\"\n[1] AXButton \"Refresh\" [enabled]"}`)
	u.observeAppHint(context.Background(), preArgs, preResult)

	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindPointer})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}

	// Title changes during takeover -> live merge drops cached Elements.
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.acme.portal",
		AppName:     "Acme Portal",
		WindowTitle: "Account Settings",
	})
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}

	// Must NOT publish a bogus "In Acme Portal: dismissed Refresh" capsule.
	if snap := ht.Snapshot(); snap.PendingCapsule != nil {
		t.Fatalf("expected no premature dismissed capsule on live title-only change, got %+v", snap.PendingCapsule)
	}

	// Subsequent FreshObservation reveals a password field -> must trip privacy fuse.
	postArgs := json.RawMessage(`{"bundle_id":"com.acme.portal","app_name":"Acme Portal","window_title":"Account Settings"}`)
	postResult := json.RawMessage(`{"text":"Window \"Account Settings\"\n[2] AXSecureTextField \"Password\" [focused]"}`)
	u.observeAppHint(context.Background(), postArgs, postResult)
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}

	finalSnap := ht.Snapshot()
	if finalSnap.PendingCapsule != nil {
		t.Fatalf("expected nil PendingCapsule after sensitive FreshObservation, got %+v", finalSnap.PendingCapsule)
	}
	if finalSnap.LastCapsuleOutcome == nil || !finalSnap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true, got %+v", finalSnap.LastCapsuleOutcome)
	}
	if ht.SensitiveSkippedCount() != 1 {
		t.Fatalf("expected SensitiveSkippedCount=1, got %d", ht.SensitiveSkippedCount())
	}
}

func TestTakeoverCapsule_P1_2_EmptyWindowTitleSameAppProbeFailsClosed(t *testing.T) {
	stateDir := t.TempDir()
	wsDir := t.TempDir()

	var currentLive atomic.Value
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Analytics Dashboard",
	})
	restoreProbe := setTakeoverLiveForegroundProbeForTest(func(_ context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
		v, ok := currentLive.Load().(uiruntime.TakeoverBoundarySnapshot)
		return v, ok
	})
	defer restoreProbe()

	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
	})
	if err != nil {
		t.Fatalf("Manager New failed: %v", err)
	}
	defer m.Close()

	ht := m.HumanTakeover()
	op := &operation{manager: m, htOpID: "op-p1-2"}
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID:  op.humanTakeoverOpID(),
		RoomID:       "room-p1-2",
		AgentID:      "agent-p1-2",
		WorkspaceDir: wsDir,
	})
	defer release()

	m.recordObservedTakeoverBoundary(op.humanTakeoverOpID(), uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Analytics Dashboard",
		Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXButton", Title: "Refresh"}},
	})

	// Same-app live probe returns empty WindowTitle (e.g. TCC denied / timeout / unreadable title).
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "",
	})
	snapBoundary, err := m.captureTakeoverBoundarySnapshot(context.Background(), uiruntime.HumanTakeoverOperation{
		OperationID: op.humanTakeoverOpID(),
		RoomID:      "room-p1-2",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !snapBoundary.IsSecureFocused || snapBoundary.WindowTitle != "" || len(snapBoundary.Elements) != 0 {
		t.Fatalf("expected fail-closed empty-title boundary (IsSecureFocused=true, empty title/elements), got %+v", snapBoundary)
	}
	if d := uiruntime.EvaluateTakeoverSnapshotPrivacy(&snapBoundary, nil); !d.Sensitive {
		t.Fatalf("expected EvaluateTakeoverSnapshotPrivacy Sensitive=true, got %+v", d)
	}

	// Verify full takeover cycle records SensitiveSkipped and increments SensitiveSkippedCount.
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	snap := ht.Snapshot()
	if snap.PendingCapsule != nil {
		t.Fatalf("expected nil PendingCapsule on empty-title live probe, got %+v", snap.PendingCapsule)
	}
	if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
	}
	if ht.SensitiveSkippedCount() == 0 {
		t.Fatalf("expected SensitiveSkippedCount > 0, got 0")
	}

	// Verify Windows foreground live probe populates WindowTitle from Win32 helper.
	origFG := windowsForegroundWindow
	origInspect := windowsInspectWindow
	windowsForegroundWindow = func(context.Context) (int, int64, error) { return 4242, 9911, nil }
	windowsInspectWindow = func(pid, hwnd int64) windowsWindowIdentity {
		return windowsWindowIdentity{Exists: true, Visible: true, PID: pid, ExeBase: "msedge.exe"}
	}
	restoreWinTitle := setTakeoverWindowsWindowTitleForTest(func(hwnd int64) string {
		if hwnd == 9911 {
			return "Billing - InPrivate"
		}
		return ""
	})
	defer func() {
		restoreWinTitle()
		windowsForegroundWindow = origFG
		windowsInspectWindow = origInspect
	}()
	winSnap, ok := probeWindowsForegroundBoundary(context.Background())
	if !ok || winSnap.WindowTitle != "Billing - InPrivate" || winSnap.AppName != "msedge.exe" {
		t.Fatalf("expected Windows live probe to capture title, got ok=%v snap=%+v", ok, winSnap)
	}
	if d := uiruntime.EvaluateTakeoverSnapshotPrivacy(&winSnap, nil); !d.Sensitive {
		t.Fatalf("expected Windows InPrivate live probe to trip privacy fuse, got %+v", d)
	}
}

func TestTakeoverCapsule_P2_1_WindowsAXTreeWindowHeaderParsed(t *testing.T) {
	t.Parallel()
	fixture := json.RawMessage(`{"text":"window_id=111477510 pid=4242\n- Window \"Save As\"\n  - [53] ComboBox \"File name:\""}`)
	parsed := parseObservedToolCallPayload(nil, fixture)
	if parsed.title != "Save As" {
		t.Fatalf("expected Windows AX tree WindowTitle=%q, got %q", "Save As", parsed.title)
	}
	snap := buildObservedTakeoverBoundaryFromBody(uiruntime.TakeoverBoundarySnapshot{
		WindowTitle:      parsed.title,
		IsSecureFocused:  parsed.isSecureFocused,
		HasSecureElement: parsed.isSecureFocused,
	}, parsed.body, nil)
	if snap.IsSecureFocused {
		t.Fatalf("expected non-secure Windows Save As dialog")
	}
	if len(snap.Elements) != 1 || snap.Elements[0].Role != "ComboBox" || snap.Elements[0].Title != "File name:" {
		t.Fatalf("expected ComboBox File name: control row without duplicating Window header, got %+v", snap.Elements)
	}
}

func TestTakeoverCapsule_P2_4_RoomScopedHintsDoNotClearOtherRoomsOrDefault(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	wsA := t.TempDir()
	wsB := t.TempDir()

	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	opA := &operation{manager: m, htOpID: "op-room-a", cancel: func() {}}
	opA.spec.ScopeID = "room-A"
	opA.spec.WorkingDirectory = wsA
	opB := &operation{manager: m, htOpID: "op-room-b", cancel: func() {}}
	opB.spec.ScopeID = "room-B"
	opB.spec.WorkingDirectory = wsB

	m.mu.Lock()
	m.operations[opA] = true
	m.operations[opB] = true
	m.mu.Unlock()

	defaultDir := filepath.Join(m.cuaHintsBaseDir(), "default")
	hintA, err := uiruntime.NewCUAHintsStore(wsA).Remember(uiruntime.CUAHintEntry{
		AppBundleID: "com.acme.a", WindowTitlePattern: "A", ConciseHint: "Hint in room A",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	hintB, err := uiruntime.NewCUAHintsStore(wsB).Remember(uiruntime.CUAHintEntry{
		AppBundleID: "com.acme.b", WindowTitlePattern: "B", ConciseHint: "Hint in room B",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	hintDefault, err := uiruntime.NewCUAHintsStore(defaultDir).Remember(uiruntime.CUAHintEntry{
		AppBundleID: "com.acme.def", WindowTitlePattern: "Default", ConciseHint: "Hint in default",
	}, nil)
	if err != nil {
		t.Fatal(err)
	}
	m.recordRememberedTakeoverHintsWorkspace("room-A", wsA)
	m.recordRememberedTakeoverHintsWorkspace("room-B", wsB)

	handler := m.OpenKitchenHTTPHandler()

	// clear_all scoped to room-A must ONLY clear room-A, leaving room-B and default untouched.
	clearAReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/delete", strings.NewReader(`{"clear_all":true,"room_id":"room-A"}`))
	clearARec := httptest.NewRecorder()
	handler.ServeHTTP(clearARec, clearAReq)
	if clearARec.Code != http.StatusOK {
		t.Fatalf("expected 200 clearing room-A, got %d: %s", clearARec.Code, clearARec.Body.String())
	}

	remA, _ := uiruntime.NewCUAHintsStore(wsA).List()
	remB, _ := uiruntime.NewCUAHintsStore(wsB).List()
	remDef, _ := uiruntime.NewCUAHintsStore(defaultDir).List()
	if len(remA) != 0 {
		t.Fatalf("expected room-A hints cleared (was %s), got %+v", hintA.ID, remA)
	}
	if len(remB) != 1 || remB[0].ID != hintB.ID {
		t.Fatalf("expected room-B hints preserved, got %+v", remB)
	}
	if len(remDef) != 1 || remDef[0].ID != hintDefault.ID {
		t.Fatalf("expected default hints preserved, got %+v", remDef)
	}

	// clear_all for an unknown room_id with no active op must NOT fall back to
	// default or global clear.
	clearUnknownReq := httptest.NewRequest(http.MethodPost, "/open-kitchen/human-takeover/hints/delete", strings.NewReader(`{"clear_all":true,"room_id":"room-unknown"}`))
	clearUnknownRec := httptest.NewRecorder()
	handler.ServeHTTP(clearUnknownRec, clearUnknownReq)
	if clearUnknownRec.Code != http.StatusOK {
		t.Fatalf("expected 200 no-op clearing unknown room, got %d: %s", clearUnknownRec.Code, clearUnknownRec.Body.String())
	}
	remB2, _ := uiruntime.NewCUAHintsStore(wsB).List()
	remDef2, _ := uiruntime.NewCUAHintsStore(defaultDir).List()
	if len(remB2) != 1 || len(remDef2) != 1 {
		t.Fatalf("unknown room clear_all must not touch room-B (%d) or default (%d)", len(remB2), len(remDef2))
	}

	// GET ?room_id=room-B returns ONLY room-B's hints (even after opB ends).
	m.mu.Lock()
	delete(m.operations, opB)
	m.mu.Unlock()
	listBReq := httptest.NewRequest(http.MethodGet, "/open-kitchen/human-takeover/hints?room_id=room-B", nil)
	listBRec := httptest.NewRecorder()
	handler.ServeHTTP(listBRec, listBReq)
	if listBRec.Code != http.StatusOK || !strings.Contains(listBRec.Body.String(), hintB.ID) || strings.Contains(listBRec.Body.String(), hintDefault.ID) {
		t.Fatalf("expected GET ?room_id=room-B to return only room-B hints, got %d: %s", listBRec.Code, listBRec.Body.String())
	}
}

func TestTakeoverCapsule_P2_5_HTTPPrivacyExclusionsFailClosed(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	wsDir := t.TempDir()

	var calls atomic.Int32
	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
		HumanTakeoverBoundarySnapshotter: func(_ context.Context, _ uiruntime.HumanTakeoverOperation) (uiruntime.TakeoverBoundarySnapshot, error) {
			if calls.Add(1)%2 == 1 {
				return uiruntime.TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
				}, nil
			}
			return uiruntime.TakeoverBoundarySnapshot{
				AppBundleID: "com.acme.bi",
				AppName:     "BI Studio",
				WindowTitle: "Report",
				Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Last Month", State: "selected"}},
			}, nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	handler := m.OpenKitchenHTTPHandler()
	putCorrupt := httptest.NewRequest(http.MethodPut, "/open-kitchen/human-takeover/privacy-exclusions", strings.NewReader(`{"exclusions":[],"fail_closed":true}`))
	recCorrupt := httptest.NewRecorder()
	handler.ServeHTTP(recCorrupt, putCorrupt)
	if recCorrupt.Code != http.StatusOK {
		t.Fatalf("expected 200 on fail_closed PUT, got %d: %s", recCorrupt.Code, recCorrupt.Body.String())
	}

	ht := m.HumanTakeover()
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID:  "op-http-p2-5",
		RoomID:       "room-http-p2-5",
		AgentID:      "agent-http-p2-5",
		WorkspaceDir: wsDir,
	})
	defer release()

	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	snap := ht.Snapshot()
	if snap.PendingCapsule != nil || snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected fail_closed=true to block takeover capsule publication, got snap=%+v", snap)
	}

	// Clearing fail_closed restores normal operation.
	putClean := httptest.NewRequest(http.MethodPut, "/open-kitchen/human-takeover/privacy-exclusions", strings.NewReader(`{"exclusions":[]}`))
	recClean := httptest.NewRecorder()
	handler.ServeHTTP(recClean, putClean)
	if recClean.Code != http.StatusOK {
		t.Fatalf("expected 200 on clean PUT, got %d: %s", recClean.Code, recClean.Body.String())
	}
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindPointer})
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	if ht.Snapshot().PendingCapsule == nil {
		t.Fatalf("expected PendingCapsule once fail_closed is cleared")
	}
}

func TestTakeoverCapsule_P2_6_LockScreenAndAirgapFailClosed(t *testing.T) {
	runCase := func(t *testing.T, setup func() func()) {
		t.Helper()
		restore := setup()
		defer restore()

		stateDir := t.TempDir()
		wsDir := t.TempDir()
		var calls atomic.Int32
		m, err := New(Options{
			StateDirectory:       stateDir,
			HumanTakeoverMonitor: noopTakeoverMonitor{},
			HumanTakeoverBoundarySnapshotter: func(_ context.Context, _ uiruntime.HumanTakeoverOperation) (uiruntime.TakeoverBoundarySnapshot, error) {
				if calls.Add(1)%2 == 1 {
					return uiruntime.TakeoverBoundarySnapshot{
						AppBundleID: "com.acme.bi",
						AppName:     "BI Studio",
						WindowTitle: "Report",
						Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXButton", Title: "Gear"}},
					}, nil
				}
				return uiruntime.TakeoverBoundarySnapshot{
					AppBundleID: "com.acme.bi",
					AppName:     "BI Studio",
					WindowTitle: "Report",
					Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXMenuItem", Title: "Export", State: "selected"}},
				}, nil
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		defer m.Close()

		ht := m.HumanTakeover()
		_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
			OperationID:  "op-p2-6",
			RoomID:       "room-p2-6",
			AgentID:      "agent-p2-6",
			WorkspaceDir: wsDir,
		})
		defer release()

		ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
		waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}
		ht.ResumeNow()
		if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
			t.Fatal(err)
		}

		snap := ht.Snapshot()
		if snap.PendingCapsule != nil {
			t.Fatalf("expected nil PendingCapsule, got %+v", snap.PendingCapsule)
		}
		if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
			t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
		}
		if ht.SensitiveSkippedCount() != 1 {
			t.Fatalf("expected SensitiveSkippedCount=1, got %d", ht.SensitiveSkippedCount())
		}
		if calls.Load() != 0 {
			t.Fatalf("expected snapshotter never to run while locked/airgap, calls=%d", calls.Load())
		}
	}

	t.Run("lock_screen", func(t *testing.T) {
		runCase(t, func() func() {
			return setTakeoverDesktopReadyForTest(func() error {
				return errors.New("desktop locked")
			})
		})
	})

	t.Run("airgap_flight_mode", func(t *testing.T) {
		runCase(t, func() func() {
			return setTakeoverAirgapEnabledForTest(func() bool {
				return true
			})
		})
	})
}

func TestTakeoverCapsule_EmptyBundleIDDoesNotOverwriteLiveSensitiveAppName(t *testing.T) {
	stateDir := t.TempDir()
	wsDir := t.TempDir()

	var currentLive atomic.Value
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Analytics Dashboard",
	})
	restoreProbe := setTakeoverLiveForegroundProbeForTest(func(_ context.Context) (uiruntime.TakeoverBoundarySnapshot, bool) {
		v, ok := currentLive.Load().(uiruntime.TakeoverBoundarySnapshot)
		return v, ok
	})
	defer restoreProbe()

	m, err := New(Options{
		StateDirectory:       stateDir,
		HumanTakeoverMonitor: noopTakeoverMonitor{},
	})
	if err != nil {
		t.Fatalf("Manager New failed: %v", err)
	}
	defer m.Close()

	ht := m.HumanTakeover()
	op := &operation{manager: m, htOpID: "op-empty-bundle"}
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID:  op.humanTakeoverOpID(),
		RoomID:       "room-empty-bundle",
		AgentID:      "agent-empty-bundle",
		WorkspaceDir: wsDir,
	})
	defer release()

	m.recordObservedTakeoverBoundary(op.humanTakeoverOpID(), uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Analytics Dashboard",
		Elements:    []uiruntime.TakeoverAXElementSummary{{Role: "AXButton", Title: "Refresh"}},
	})

	// Foreground probe returns empty AppBundleID with sensitive live AppName "1Password".
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "",
		AppName:     "1Password",
		WindowTitle: "Main Vault",
	})

	captured, err := m.captureTakeoverBoundarySnapshot(context.Background(), uiruntime.HumanTakeoverOperation{
		OperationID: op.humanTakeoverOpID(),
		RoomID:      "room-empty-bundle",
	})
	if err != nil {
		t.Fatalf("captureTakeoverBoundarySnapshot failed: %v", err)
	}
	if captured.AppName != "1Password" {
		t.Fatalf("expected live AppName \"1Password\" to be preserved, got %+v", captured)
	}
	if captured.AppBundleID != "" {
		t.Fatalf("expected empty live AppBundleID not to be overwritten by cached Chrome bundle, got %+v", captured)
	}
	if d := uiruntime.EvaluateTakeoverSnapshotPrivacy(&captured, nil); !d.Sensitive {
		t.Fatalf("expected EvaluateTakeoverSnapshotPrivacy Sensitive=true for live 1Password, got %+v (snap=%+v)", d, captured)
	}

	// Full takeover cycle: pause on benign Chrome, switch to empty-bundle 1Password, resume.
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "com.google.chrome",
		AppName:     "Google Chrome",
		WindowTitle: "Analytics Dashboard",
	})
	ht.HandleSignal(uiruntime.InputSignal{Kind: uiruntime.InputKindKeyboard})
	waitCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	currentLive.Store(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID: "",
		AppName:     "1Password",
		WindowTitle: "Main Vault",
	})
	ht.ResumeNow()
	if err := ht.WaitCapsuleIdle(waitCtx); err != nil {
		t.Fatal(err)
	}
	snap := ht.Snapshot()
	if snap.PendingCapsule != nil {
		t.Fatalf("expected nil PendingCapsule when foreground is empty-bundle 1Password, got %+v", snap.PendingCapsule)
	}
	if snap.LastCapsuleOutcome == nil || !snap.LastCapsuleOutcome.SensitiveSkipped {
		t.Fatalf("expected SensitiveSkipped=true, got %+v", snap.LastCapsuleOutcome)
	}
	if ht.SensitiveSkippedCount() != 1 {
		t.Fatalf("expected SensitiveSkippedCount=1, got %d", ht.SensitiveSkippedCount())
	}
}

func TestTakeoverCapsule_ObservedAXParserPreservesPrivacyBeyondLimits(t *testing.T) {
	t.Parallel()

	var treeLines strings.Builder
	longWindowTitle := strings.Repeat("Quarterly Operations Report ", 7) + " - Google Chrome - Incognito"
	treeLines.WriteString("Window \"" + longWindowTitle + "\"\n")
	for i := 0; i < 20; i++ {
		treeLines.WriteString("  - [1] AXButton \"Toolbar Item\"\n")
	}
	treeLines.WriteString("  - [21] AXStaticText \"Enter 2FA OTP verification code\"\n")
	treeLines.WriteString("  - [22] AXStaticText \"Master Password sk-proj-secret1234567890\"\n")

	payload, err := json.Marshal(map[string]any{"text": treeLines.String()})
	if err != nil {
		t.Fatal(err)
	}

	parsed := parseObservedToolCallPayload(nil, payload)
	if !strings.Contains(parsed.title, "Incognito") {
		t.Fatalf("expected full window title containing Incognito, got %q", parsed.title)
	}

	snap := buildObservedTakeoverBoundaryFromBody(uiruntime.TakeoverBoundarySnapshot{
		AppBundleID:      "com.google.chrome",
		AppName:          "Google Chrome",
		WindowTitle:      "Operations Dashboard",
		IsSecureFocused:  parsed.isSecureFocused,
		HasSecureElement: parsed.isSecureFocused,
	}, parsed.body, nil)
	if d := uiruntime.EvaluateTakeoverSnapshotPrivacy(&snap, nil); !d.Sensitive {
		t.Fatalf("expected parsed AX elements beyond index 20 to trip privacy fuse, got %+v (len=%d, secure=%v)", d, len(snap.Elements), snap.IsSecureFocused)
	}
}

func TestTakeoverCapsule_SinglePassCaptureBoundedAndPrivacyPreserved(t *testing.T) {
	t.Parallel()

	var providerCalls atomic.Int32
	m, err := New(Options{
		StateDirectory:       t.TempDir(),
		HumanTakeoverMonitor: noopTakeoverMonitor{},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer m.Close()

	ht := uiruntime.NewHumanTakeoverController(uiruntime.HumanTakeoverOptions{
		Monitor: noopTakeoverMonitor{},
		PrivacyExclusionsProvider: func() []uiruntime.PrivacyExclusionRule {
			providerCalls.Add(1)
			return []uiruntime.PrivacyExclusionRule{
				{ID: "excl-payroll", Pattern: "AcmePayroll", Policy: uiruntime.PrivacyExclusionBlockAll},
			}
		},
	})
	defer ht.Close()
	m.humanTakeover.Close()
	m.humanTakeover = ht

	op := &operation{manager: m, htOpID: "op-single-pass"}
	_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
		OperationID: op.humanTakeoverOpID(),
		RoomID:      "room-single-pass",
		AgentID:     "agent-single-pass",
	})
	defer release()

	u := &uiExecution{
		manager:         m,
		humanTakeover:   ht,
		humanTakeoverOp: op,
		goos:            "darwin",
	}
	callArgs := json.RawMessage(`{"bundle_id":"com.acme.bi","app_name":"BI Studio","window_title":"Quarterly Operations Dashboard"}`)

	// 1. Benign 1000-row AX payload: single-pass capture retains <=20 display elements,
	// attaches a precomputed verdict, and invokes PrivacyExclusionsProvider only ONCE
	// (recordObservedTakeoverBoundary + idle CompleteTakeoverCapsuleWithObservation do not re-scan).
	benignPayload := makeBenignAXObservationPayload(t, 1000)
	u.observeAppHint(context.Background(), callArgs, benignPayload)
	if got := providerCalls.Load(); got != 1 {
		t.Fatalf("expected exactly 1 PrivacyExclusionsProvider call for single-pass idle observeAppHint, got %d", got)
	}
	m.takeoverBoundaryMu.Lock()
	cached := m.takeoverBoundaries[op.humanTakeoverOpID()]
	m.takeoverBoundaryMu.Unlock()
	if len(cached.Elements) != uiruntime.MaxTakeoverBoundaryElements {
		t.Fatalf("expected bounded %d cached elements, got %d", uiruntime.MaxTakeoverBoundaryElements, len(cached.Elements))
	}
	if cached.PrivacyVerdict == nil || cached.PrivacyVerdict.Sensitive {
		t.Fatalf("expected precomputed non-sensitive verdict on cached boundary, got %+v", cached.PrivacyVerdict)
	}

	// 2. Sensitive user-excluded row at line 1000 must still trip hard privacy and drop elements.
	var exclTree strings.Builder
	exclTree.WriteString("Window \"Quarterly Operations Dashboard\"\n")
	for i := 0; i < 999; i++ {
		exclTree.WriteString("  - [1] AXButton \"Toolbar Item\" [enabled]\n")
	}
	exclTree.WriteString("  - [1000] AXStaticText \"AcmePayroll Export\"\n")
	exclPayload, err := json.Marshal(map[string]any{"text": exclTree.String()})
	if err != nil {
		t.Fatal(err)
	}
	u.observeAppHint(context.Background(), callArgs, exclPayload)

	m.takeoverBoundaryMu.Lock()
	cachedExcl := m.takeoverBoundaries[op.humanTakeoverOpID()]
	m.takeoverBoundaryMu.Unlock()
	if !cachedExcl.IsSecureFocused || len(cachedExcl.Elements) != 0 {
		t.Fatalf("expected 1000th-row exclusion to fail closed and clear Elements, got %+v", cachedExcl)
	}
	if d := uiruntime.EvaluateTakeoverSnapshotPrivacy(&cachedExcl, nil); !d.Sensitive {
		t.Fatalf("expected cached boundary to stay sensitive downstream, got %+v", d)
	}
}

func makeBenignAXObservationPayload(tb testing.TB, rowCount int) json.RawMessage {
	tb.Helper()
	var b strings.Builder
	b.WriteString("Window \"Quarterly Operations Dashboard\"\n")
	for i := 0; i < rowCount; i++ {
		b.WriteString("  - [")
		b.WriteString(strings.Repeat("1", 1))
		b.WriteString("] AXButton \"Toolbar Item ")
		b.WriteString(string(rune('A' + (i % 26))))
		b.WriteString("\" [enabled]\n")
	}
	payload, err := json.Marshal(map[string]any{"text": b.String()})
	if err != nil {
		tb.Fatal(err)
	}
	return payload
}

func BenchmarkObserveAppHintTakeoverBoundary(b *testing.B) {
	for _, rowCount := range []int{200, 1000} {
		b.Run(fmt.Sprintf("rows_%d", rowCount), func(b *testing.B) {
			stateDir := b.TempDir()
			m, err := New(Options{
				StateDirectory:       stateDir,
				HumanTakeoverMonitor: noopTakeoverMonitor{},
			})
			if err != nil {
				b.Fatal(err)
			}
			defer m.Close()

			ht := m.HumanTakeover()
			op := &operation{manager: m, htOpID: "op-bench-observe"}
			_, release := ht.AcquireOperationLease(uiruntime.HumanTakeoverOperation{
				OperationID: op.humanTakeoverOpID(),
				RoomID:      "room-bench-observe",
				AgentID:     "agent-bench-observe",
			})
			defer release()

			u := &uiExecution{
				manager:         m,
				humanTakeover:   ht,
				humanTakeoverOp: op,
				goos:            "darwin",
			}
			callArgs := json.RawMessage(`{"bundle_id":"com.acme.bi","app_name":"BI Studio","window_title":"Quarterly Operations Dashboard"}`)
			obsResult := makeBenignAXObservationPayload(b, rowCount)

			b.ReportAllocs()
			b.ResetTimer()
			for i := 0; i < b.N; i++ {
				u.observeAppHint(context.Background(), callArgs, obsResult)
			}
		})
	}
}
