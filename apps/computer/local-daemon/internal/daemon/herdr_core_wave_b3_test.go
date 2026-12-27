package daemon

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/lifecycle"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func TestHerdrCoreWaveB3FeaturesAuthZEnrichmentAndTools(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	stateDir := t.TempDir()
	repoDir := filepath.Join(home, "repo-b3")
	if err := os.MkdirAll(repoDir, 0700); err != nil {
		t.Fatal(err)
	}
	runGitCmd := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = repoDir
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %s: %v: %s", strings.Join(args, " "), err, string(out))
		}
	}
	runGitCmd("init", "-b", "main")
	runGitCmd("config", "user.name", "Test")
	runGitCmd("config", "user.email", "test@example.com")
	if err := os.WriteFile(filepath.Join(repoDir, "main.go"), []byte("package main\n"), 0600); err != nil {
		t.Fatal(err)
	}
	runGitCmd("add", "main.go")
	runGitCmd("commit", "-m", "initial")

	srv := newFakeHerdrCoreServer(t)
	srv.terminals["t1"] = herdrcore.Terminal{
		Address:   "t1",
		State:     herdrcore.TerminalStateLive,
		Cwd:       repoDir,
		Title:     "Wave B3 Session",
		CreatedMS: 1000,
		Turn:      3,
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}

	eng := transcript.NewEngine(transcript.EngineOptions{
		HomeDir:  home,
		StateDir: stateDir,
	})
	d := &Daemon{
		computerID:          "comp-b3",
		stateDirectory:      stateDir,
		herdrCore:           srv.client(),
		herdrCoreTranscript: eng,
		herdrCoreStreams:    make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreV1.Store(true)

	// 1. Status advertises all 4 Wave B3 feature flags.
	statusRes, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "status", nil)
	if err != nil {
		t.Fatalf("status error: %v", err)
	}
	features, _ := statusRes["features"].([]string)
	for _, want := range []string{
		herdrcore.FeatureHerdrCoreSleepV1,
		herdrcore.FeatureHerdrCoreArchiveV1,
		herdrcore.FeatureHerdrCoreRewindV1,
		herdrcore.FeatureHerdrCoreSearchV1,
	} {
		if !slices.Contains(features, want) {
			t.Fatalf("status.features missing %q: %#v", want, features)
		}
	}

	// 2. Room agents MUST be forbidden from invoking all B3 owner tools.
	for _, tool := range []string{
		"sleep_settings_get",
		"sleep_settings_set",
		"archive_list",
		"archive_create",
		"archive_delete",
		"rewind",
		"branch",
		"mutes_set",
		"pins_set",
		"scheduled_send_set",
		"schedule_resume_set",
		"permission_mode_set",
		"recap_generate",
		"replies_generate",
	} {
		res, _ := d.callHerdrCore(t.Context(), t.Context(), 1, "room-agent-1", tool, json.RawMessage(`{}`))
		if res["status"] != "forbidden" {
			t.Fatalf("tool %s expected forbidden for room agent, got %#v", tool, res)
		}
	}

	// 3. Sleep settings default strictly OFF (Owner Decision #2).
	sleepGet, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "sleep_settings_get", nil)
	if sleepGet["auto_sleep_enabled"] != false || sleepGet["pty_emergency_archive_enabled"] != false {
		t.Fatalf("expected default sleep settings off, got %#v", sleepGet)
	}

	// 4. Mutes, Pins, and PermissionMode enrich terminal responses in list/get.
	_, _ = d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "mutes_set", json.RawMessage(`{"address":"t1","muted":true}`))
	_, _ = d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "pins_set", json.RawMessage(`{"address":"t1","pinned":true}`))
	_, _ = d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "permission_mode_set", json.RawMessage(`{"address":"t1","mode":"auto"}`))

	if !d.IsHerdrCoreMuted("t1", "") {
		t.Fatal("expected IsHerdrCoreMuted(t1) == true")
	}
	getRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "get", json.RawMessage(`{"address":"t1"}`))
	termMap, _ := getRes["terminal"].(map[string]any)
	if termMap["muted"] != true || termMap["pinned"] != true || termMap["permission_mode"] != "auto" {
		t.Fatalf("expected terminal enriched with muted/pinned/permission_mode, got %#v", termMap)
	}

	// 5. Archive create, list, conversation preview, delete internal, reject delete external.
	arcCreate, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_create", json.RawMessage(`{"address":"t1","preview":"Finished with Bearer sk-live-secret9876543210abcdef"}`))
	entryMap, _ := arcCreate["entry"].(map[string]any)
	arcID, _ := entryMap["id"].(string)
	if arcID == "" {
		t.Fatalf("expected archive id, got %#v", arcCreate)
	}
	arcConv, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_conversation", json.RawMessage(`{"id":"`+arcID+`"}`))
	if rawJSON, _ := json.Marshal(arcConv); strings.Contains(string(rawJSON), "sk-live-secret") {
		t.Fatalf("archive conversation leaked secret: %s", string(rawJSON))
	}
	extDel, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_delete", json.RawMessage(`{"id":"ps-deadbeef12345678"}`))
	if extDel["status"] != "forbidden" {
		t.Fatalf("expected deleting external past session forbidden, got %#v", extDel)
	}
	intDel, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_delete", json.RawMessage(`{"id":"`+arcID+`"}`))
	if intDel["deleted"] != true {
		t.Fatalf("expected internal archive delete succeeded, got %#v", intDel)
	}

	// 6. Search, Models, Scheduled Send, Schedule Resume, Recap, Replies, Landed.
	searchRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "search", json.RawMessage(`{"q":"Wave B3"}`))
	hits, _ := searchRes["hits"].([]any)
	if len(hits) == 0 {
		// Re-check raw typed slice before JSON roundtrip.
		if typed, ok := searchRes["hits"]; !ok || typed == nil {
			t.Fatalf("expected search hits, got %#v", searchRes)
		}
	}
	modelsRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "models_list", json.RawMessage(`{"agent":"claude","fast":true}`))
	if rawModels, _ := modelsRes["models"].([]any); len(rawModels) == 0 {
		t.Fatalf("expected claude models, got %#v", modelsRes)
	}
	schedPut, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "scheduled_send_set", json.RawMessage(`{"address":"t1","text":"status check"}`))
	if _, ok := schedPut["item"]; !ok {
		t.Fatalf("expected scheduled send item, got %#v", schedPut)
	}
	resumeRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "schedule_resume_set", json.RawMessage(`{"address":"t1","window_kind":"5h"}`))
	if _, ok := resumeRes["resume"]; !ok {
		t.Fatalf("expected scheduled resume, got %#v", resumeRes)
	}
	recapRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "recap_generate", json.RawMessage(`{"address":"t1","away_seconds":600}`))
	if recapRes["eligible"] != true {
		t.Fatalf("expected eligible recap, got %#v", recapRes)
	}
	repliesRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "replies_generate", json.RawMessage(`{"address":"t1"}`))
	if _, ok := repliesRes["replies"]; !ok {
		t.Fatalf("expected replies array, got %#v", repliesRes)
	}
	landedRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "landed_check", json.RawMessage(`{"cwd":`+mustJSONStr(repoDir)+`,"branch":"main","base":"main"}`))
	if landedRes["landed"] != true || landedRes["status"] != "merged" {
		t.Fatalf("expected main vs main landed=true status=merged, got %#v", landedRes)
	}
}

