package daemon

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func TestHerdrCoreWaveB3FeaturesAuthZEnrichmentAndTools(t *testing.T) {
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
