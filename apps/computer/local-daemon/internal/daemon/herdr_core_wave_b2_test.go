package daemon

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func TestHerdrCoreWaveB2StatusAdvertisesConversationV2AndOwnerTools(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	stateDir := t.TempDir()
	cwd := filepath.Join(home, "repo-b2")
	proj := strings.NewReplacer("/", "-", "\\", "-", ":", "-", ".", "-", "_", "-").Replace(cwd)
	sid := "2ce5e415-0000-4000-8000-00000000b201"
	pngB64 := "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
	sessionFile := filepath.Join(home, ".claude", "projects", proj, sid+".jsonl")
	if err := os.MkdirAll(filepath.Dir(sessionFile), 0700); err != nil {
		t.Fatal(err)
	}
	lines := strings.Join([]string{
		`{"type":"user","sessionId":"` + sid + `","message":{"content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"` + pngB64 + `"}},{"type":"text","text":"Build B2"}]}}`,
		`{"type":"assistant","message":{"model":"claude-opus-4-6","content":[{"type":"tool_use","id":"toolu_ask","name":"AskUserQuestion","input":{"question":"Approve deploy?"}},{"type":"tool_use","id":"toolu_sub","name":"Agent","input":{"role":"reviewer","run_in_background":true}}]}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(sessionFile, []byte(lines), 0600); err != nil {
		t.Fatal(err)
	}
	subFile := filepath.Join(home, ".claude", "projects", proj, sid, "subagents", "agent-toolu_sub.jsonl")
	if err := os.MkdirAll(filepath.Dir(subFile), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(subFile, []byte(`{"type":"assistant","message":{"content":"Subagent report"}}`+"\n"), 0600); err != nil {
		t.Fatal(err)
	}

	srv := newFakeHerdrCoreServer(t)
	srv.terminals["t1"] = herdrcore.Terminal{
		Address:   "t1",
		State:     herdrcore.TerminalStateLive,
		Cwd:       cwd,
		Argv:      []string{"claude", "--session-id", sid},
		CreatedMS: 1000,
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}

	eng := transcript.NewEngine(transcript.EngineOptions{
		HomeDir:  home,
		StateDir: stateDir,
	})
	d := &Daemon{
		computerID:          "comp-b2",
		stateDirectory:      stateDir,
		herdrCore:           srv.client(),
		herdrCoreTranscript: eng,
		herdrCoreStreams:    make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreV1.Store(true)

	// 1. Status advertises herdr_core_conversation_v2 alongside existing features.
	statusRes, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "status", nil)
	if err != nil {
		t.Fatalf("status error: %v", err)
	}
	features, _ := statusRes["features"].([]string)
	if !slices.Contains(features, herdrcore.FeatureHerdrCoreConversationV2) ||
		!slices.Contains(features, herdrcore.FeatureHerdrCorePaneHealthV1) ||
		!slices.Contains(features, serviceFeatureHerdrCoreV1) {
		t.Fatalf("missing expected features: %#v", features)
	}

	// 2. Non-owner agent is forbidden from calling owner-only conversation/subagent/image tools.
	for _, tool := range []string{"conversation", "conversation_subagent", "image"} {
		res, _ := d.callHerdrCore(t.Context(), t.Context(), 1, "agent-other", tool, json.RawMessage(`{"address":"t1"}`))
		if res["status"] != "forbidden" {
			t.Fatalf("tool %s expected forbidden for non-owner, got %#v", tool, res)
		}
	}

	// 3. Owner calls conversation tool -> gets structured items, image URL, and pending subagents.
	convRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "conversation", json.RawMessage(`{"address":"t1","limit":60}`))
	if convRes["supported"] != true || convRes["agent"] != "claude" {
		t.Fatalf("unexpected conversation result: %#v", convRes)
	}
	rawItems, _ := convRes["items"].([]any)
	if len(rawItems) < 2 {
		t.Fatalf("expected items, got %#v", convRes["items"])
	}
	firstItem, _ := rawItems[0].(map[string]any)
	rawImages, _ := firstItem["images"].([]any)
	if len(rawImages) != 1 {
		t.Fatalf("expected stored image on first item, got %#v", firstItem)
	}
	imgRef, _ := rawImages[0].(map[string]any)
	imgName, _ := imgRef["name"].(string)

	// 4. Owner fetches stored image via image tool and rejects traversal.
	imgRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "image", json.RawMessage(`{"name":"`+imgName+`"}`))
	if imgRes["mime"] != "image/png" {
		t.Fatalf("unexpected image result: %#v", imgRes)
	}
	decoded, decErr := base64.StdEncoding.DecodeString(imgRes["data_base64"].(string))
	if decErr != nil || len(decoded) == 0 {
		t.Fatalf("failed decoding image base64: %v", decErr)
	}
	badImgRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "image", json.RawMessage(`{"name":"../etc/passwd"}`))
	if badImgRes["status"] != "invalid_arguments" {
		t.Fatalf("expected invalid_arguments for traversal image name, got %#v", badImgRes)
	}

	// 5. Subagent drill-down works and rejects traversal tool_id.
	subRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "conversation_subagent", json.RawMessage(`{"address":"t1","tool_id":"toolu_sub"}`))
	if subRes["supported"] != true {
		t.Fatalf("expected supported subagent page, got %#v", subRes)
	}
	badSubRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "conversation_subagent", json.RawMessage(`{"address":"t1","tool_id":"../escape"}`))
	if badSubRes["status"] != "invalid_arguments" {
		t.Fatalf("expected invalid_arguments for traversal tool_id, got %#v", badSubRes)
	}

	// 6. Bidirectional status fusion inside herdrCoreGet promotes AskUserQuestion to blocked/question.
	getRes, _ := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "get", json.RawMessage(`{"address":"t1"}`))
	termMap, _ := getRes["terminal"].(map[string]any)
	statusObj, _ := termMap["status"].(map[string]any)
	if statusObj["state"] != herdrcore.StatusBlocked || statusObj["kind"] != herdrcore.BlockedKindQuestion {
		t.Fatalf("expected AskUserQuestion status fusion to blocked/question, got %#v", statusObj)
	}

	// 7. StreamTerminalConversation emits initial items immediately and stops cleanly on cancel.
	streamCtx, cancel := context.WithCancel(t.Context())
	gotEvents := 0
	_ = d.StreamTerminalConversation(streamCtx, "t1", 0, false, func(eventType string, _ any) error {
		gotEvents++
		if eventType == transcript.StreamEventItems {
			cancel()
		}
		return nil
	})
	if gotEvents == 0 {
		t.Fatal("expected at least 1 conversation stream event")
	}
}

func TestHerdrCoreWaveB2ConversationAndStreamRedactToolInputs(t *testing.T) {
	t.Parallel()
	home := t.TempDir()
	stateDir := t.TempDir()
	cwd := filepath.Join(home, "repo-b2-redact")
	proj := strings.NewReplacer("/", "-", "\\", "-", ":", "-", ".", "-", "_", "-").Replace(cwd)
	sid := "2ce5e415-0000-4000-8000-00000000b299"
	sessionFile := filepath.Join(home, ".claude", "projects", proj, sid+".jsonl")
	if err := os.MkdirAll(filepath.Dir(sessionFile), 0700); err != nil {
		t.Fatal(err)
	}
	line := `{"type":"assistant","sessionId":"` + sid + `","message":{"content":[{"type":"tool_use","id":"toolu_auth","name":"http_request","input":{"password":"hunter2","token":902104,"pin":7319,"auth":{"secret":"daemon-nested-secret"},"headers":{"Authorization":"daemon-bearer-secret","Accept":"application/json"}}}]}}` + "\n"
	if err := os.WriteFile(sessionFile, []byte(line), 0600); err != nil {
		t.Fatal(err)
	}

	srv := newFakeHerdrCoreServer(t)
	srv.terminals["t1"] = herdrcore.Terminal{
		Address:   "t1",
		State:     herdrcore.TerminalStateLive,
		Cwd:       cwd,
		Argv:      []string{"claude", "--session-id", sid},
		CreatedMS: 1000,
		Status:    &herdrcore.Status{State: herdrcore.StatusIdle, App: "claude"},
	}

	eng := transcript.NewEngine(transcript.EngineOptions{
		HomeDir:  home,
		StateDir: stateDir,
	})
	d := &Daemon{
		computerID:          "comp-b2",
		stateDirectory:      stateDir,
		herdrCore:           srv.client(),
		herdrCoreTranscript: eng,
		herdrCoreStreams:    make(map[string]*herdrCoreAttachBridge),
	}
	d.herdrCoreV1.Store(true)

	secrets := []string{"hunter2", "902104", "7319", "daemon-nested-secret", "daemon-bearer-secret"}

	convRes, err := d.callHerdrCore(t.Context(), t.Context(), 1, ownerHerdrCoreAgentID, "conversation", json.RawMessage(`{"address":"t1","limit":60}`))
	if err != nil {
		t.Fatalf("conversation error: %v", err)
	}
	convJSON, _ := json.Marshal(convRes)
	for _, secret := range secrets {
		if strings.Contains(string(convJSON), secret) {
			t.Fatalf("daemon conversation leaked %q: %s", secret, string(convJSON))
		}
	}

	streamCtx, cancel := context.WithCancel(t.Context())
	var streamJSON []byte
	_ = d.StreamTerminalConversation(streamCtx, "t1", 0, false, func(eventType string, data any) error {
		if eventType == transcript.StreamEventItems {
			streamJSON, _ = json.Marshal(data)
			cancel()
		}
		return nil
	})
	if len(streamJSON) == 0 {
		t.Fatal("expected items event from StreamTerminalConversation")
	}
	for _, secret := range secrets {
		if strings.Contains(string(streamJSON), secret) {
			t.Fatalf("daemon stream leaked %q: %s", secret, string(streamJSON))
		}
	}
}