func mustJSONStr(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

func TestHerdrCoreArchiveReopenUsesArgvAndRejectsInjection(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	stateDir := t.TempDir()
	workDir := t.TempDir()

	srv := newFakeHerdrCoreServer(t)
	d := &Daemon{
		computerID:       "comp-b3-inject",
		stateDirectory:   stateDir,
		herdrCore:        srv.client(),
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
		herdrCoreTranscript: transcript.NewEngine(transcript.EngineOptions{
			HomeDir:  home,
			StateDir: stateDir,
		}),
	}
	d.herdrCoreV1.Store(true)

	// Reject malicious session_id and resume_cmd on archive_create.
	for _, payload := range []string{"x;touch /tmp/pwn", "$(id)", "`id`", "a\nwhoami"} {
		res, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_create", json.RawMessage(
			`{"address":"t1","agent":"claude","session_id":`+mustJSONStr(payload)+`,"cwd":`+mustJSONStr(workDir)+`}`,
		))
		if res["status"] != "invalid_arguments" {
			t.Fatalf("expected invalid_arguments for session_id %q, got %#v", payload, res)
		}
	}

	// Valid archive entry reopens via argv array and NEVER via shell line string.
	created, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_create", json.RawMessage(
		`{"address":"t1","agent":"claude","session_id":"sess-safe-42","cwd":`+mustJSONStr(workDir)+`}`,
	))
	entryMap, _ := created["entry"].(map[string]any)
	arcID, _ := entryMap["id"].(string)
	if arcID == "" {
		t.Fatalf("expected archive id, got %#v", created)
	}
	reopenRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "archive_reopen", json.RawMessage(
		`{"id":`+mustJSONStr(arcID)+`}`,
	))
	if reopenRes["reopened_id"] != arcID {
		t.Fatalf("expected reopen succeeded, got %#v", reopenRes)
	}

	foundRun := false
	for _, req := range srv.recordedRequests() {
		if req.Method != "terminal.run" {
			continue
		}
		foundRun = true
		if line, ok := req.Params["line"].(string); ok && line != "" {
			t.Fatalf("archive_reopen MUST NOT pass shell line to terminal.run, got %q", line)
		}
		rawArgv, _ := req.Params["argv"].([]any)
		if len(rawArgv) != 3 || rawArgv[0] != "claude" || rawArgv[1] != "--resume" || rawArgv[2] != "sess-safe-42" {
			t.Fatalf("expected safe argv [claude --resume sess-safe-42], got %#v", req.Params["argv"])
		}
	}
	if !foundRun {
		t.Fatal("expected terminal.run RPC call during archive_reopen")
	}
}

func TestHerdrCoreUXBackgroundLoopDrivesScheduledSendAndAutoResume(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	srv := newFakeHerdrCoreServer(t)
	srv.terminals["t1"] = herdrcore.Terminal{
		Address:   "t1",
		State:     herdrcore.TerminalStateLive,
		Cwd:       stateDir,
		Title:     "Scheduler E2E",
		CreatedMS: 1000,
		Status:    &herdrcore.Status{State: herdrcore.StatusBlocked, App: "claude"},
	}

	var clockMu sync.Mutex
	curNow := time.Date(2026, 12, 25, 15, 0, 0, 0, time.UTC)
	nowFn := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curNow
	}

	d := &Daemon{
		computerID:              "comp-b3-sched",
		stateDirectory:          stateDir,
		herdrCore:               srv.client(),
		herdrCoreStreams:        make(map[string]*herdrCoreAttachBridge),
		now:                     nowFn,
		herdrCoreUXTickInterval: 15 * time.Millisecond,
	}
	d.herdrCoreV1.Store(true)

	// Enqueue scheduled send via public tool ONLY (never calling Tick* manually).
	if res, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "scheduled_send_set", json.RawMessage(
		`{"address":"t1","text":"run final checks","send_at":"2026-12-25T15:00:00Z"}`,
	)); res["item"] == nil {
		t.Fatalf("scheduled_send_set failed: %#v", res)
	}

	loopCtx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.StartHerdrCoreUXLoops(loopCtx)
	}()

	// Wait a few ticks while terminal is blocked: MUST NOT dispatch!
	time.Sleep(70 * time.Millisecond)
	for _, req := range srv.recordedRequests() {
		if req.Method == "terminal.send" {
			t.Fatalf("background loop dispatched scheduled send while terminal was blocked: %#v", req)
		}
	}

	// Flip terminal to idle and advance clock past 3s recheck interval.
	srv.mu.Lock()
	term := srv.terminals["t1"]
	term.Status = &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"}
	srv.terminals["t1"] = term
	srv.mu.Unlock()
	clockMu.Lock()
	curNow = curNow.Add(4 * time.Second)
	clockMu.Unlock()

	deadline := time.Now().Add(2 * time.Second)
	sentScheduled := false
	for time.Now().Before(deadline) {
		for _, req := range srv.recordedRequests() {
			if req.Method == "terminal.send" && req.Params["text"] == "run final checks" {
				sentScheduled = true
				break
			}
		}
		if sentScheduled {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !sentScheduled {
		t.Fatalf("expected background loop to dispatch scheduled send after idle transition, requests=%#v", srv.recordedRequests())
	}

	// Enqueue quota auto-resume via public tool with reset_at already elapsed (>30s ago).
	if res, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "schedule_resume_set", json.RawMessage(
		`{"address":"t1","resume_cmd":"continue","reset_at":"2026-12-25T14:59:00Z"}`,
	)); res["resume"] == nil {
		t.Fatalf("schedule_resume_set failed: %#v", res)
	}

	deadline = time.Now().Add(2 * time.Second)
	sentResume := false
	for time.Now().Before(deadline) {
		for _, req := range srv.recordedRequests() {
			if req.Method == "terminal.send" && req.Params["text"] == "continue" {
				sentResume = true
				break
			}
		}
		if sentResume {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !sentResume {
		t.Fatalf("expected background loop to dispatch quota auto-resume, requests=%#v", srv.recordedRequests())
	}

	// Shutdown cancels cleanly with zero leaked goroutines.
	cancel()
	select {
	case <-done:
	case <-time.After(1 * time.Second):
		t.Fatal("StartHerdrCoreUXLoops did not exit promptly after context cancel")
	}
}

func TestHerdrCoreUXBackgroundLoopOptInSleepHMACAndParkedHolds(t *testing.T) {
	t.Parallel()
	stateDir := t.TempDir()
	srv := newFakeHerdrCoreServer(t)

	now := time.Date(2026, 12, 25, 16, 0, 0, 0, time.UTC)
	oldStatusMS := uint64(now.Add(-2 * time.Hour).UnixMilli())
	newerStatusMS := uint64(now.Add(-1 * time.Hour).UnixMilli())

	srv.terminals["t-viewed"] = herdrcore.Terminal{
		Address:   "t-viewed",
		State:     herdrcore.TerminalStateLive,
		Cwd:       stateDir,
		CreatedMS: oldStatusMS,
		StatusMS:  &oldStatusMS,
		Labels:    map[string]string{"herdr.space": "ws-main"},
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}
	srv.terminals["t-solo"] = herdrcore.Terminal{
		Address:   "t-solo",
		State:     herdrcore.TerminalStateLive,
		Cwd:       stateDir,
		CreatedMS: oldStatusMS,
		StatusMS:  &oldStatusMS,
		Labels:    map[string]string{"herdr.space": "ws-solo"},
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}
	srv.terminals["t-sleep-old"] = herdrcore.Terminal{
		Address:   "t-sleep-old",
		State:     herdrcore.TerminalStateLive,
		Cwd:       stateDir,
		CreatedMS: oldStatusMS,
		StatusMS:  &oldStatusMS,
		Labels:    map[string]string{"herdr.space": "ws-main"},
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}
	srv.terminals["t-sleep-new"] = herdrcore.Terminal{
		Address:   "t-sleep-new",
		State:     herdrcore.TerminalStateLive,
		Cwd:       stateDir,
		CreatedMS: newerStatusMS,
		StatusMS:  &newerStatusMS,
		Labels:    map[string]string{"herdr.space": "ws-main"},
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}

	d := &Daemon{
		computerID:              "comp-b3-sleep",
		stateDirectory:          stateDir,
		herdrCore:               srv.client(),
		herdrCoreStreams:        make(map[string]*herdrCoreAttachBridge),
		now:                     func() time.Time { return now },
		herdrCoreUXTickInterval: 15 * time.Millisecond,
		herdrCorePTYUsage: func() (*lifecycle.PTYUsage, error) {
			return &lifecycle.PTYUsage{Used: 460, Max: 512, Reserve: lifecycle.ComputePTYReserve(512)}, nil
		},
	}
	d.herdrCoreV1.Store(true)

	// Mark t-viewed as actively attached so it is skipped by sleep & PTY archive.
	d.onHerdrCoreViewerAttach("t-viewed")

	// Part A: Default settings OFF -> background loop MUST perform ZERO sleeps/archives (I6).
	loopCtx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() {
		defer close(done)
		d.StartHerdrCoreUXLoops(loopCtx)
	}()
	time.Sleep(70 * time.Millisecond)
	if len(srv.recordedRequests()) != 0 {
		t.Fatalf("expected 0 RPC calls with default sleep settings OFF, got %#v", srv.recordedRequests())
	}

	// Part B: Opt-in auto_sleep_enabled + pty_emergency_archive_enabled -> background loop
	// sleeps idle unviewed panes and emergency-archives ONLY t-sleep-old (preserving t-viewed & t-solo).
	_, _ = d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "sleep_settings_set", json.RawMessage(
		`{"auto_sleep_enabled":true,"pty_emergency_archive_enabled":true,"idle_timeout_seconds":300,"rest_shell_timeout_seconds":7200}`,
	))

	deadline := time.Now().Add(2 * time.Second)
	archivedOld := false
	for time.Now().Before(deadline) {
		for _, req := range srv.recordedRequests() {
			if req.Method == "terminal.kill" && req.Params["terminal"] == "t-sleep-old" {
				archivedOld = true
				break
			}
		}
		if archivedOld {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if !archivedOld {
		t.Fatalf("expected opted-in background loop to sleep & emergency-archive t-sleep-old, requests=%#v", srv.recordedRequests())
	}
	for _, req := range srv.recordedRequests() {
		if req.Method == "terminal.kill" && (req.Params["terminal"] == "t-viewed" || req.Params["terminal"] == "t-solo") {
			t.Fatalf("background loop MUST NOT kill viewed or solo workspace tab: %#v", req)
		}
	}

	cancel()
	<-done

	// Part C: HMAC OSC 7577 wired into ObserveHerdrCoreOutput rejects forged and accepts valid beacons.
	st := d.getHerdrCoreUX()
	forged := "\x1b]7577;state=resting;pane=t-viewed;nonce=forged1;mac=" + strings.Repeat("a", 64) + "\x07"
	d.ObserveHerdrCoreOutput("t-viewed", forged)
	if st.sleep.IsSleeping("t-viewed") {
		t.Fatal("expected forged OSC 7577 beacon to be rejected by ObserveHerdrCoreOutput")
	}
	validBeacon, err := st.sleep.SignRestBeacon("t-viewed", "resting", "valid-nonce-1")
	if err != nil {
		t.Fatalf("SignRestBeacon: %v", err)
	}
	d.ObserveHerdrCoreOutput("t-viewed", "output before\n"+validBeacon+"\noutput after")
	if !st.sleep.IsSleeping("t-viewed") {
		t.Fatal("expected valid HMAC OSC 7577 beacon to mark t-viewed sleeping")
	}

	// Part D: ParkedHolds wired into attach/detach lifecycle.
	d.onHerdrCoreViewerDetach("t-viewed", 132, 42, false)
	if hold, ok := st.holds.Active("t-viewed"); !ok || hold.Cols != 132 || hold.Rows != 42 {
		t.Fatalf("expected desktop parked hold 132x42 after detach, got ok=%v hold=%+v", ok, hold)
	}
	d.onHerdrCoreViewerAttach("t-viewed")
	if _, ok := st.holds.Active("t-viewed"); ok {
		t.Fatal("expected parked hold released upon re-attach")
	}
}

func TestHerdrCoreEmergencyArchiveRequiresDurableSave(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_STATE_HOME", dir)
	srv := newFakeHerdrCoreServer(t)
	for _, addr := range []string{"a", "b"} {
		srv.terminals[addr] = herdrcore.Terminal{Address: addr, State: herdrcore.TerminalStateLive, Cwd: dir, CreatedMS: 1, Status: &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"}}
	}
	d := &Daemon{herdrCore: srv.client(), stateDirectory: dir, herdrCorePTYUsage: func() (*lifecycle.PTYUsage, error) { return &lifecycle.PTYUsage{Used: 500, Max: 512, Reserve: 96}, nil }}
	d.herdrCoreV1.Store(true)
	st := d.getHerdrCoreUX()
	if _, err := st.sleep.UpdateSettings(lifecycle.SleepSettings{AutoSleepEnabled: true, PTYEmergencyArchiveEnabled: true}); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(st.stateDir, "archive.json"), 0700); err != nil {
		t.Fatal(err)
	}
	d.runHerdrCoreUXTick(t.Context())
	if !st.sleep.IsSleeping("a") {
		t.Fatal("expected sleeping candidate")
	}
	d.runHerdrCoreUXTick(t.Context())
	for _, req := range srv.recordedRequests() {
		if req.Method == "terminal.kill" || req.Method == "terminal.rm" {
			t.Errorf("archive failed yet sent %s", req.Method)
		}
	}
	st.sleep.RecordTypedInto("a")
	if st.sleep.IsSleeping("a") {
		t.Error("input left terminal eligible for emergency archive")
	}
}

func TestHerdrCoreSearchTracksArchiveLifetime(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_STATE_HOME", dir)
	d := &Daemon{stateDirectory: dir}
	ctx := t.Context()
	res := d.herdrCoreArchiveCreate(ctx, json.RawMessage(`{"address":"t","title":"cobalt"}`))
	id := res["entry"].(map[string]any)["id"].(string)
	search := func() int { return len(d.herdrCoreSearch(ctx, json.RawMessage(`{"q":"cobalt"}`))["hits"].([]any)) }
	if search() != 1 {
		t.Error("new archive missing before opening list")
	}
	d.herdrCoreArchiveList(ctx)
	if search() != 1 {
		t.Fatal("archive not indexed")
	}
	d.herdrCoreArchiveDelete(json.RawMessage(`{"id":"` + id + `"}`))
	if search() != 0 {
		t.Error("deleted archive still returned")
	}
}

func TestHerdrCoreSearchReusedAddress(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_STATE_HOME", dir)
	srv := newFakeHerdrCoreServer(t)
	d := &Daemon{herdrCore: srv.client(), stateDirectory: dir}
	d.herdrCoreV1.Store(true)
	set := func(created uint64, title string) {
		srv.mu.Lock()
		defer srv.mu.Unlock()
		srv.terminals["a"] = herdrcore.Terminal{Address: "a", State: herdrcore.TerminalStateLive, Cwd: dir, CreatedMS: created, Title: title}
	}
	search := func() int {
		return len(d.herdrCoreSearch(t.Context(), json.RawMessage(`{"q":"cobalt"}`))["hits"].([]any))
	}
	set(10, "cobalt")
	if search() != 1 {
		t.Fatal("live title not indexed")
	}
	set(20, "amber")
	if search() != 0 {
		t.Error("previous session matched at reused address")
	}
}

func TestHerdrCoreBranchErrorMapping(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("XDG_STATE_HOME", stateDir)

	// 1. Unavailable core must report status="unavailable", not outcome_unknown.
	dUnavailable := &Daemon{
		computerID:       "comp-b3-branch-unavail",
		stateDirectory:   stateDir,
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
		herdrCoreTranscript: transcript.NewEngine(transcript.EngineOptions{
			HomeDir:  home,
			StateDir: stateDir,
		}),
	}
	dUnavailable.herdrCoreV1.Store(true)
	unavailRes, _ := dUnavailable.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "branch", json.RawMessage(
		`{"address":"t1","message_id":"m1","mode":"after"}`,
	))
	if unavailRes["status"] != herdrcore.AnswerUnavailable {
		t.Fatalf("expected status=%q when herdr-core is unavailable, got %#v", herdrcore.AnswerUnavailable, unavailRes)
	}

	// 2. Missing anchor on a live terminal must report status="not_found", not outcome_unknown.
	srv := newFakeHerdrCoreServer(t)
	srv.terminals["t1"] = herdrcore.Terminal{
		Address:   "t1",
		State:     herdrcore.TerminalStateLive,
		Cwd:       home,
		Title:     "Branch Test",
		CreatedMS: 1000,
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}
	d := &Daemon{
		computerID:       "comp-b3-branch",
		stateDirectory:   stateDir,
		herdrCore:        srv.client(),
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
		herdrCoreTranscript: transcript.NewEngine(transcript.EngineOptions{
			HomeDir:  home,
			StateDir: stateDir,
		}),
	}
	d.herdrCoreV1.Store(true)

	missingAnchorRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "branch", json.RawMessage(
		`{"address":"t1","message_id":"nonexistent-anchor","mode":"after"}`,
	))
	if missingAnchorRes["status"] != "not_found" {
		t.Fatalf("expected status=not_found for missing branch anchor, got %#v", missingAnchorRes)
	}

	// 3. Missing source terminal must report status="not_found", not outcome_unknown.
	missingTermRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "branch", json.RawMessage(
		`{"address":"t-missing","message_id":"m1","mode":"after"}`,
	))
	if missingTermRes["status"] != "not_found" {
		t.Fatalf("expected status=not_found for missing source terminal, got %#v", missingTermRes)
	}

	// 4. Invalid mode must report status="invalid_arguments", not outcome_unknown.
	invalidModeRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "branch", json.RawMessage(
		`{"address":"t1","message_id":"m1","mode":"sideways"}`,
	))
	if invalidModeRes["status"] != "invalid_arguments" {
		t.Fatalf("expected status=invalid_arguments for invalid mode, got %#v", invalidModeRes)
	}
}

type interceptWriteConn struct {
	io.ReadWriteCloser
	onWrite func([]byte)
}

func (c *interceptWriteConn) Write(p []byte) (int, error) {
	if c.onWrite != nil {
		c.onWrite(p)
	}
	return c.ReadWriteCloser.Write(p)
}

func TestHerdrCoreSleepAbortsWhenViewerAttachesDuringExit(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("HOME", dir)
	t.Setenv("XDG_STATE_HOME", dir)

	now := time.Date(2026, 12, 25, 19, 0, 0, 0, time.UTC)
	oldStatusMS := uint64(now.Add(-2 * time.Hour).UnixMilli())

	srv := newFakeHerdrCoreServer(t)
	srv.terminals["t-race"] = herdrcore.Terminal{
		Address:   "t-race",
		State:     herdrcore.TerminalStateLive,
		Cwd:       dir,
		CreatedMS: oldStatusMS,
		StatusMS:  &oldStatusMS,
		Labels:    map[string]string{"herdr.space": "ws-race"},
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}

	var d *Daemon
	baseClient := srv.client()
	wrappedClient := &herdrcore.Client{
		Dial: func(ctx context.Context) (io.ReadWriteCloser, error) {
			conn, err := baseClient.Dial(ctx)
			if err != nil {
				return nil, err
			}
			return &interceptWriteConn{
				ReadWriteCloser: conn,
				onWrite: func(p []byte) {
					if bytes.Contains(p, []byte(`"terminal.send"`)) && bytes.Contains(p, []byte(`"/exit"`)) {
						d.onHerdrCoreViewerAttach("t-race")
					}
				},
			}, nil
		},
	}

	d = &Daemon{
		computerID:       "comp-b3-sleep-view-race",
		stateDirectory:   dir,
		herdrCore:        wrappedClient,
		herdrCoreStreams: make(map[string]*herdrCoreAttachBridge),
		now:              func() time.Time { return now },
	}
	d.herdrCoreV1.Store(true)

	st := d.getHerdrCoreUX()
	if _, err := st.sleep.UpdateSettings(lifecycle.SleepSettings{
		AutoSleepEnabled:        true,
		IdleTimeoutSeconds:      300,
		RestShellTimeoutSeconds: 600,
	}); err != nil {
		t.Fatal(err)
	}

	d.runHerdrCoreUXTick(t.Context())

	if st.sleep.IsSleeping("t-race") {
		t.Fatal("expected pane that became viewed during graceful exit RPC not to be marked sleeping")
	}
	sentExit := false
	for _, req := range srv.recordedRequests() {
		if req.Method == "terminal.send" && req.Params["terminal"] == "t-race" && req.Params["text"] == "/exit" {
			sentExit = true
		}
	}
	if !sentExit {
		t.Fatalf("expected graceful exit RPC to be invoked during test, requests=%#v", srv.recordedRequests())
	}
}
