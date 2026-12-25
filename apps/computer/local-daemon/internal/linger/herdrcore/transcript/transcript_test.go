package transcript

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"
)

// 1x1 transparent PNG bytes for ImageStore fixture tests.
var samplePNGBytes = func() []byte {
	b, _ := base64.StdEncoding.DecodeString("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")
	return b
}()

func writeTestFixture(t *testing.T, path string, data []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
}

// buildProtobufBytes encodes simple string fields (wire type 2) for Agy SQLite metadata tests.
func buildProtobufBytes(fields map[uint64]string) []byte {
	var out []byte
	for num := uint64(1); num <= 8; num++ {
		val, ok := fields[num]
		if !ok {
			continue
		}
		tag := (num << 3) | 2
		out = append(out, byte(tag))
		out = append(out, byte(len(val)))
		out = append(out, []byte(val)...)
	}
	return out
}

func TestSevenEnginesFixtures(t *testing.T) {
	t.Run("1_claude_with_todos_queued_settings_images_and_subagent", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		cwd := filepath.Join(home, "repo")
		proj := claudeProjectUnsafeRe.ReplaceAllString(cwd, "-")
		sid := "2ce5e415-0000-4000-8000-000000000001"
		imgB64 := base64.StdEncoding.EncodeToString(samplePNGBytes)

		lines := strings.Join([]string{
			`{"type":"user","sessionId":"` + sid + `","gitBranch":"feat/b2","permissionMode":"ask","timestamp":"2026-12-25T04:00:00Z","message":{"content":[{"type":"image","source":{"type":"base64","media_type":"image/png","data":"` + imgB64 + `"}},{"type":"text","text":"Fix foo.ts"}]}}`,
			`{"type":"assistant","timestamp":"2026-12-25T04:00:01Z","message":{"model":"claude-opus-4-6","usage":{"input_tokens":48210},"content":[{"type":"thinking","thinking":"inspecting foo.ts"},{"type":"tool_use","id":"toolu_1","name":"Edit","input":{"file_path":"foo.ts","old_string":"a\nb","new_string":"a\nc\nd"}},{"type":"tool_use","id":"toolu_todo","name":"TodoWrite","input":{"todos":[{"content":"Update foo.ts","status":"in_progress","activeForm":"Updating foo.ts"}]}},{"type":"tool_use","id":"toolu_9","name":"Agent","input":{"role":"research","description":"researcher","run_in_background":true}}]}}`,
			`{"type":"user","timestamp":"2026-12-25T04:00:02Z","message":{"content":[{"type":"tool_result","tool_use_id":"toolu_1","content":"updated foo.ts"}]}}`,
			`{"type":"queue-operation","operation":"enqueue","id":"q1","content":"Also check bar.ts"}`,
			`{"type":"system","subtype":"compact_boundary","summary":"Compacted older turns"}`,
		}, "\n") + "\n"
		sessionFile := filepath.Join(home, ".claude", "projects", proj, sid+".jsonl")
		writeTestFixture(t, sessionFile, []byte(lines))

		// Subagent transcript for toolu_9 drill-down.
		subFile := filepath.Join(home, ".claude", "projects", proj, sid, "subagents", "agent-toolu_9.jsonl")
		writeTestFixture(t, subFile, []byte(`{"type":"assistant","message":{"content":"Subagent findings ready"}}`+"\n"))

		eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
		term := TerminalContext{
			Address: "t1",
			Cwd:     cwd,
			Argv:    []string{"claude", "--session-id", sid},
		}
		page, err := eng.ReadConversation(t.Context(), term, PageOptions{ImageURLBase: "/api/v1/computers/c1/herdr-core/image"})
		if err != nil {
			t.Fatalf("ReadConversation: %v", err)
		}
		if !page.Supported || page.Agent != AgentClaude || page.SessionID != sid {
			t.Fatalf("unexpected header: %+v", page)
		}
		if page.Settings == nil || page.Settings.Model != "claude-opus-4-6" || page.Settings.ContextTokens != 48210 || page.Settings.GitBranch != "feat/b2" {
			t.Fatalf("unexpected settings: %+v", page.Settings)
		}
		if len(page.Todos) != 1 || page.Todos[0].Status != "in_progress" {
			t.Fatalf("unexpected todos: %+v", page.Todos)
		}
		if len(page.Queued) != 1 || page.Queued[0].Text != "Also check bar.ts" {
			t.Fatalf("unexpected queued: %+v", page.Queued)
		}
		if len(page.PendingSubagents) != 1 || !page.PendingSubagents[0].Running || page.PendingSubagents[0].ToolID != "toolu_9" {
			t.Fatalf("unexpected subagents: %+v", page.PendingSubagents)
		}
		if len(page.Items) == 0 || len(page.Items[0].Images) != 1 || !strings.HasPrefix(page.Items[0].Images[0].URL, "/api/v1/computers/c1/herdr-core/image/") {
			t.Fatalf("expected stored image ref on user item: %+v", page.Items)
		}
		// Drill down into subagent transcript.
		subPage, err := eng.ReadSubagent(t.Context(), term, "toolu_9", PageOptions{})
		if err != nil || !subPage.Supported || len(subPage.Items) != 1 || subPage.Items[0].Text != "Subagent findings ready" {
			t.Fatalf("unexpected subagent page: err=%v page=%+v", err, subPage)
		}
		// Path traversal in tool_id must fail cleanly.
		if _, err := eng.ReadSubagent(t.Context(), term, "../secret", PageOptions{}); !errors.Is(err, ErrInvalidToolID) {
			t.Fatalf("expected ErrInvalidToolID for traversal, got %v", err)
		}
	})

	t.Run("2_codex_code_mode_0172_and_windows_log_discovery", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		cwd := filepath.Join(home, "codex-repo")
		rolloutRel := filepath.Join("2026", "12", "25", "rollout-2026-12-25-codex0172.jsonl")
		rolloutPath := filepath.Join(home, ".codex", "sessions", rolloutRel)

		lines := strings.Join([]string{
			`{"type":"session_meta","payload":{"id":"codex0172","cwd":` + jsonQuote(cwd) + `,"git":{"branch":"main"}}}`,
			`{"type":"turn_context","payload":{"model":"gpt-5.3-codex","effort":"high","approval_policy":"on-request"}}`,
			`{"type":"event_msg","payload":{"type":"user_message","message":"Run code mode benchmark"}}`,
			`{"type":"response_item","payload":{"type":"code_mode_cell","call_id":"cell_1","language":"typescript","code":"const x = 1 + 1;\nconsole.log(x);"}}`,
			`{"type":"response_item","payload":{"type":"code_mode_cell_output","call_id":"cell_1","output":"2"}}`,
			`{"type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Result is 2"}]}}`,
		}, "\n") + "\n"
		writeTestFixture(t, rolloutPath, []byte(lines))
		// Simulate Windows log fallback (no open FDs returned).
		writeTestFixture(t, filepath.Join(home, ".codex", "log", "codex-tui.log"), []byte("opened "+filepath.Base(rolloutPath)+"\n"))

		eng := NewEngine(EngineOptions{
			HomeDir:  home,
			StateDir: stateDir,
			OpenFilePaths: func(context.Context, int32) ([]string, error) {
				return nil, nil // force Windows/fallback path
			},
		})
		term := TerminalContext{
			Address: "t2",
			Cwd:     cwd,
			Argv:    []string{"npx", "-y", "@openai/codex@0.172.0"},
		}
		page, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil || !page.Supported || page.Agent != AgentCodex {
			t.Fatalf("codex page failed: err=%v page=%+v", err, page)
		}
		if page.Settings == nil || page.Settings.Model != "gpt-5.3-codex" || page.Settings.Effort != "high" {
			t.Fatalf("unexpected codex settings: %+v", page.Settings)
		}
		foundCell := false
		for _, item := range page.Items {
			if item.Kind == KindTool && item.Tool != nil && item.Tool.Name == "code_mode_cell" && item.Tool.Done && item.Tool.Result == "2" {
				foundCell = true
			}
		}
		if !foundCell {
			t.Fatalf("missing Codex Code Mode 0.172+ cell in items: %+v", page.Items)
		}
	})

	t.Run("3_pi_title_rewrite_and_npx_node_modules_penetration", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		cwd := filepath.Join(home, "pi-proj")
		proj := "--" + strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(strings.TrimLeft(cwd, "/\\")) + "--"
		sid := "pi-session-abc12345"
		piFile := filepath.Join(home, ".pi", "agent", "sessions", proj, "2026-12-25_"+sid+".jsonl")
		lines := strings.Join([]string{
			`{"type":"session","id":"` + sid + `"}`,
			`{"type":"model_change","modelId":"claude-sonnet-4-5"}`,
			`{"type":"thinking_level_change","thinkingLevel":"medium"}`,
			`{"type":"message","message":{"role":"user","content":[{"type":"text","text":"Check tests"}]}}`,
			`{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{"command":"go test ./..."}}]}}`,
			`{"type":"message","message":{"role":"toolResult","toolCallId":"c1","content":[{"type":"text","text":"PASS"}]}}`,
			`{"type":"message","message":{"role":"assistant","content":[{"type":"text","text":"All tests pass"}]}}`,
		}, "\n") + "\n"
		writeTestFixture(t, piFile, []byte(lines))

		eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
		// Record launched session metadata because pi rewrites process.title in ps!
		eng.RecordLaunch(LaunchMetadata{
			Address:   "t3",
			Agent:     AgentPi,
			SessionID: sid,
			Cwd:       cwd,
			CreatedMS: 1000,
		})
		// Foreground process rewrote its title and was started via pnpm + node_modules/<scope>/<pkg>.
		term := TerminalContext{
			Address:       "t3",
			Cwd:           cwd,
			CreatedMS:     1000,
			ForegroundCmd: "pi-rewritten-title",
			Argv:          []string{"env", "NODE_ENV=development", "pnpm", "dlx", "/tmp/node_modules/@mariozechner/pi-coding-agent/dist/cli.js"},
		}
		agent, detectedSID := DetectAgent(term, eng.launches)
		if agent != AgentPi || detectedSID != sid {
			t.Fatalf("DetectAgent = (%q, %q), want (pi, %q)", agent, detectedSID, sid)
		}
		page, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil || !page.Supported || page.Agent != AgentPi || page.SessionID != sid {
			t.Fatalf("pi page failed: err=%v page=%+v", err, page)
		}
		if page.Settings == nil || page.Settings.Model != "claude-sonnet-4-5" || page.Settings.Effort != "medium" {
			t.Fatalf("unexpected pi settings: %+v", page.Settings)
		}
	})

	t.Run("4_omp_details_diff_and_live_update", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		cwd := filepath.Join(home, "omp-proj")
		proj := "--" + strings.NewReplacer("/", "-", "\\", "-", ":", "-").Replace(strings.TrimLeft(cwd, "/\\")) + "--"
		sid := "omp-sess-9988"
		ompFile := filepath.Join(home, ".omp", "agent", "sessions", proj, "2026-12-25_"+sid+".jsonl")
		lines := strings.Join([]string{
			`{"type":"session","id":"` + sid + `"}`,
			`{"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":"e1","name":"edit","arguments":{"path":"main.go"}}]}}`,
			`{"type":"tool_update","toolCallId":"e1","details":{"diff":"-old\n+streaming"},"partialResult":"patching..."}`,
			`{"type":"message","message":{"role":"toolResult","toolCallId":"e1","content":[{"type":"text","text":"applied"}],"details":{"diff":"-old\n+final"}}}`,
		}, "\n") + "\n"
		writeTestFixture(t, ompFile, []byte(lines))

		eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
		term := TerminalContext{
			Address: "t4",
			Cwd:     cwd,
			Argv:    []string{"bunx", "@oh-my-pi/omp", "--session", sid},
		}
		page, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil || !page.Supported || page.Agent != AgentOMP {
			t.Fatalf("omp page failed: err=%v page=%+v", err, page)
		}
		if len(page.Items) != 1 || page.Items[0].Tool == nil || page.Items[0].Tool.Diff != "-old\n+final" || page.Items[0].Streaming {
			t.Fatalf("unexpected omp diff/streaming state: %+v", page.Items)
		}
	})

	t.Run("5_agy_protobuf_meta_backfill_and_I12_invoke_subagent", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		agyHome := filepath.Join(home, ".gemini", "antigravity")
		parentID := "conv-parent-001"
		childID := "conv-child-002"

		// Create SQLite metadata DB with Protobuf-encoded header fields.
		metaDBPath := filepath.Join(agyHome, "conversations.db")
		if err := os.MkdirAll(filepath.Dir(metaDBPath), 0700); err != nil {
			t.Fatal(err)
		}
		db, err := sql.Open("sqlite", metaDBPath)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(`CREATE TABLE conversations (id TEXT PRIMARY KEY, metadata BLOB)`)
		if err != nil {
			t.Fatal(err)
		}
		protoMeta := buildProtobufBytes(map[uint64]string{
			2: "gemini-neon-high",
			3: "oldwinter/lx-alma-herdr-b2",
			4: "high",
		})
		if _, err := db.Exec(`INSERT INTO conversations (id, metadata) VALUES (?, ?)`, parentID, protoMeta); err != nil {
			t.Fatal(err)
		}
		_ = db.Close()

		// Parent compact transcript with truncated_fields + invoke_subagent tool_result (spawn only!).
		parentDir := filepath.Join(agyHome, "brain", parentID, ".system_generated", "logs")
		parentCompact := strings.Join([]string{
			`{"type":"user","text":"truncated...","truncated_fields":["text"]}`,
			`{"type":"tool_call","tool_id":"sub_call_1","name":"invoke_subagent","input":{"Role":"Codebase Researcher"}}`,
			`{"type":"tool_result","tool_use_id":"sub_call_1","status":"completed","result":"{\"conversationId\":\"` + childID + `\"}"}`,
		}, "\n") + "\n"
		parentFull := strings.Join([]string{
			`{"type":"user","text":"Full untruncated user prompt from transcript_full.jsonl"}`,
			`{"type":"tool_call","tool_id":"sub_call_1","name":"invoke_subagent","input":{"Role":"Codebase Researcher"}}`,
			`{"type":"tool_result","tool_use_id":"sub_call_1","status":"completed","result":"{\"conversationId\":\"` + childID + `\"}"}`,
		}, "\n") + "\n"
		writeTestFixture(t, filepath.Join(parentDir, "transcript.jsonl"), []byte(parentCompact))
		writeTestFixture(t, filepath.Join(parentDir, "transcript_full.jsonl"), []byte(parentFull))

		// Child transcript initially STILL WORKING (pending tool_call, not completed).
		childLog := filepath.Join(agyHome, "brain", childID, ".system_generated", "logs", "transcript.jsonl")
		writeTestFixture(t, childLog, []byte(`{"type":"tool_call","tool_id":"ct1","name":"grep","input":{"query":"foo"}}`+"\n"))

		eng := NewEngine(EngineOptions{HomeDir: home, AgyHomeDir: agyHome, StateDir: stateDir})
		term := TerminalContext{
			Address: "t5",
			Cwd:     home,
			Argv:    []string{"agy", "--conversation-id", parentID},
		}

		// Phase A: invoke_subagent tool_result returned "completed", but child is STILL RUNNING!
		pageA, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil || !pageA.Supported || pageA.Agent != AgentAgy {
			t.Fatalf("agy pageA failed: err=%v page=%+v", err, pageA)
		}
		if pageA.Items[0].Text != "Full untruncated user prompt from transcript_full.jsonl" {
			t.Fatalf("expected transcript_full backfill, got %q", pageA.Items[0].Text)
		}
		if pageA.Settings == nil || pageA.Settings.Model != "gemini-neon-high" || pageA.Settings.GitBranch != "oldwinter/lx-alma-herdr-b2" {
			t.Fatalf("expected protobuf metadata enrichment, got %+v", pageA.Settings)
		}
		if len(pageA.PendingSubagents) != 1 || !pageA.PendingSubagents[0].Running {
			t.Fatalf("Invariant I12 VIOLATION: invoke_subagent must stay running=true while child is active: %+v", pageA.PendingSubagents)
		}

		// Phase B: Child transcript completes -> parent resolves running=false!
		writeTestFixture(t, childLog, []byte(
			`{"type":"tool_call","tool_id":"ct1","name":"grep","input":{"query":"foo"}}`+"\n"+
				`{"type":"tool_result","tool_use_id":"ct1","result":"matched foo.go"}`+"\n"+
				`{"type":"assistant","text":"Child analysis finished","final":true}`+"\n",
		))
		pageB, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil {
			t.Fatalf("agy pageB: %v", err)
		}
		if len(pageB.PendingSubagents) != 1 || pageB.PendingSubagents[0].Running {
			t.Fatalf("Invariant I12: expected subagent running=false after child finished: %+v", pageB.PendingSubagents)
		}
		// Drill-down into child transcript via validated tool_id.
		subPage, err := eng.ReadSubagent(t.Context(), term, "sub_call_1", PageOptions{})
		if err != nil || !subPage.Supported || len(subPage.Items) != 2 {
			t.Fatalf("agy subagent drill-down failed: err=%v page=%+v", err, subPage)
		}
	})

	t.Run("6_opencode_sqlite_wal_readonly_shadow_copy", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		cwd := filepath.Join(home, "oc-repo")
		dbDir := filepath.Join(home, ".local", "share", "opencode")
		dbPath := filepath.Join(dbDir, "opencode.db")
		if err := os.MkdirAll(dbDir, 0700); err != nil {
			t.Fatal(err)
		}
		db, err := sql.Open("sqlite", dbPath)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(`
			PRAGMA journal_mode=WAL;
			CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, time_updated INTEGER);
			CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, data TEXT);
			CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, time_created INTEGER, data TEXT);
			INSERT INTO session VALUES ('oc-s1', ?, 1000);
			INSERT INTO message VALUES ('m1', 'oc-s1', 1001, '{"role":"user"}');
			INSERT INTO part VALUES ('p1', 'm1', 1001, '{"type":"text","text":"Explain main.go"}');
			INSERT INTO message VALUES ('m2', 'oc-s1', 1002, '{"role":"assistant","modelID":"gpt-5","tokens":{"input":1200}}');
			INSERT INTO part VALUES ('p2', 'm2', 1002, '{"type":"tool","callID":"tc1","tool":"read","state":{"status":"completed","input":{"path":"main.go"},"output":"package main"}}');
			INSERT INTO part VALUES ('p3', 'm2', 1003, '{"type":"text","text":"main.go starts the daemon."}');
		`, cwd)
		if err != nil {
			t.Fatal(err)
		}
		_ = db.Close()

		// Record exact directory listing and mtime before reading to prove ZERO writes to source DB dir!
		beforeInfo, err := os.Stat(dbPath)
		if err != nil {
			t.Fatal(err)
		}
		beforeEntries, _ := os.ReadDir(dbDir)

		eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
		term := TerminalContext{Address: "t6", Cwd: cwd, Argv: []string{"opencode"}}
		page, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil || !page.Supported || page.Agent != AgentOpenCode || page.SessionID != "oc-s1" {
			t.Fatalf("opencode failed: err=%v page=%+v", err, page)
		}
		if len(page.Items) != 3 || page.Settings == nil || page.Settings.Model != "gpt-5" {
			t.Fatalf("unexpected opencode items/settings: %+v", page)
		}
		afterInfo, _ := os.Stat(dbPath)
		afterEntries, _ := os.ReadDir(dbDir)
		if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) || len(afterEntries) != len(beforeEntries) {
			t.Fatalf("source opencode DB directory was modified during read-only shadow copy!")
		}
	})

	t.Run("7_grok_sqlite_readonly_shadow_copy", func(t *testing.T) {
		home := t.TempDir()
		stateDir := t.TempDir()
		grokDir := filepath.Join(home, ".grok")
		dbPath := filepath.Join(grokDir, "grok.db")
		if err := os.MkdirAll(grokDir, 0700); err != nil {
			t.Fatal(err)
		}
		db, err := sql.Open("sqlite", dbPath)
		if err != nil {
			t.Fatal(err)
		}
		_, err = db.Exec(`
			PRAGMA journal_mode=WAL;
			CREATE TABLE sessions (id TEXT PRIMARY KEY, updated_at INTEGER);
			CREATE TABLE messages (session_id TEXT, role TEXT, content TEXT, model TEXT, created_at TEXT);
			INSERT INTO sessions VALUES ('grok-1', 2000);
			INSERT INTO messages VALUES ('grok-1', 'user', 'Summarize diff', 'grok-4', '2026-12-25T04:10:00Z');
			INSERT INTO messages VALUES ('grok-1', 'assistant', 'Looks clean.', 'grok-4', '2026-12-25T04:10:01Z');
		`)
		if err != nil {
			t.Fatal(err)
		}
		_ = db.Close()

		beforeInfo, _ := os.Stat(dbPath)
		eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
		term := TerminalContext{Address: "t7", Cwd: home, Argv: []string{"grok"}}
		page, err := eng.ReadConversation(t.Context(), term, PageOptions{})
		if err != nil || !page.Supported || page.Agent != AgentGrok || len(page.Items) != 2 {
			t.Fatalf("grok failed: err=%v page=%+v", err, page)
		}
		if page.Settings == nil || page.Settings.Model != "grok-4" {
			t.Fatalf("unexpected grok settings: %+v", page.Settings)
		}
		afterInfo, _ := os.Stat(dbPath)
		if !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
			t.Fatalf("source grok.db was modified!")
		}
	})
}

func TestInvariantI4Over2300EntriesNoCliffClearAndIncrementalReads(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	cwd := filepath.Join(home, "big-repo")
	proj := claudeProjectUnsafeRe.ReplaceAllString(cwd, "-")
	sid := "2ce5e415-0000-4000-8000-000000002300"
	file := filepath.Join(home, ".claude", "projects", proj, sid+".jsonl")

	var sb strings.Builder
	for i := range 2350 {
		fmt.Fprintf(&sb, `{"type":"user","sessionId":"%s","message":{"content":"Turn %d message body"}}`+"\n", sid, i)
	}
	writeTestFixture(t, file, []byte(sb.String()))

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	sk := NewScanKeep(ScanKeepOptions{
		StateDir:           stateDir,
		MaxEntries:         8,
		PersistMinInterval: time.Millisecond,
		Now:                func() time.Time { return now },
	})
	eng := NewEngine(EngineOptions{
		HomeDir:  home,
		StateDir: stateDir,
		ScanKeep: sk,
		Now:      func() time.Time { return now },
	})
	term := TerminalContext{Address: "t-big", Cwd: cwd, Argv: []string{"claude", "--session-id", sid}}

	// Initial full scan of 2350 entries.
	page1, err := eng.ReadConversation(t.Context(), term, PageOptions{Limit: 60})
	if err != nil || !page1.Supported || len(page1.Items) != 60 || !page1.HasMore {
		t.Fatalf("initial page failed: err=%v len=%d has_more=%v", err, len(page1.Items), page1.HasMore)
	}
	scannedAfterInit := eng.TotalBytesScanned()
	if scannedAfterInit == 0 {
		t.Fatal("expected initial scan bytes > 0")
	}

	// Steady-state re-poll with unchanged file: MUST read 0 payload bytes!
	page2, err := eng.ReadConversation(t.Context(), term, PageOptions{Limit: 60})
	if err != nil || len(page2.Items) != 60 {
		t.Fatalf("steady-state poll failed: err=%v", err)
	}
	if eng.TotalBytesScanned() != scannedAfterInit {
		t.Fatalf("steady-state unchanged poll re-read %d bytes, want 0", eng.TotalBytesScanned()-scannedAfterInit)
	}

	// Append 1 new entry: MUST read ONLY the grown bytes!
	appended := `{"type":"assistant","message":{"content":"Turn 2350 incremental reply"}}` + "\n"
	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(appended); err != nil {
		_ = f.Close()
		t.Fatal(err)
	}
	_ = f.Close()

	now = now.Add(time.Second)
	page3, err := eng.ReadConversation(t.Context(), term, PageOptions{Limit: 60})
	if err != nil || len(page3.Items) != 60 || page3.Items[59].Text != "Turn 2350 incremental reply" {
		t.Fatalf("incremental append failed: err=%v last=%+v", err, page3.Items[len(page3.Items)-1])
	}
	delta := eng.TotalBytesScanned() - scannedAfterInit
	if delta != int64(len(appended)) {
		t.Fatalf("Invariant I4 VIOLATION: expected incremental scan of %d bytes, read %d bytes", len(appended), delta)
	}

	// Verify byte-offset backward paging with ?before=<start>.
	before := page3.Start
	older, err := eng.ReadConversation(t.Context(), term, PageOptions{Before: &before, Limit: 60})
	if err != nil || len(older.Items) != 60 || !older.HasMore || older.End > before {
		t.Fatalf("backward paging failed: err=%v start=%d end=%d before=%d len=%d", err, older.Start, older.End, before, len(older.Items))
	}

	// Verify ScanKeep single-entry LRU eviction NEVER cliff-clears when adding 20 entries > MaxEntries=8.
	for i := range 20 {
		now = now.Add(time.Second)
		sk.Save(&FileCheckpoint{
			Path:         filepath.Join(stateDir, fmt.Sprintf("f-%02d.jsonl", i)),
			Agent:        AgentClaude,
			Size:         100,
			ParsedOffset: 100,
		}, false)
		if sk.Len() > 8 {
			t.Fatalf("ScanKeep exceeded MaxEntries: %d", sk.Len())
		}
		if i >= 7 && sk.Len() != 8 {
			t.Fatalf("Invariant I4 CLIFF-CLEAR detected: len dropped to %d at step %d", sk.Len(), i)
		}
	}
	if err := sk.Flush(); err != nil {
		t.Fatalf("Flush failed: %v", err)
	}
	if info, err := os.Stat(filepath.Join(stateDir, "scankeep.json")); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0600) {
		t.Fatalf("scankeep.json missing or wrong mode: err=%v info=%v", err, info)
	}
}

func TestRemoteMachineIncrementalMirror(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

	var calls int
	chunks := []RemoteChunk{
		{
			Agent:      AgentClaude,
			SessionID:  "remote-s1",
			RemotePath: "/home/vps/.claude/projects/-srv/remote-s1.jsonl",
			Offset:     0,
			TotalSize:  60,
			Data:       []byte(`{"type":"user","message":{"content":"hello from remote"}}` + "\n"),
		},
		{
			Agent:      AgentClaude,
			SessionID:  "remote-s1",
			RemotePath: "/home/vps/.claude/projects/-srv/remote-s1.jsonl",
			Offset:     58,
			TotalSize:  120,
			Data:       []byte(`{"type":"assistant","message":{"content":"remote reply"}}` + "\n"),
		},
	}
	source := remoteSourceFunc(func(_ context.Context, machine string, _ TerminalContext, fromOffset int64, maxBytes int64) (RemoteChunk, error) {
		if machine != "vps" {
			t.Fatalf("unexpected machine %q", machine)
		}
		if maxBytes != remoteMirrorMaxChunkBytes {
			t.Fatalf("maxBytes=%d, want %d", maxBytes, remoteMirrorMaxChunkBytes)
		}
		idx := min(calls, len(chunks)-1)
		calls++
		return chunks[idx], nil
	})

	eng := NewEngine(EngineOptions{
		HomeDir:      t.TempDir(),
		StateDir:     stateDir,
		RemoteSource: source,
		Now:          func() time.Time { return now },
	})
	term := TerminalContext{Address: "vps/t7", Cwd: "/srv"}

	p1, err := eng.ReadConversation(t.Context(), term, PageOptions{})
	if err != nil || !p1.Supported || len(p1.Items) != 1 || p1.Items[0].Text != "hello from remote" {
		t.Fatalf("remote initial mirror failed: err=%v page=%+v", err, p1)
	}
	// Within 800ms throttle window, source must NOT be called again.
	now = now.Add(400 * time.Millisecond)
	_, _ = eng.ReadConversation(t.Context(), term, PageOptions{})
	if calls != 1 {
		t.Fatalf("expected 800ms throttle, got %d calls", calls)
	}
	// After 800ms, incremental chunk is appended.
	now = now.Add(500 * time.Millisecond)
	p2, err := eng.ReadConversation(t.Context(), term, PageOptions{})
	if err != nil || len(p2.Items) != 2 || p2.Items[1].Text != "remote reply" {
		t.Fatalf("remote incremental append failed: err=%v page=%+v", err, p2)
	}
}

type remoteSourceFunc func(ctx context.Context, machine string, term TerminalContext, fromOffset int64, maxBytes int64) (RemoteChunk, error)

func (f remoteSourceFunc) FetchRemoteChunk(ctx context.Context, machine string, term TerminalContext, fromOffset int64, maxBytes int64) (RemoteChunk, error) {
	return f(ctx, machine, term, fromOffset, maxBytes)
}

func TestStreamOrderedCatchupIncrementalSessionChangedAndCleanup(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	cwd := filepath.Join(home, "stream-repo")
	proj := claudeProjectUnsafeRe.ReplaceAllString(cwd, "-")
	sid := "2ce5e415-0000-4000-8000-000000000099"
	file := filepath.Join(home, ".claude", "projects", proj, sid+".jsonl")
	writeTestFixture(t, file, []byte(`{"type":"user","sessionId":"`+sid+`","message":{"content":"initial"}}`+"\n"))

	eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
	term := TerminalContext{Address: "t-stream", Cwd: cwd, Argv: []string{"claude", "--session-id", sid}}

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	var mu sync.Mutex
	var events []StreamEvent
	gotInitial := make(chan struct{}, 1)
	gotIncremental := make(chan struct{}, 1)
	gotSessionChanged := make(chan struct{}, 1)

	done := make(chan error, 1)
	go func() {
		done <- eng.Stream(ctx, term, StreamOptions{Interval: 25 * time.Millisecond}, func(ev StreamEvent) error {
			mu.Lock()
			events = append(events, ev)
			mu.Unlock()
			if ev.Type == StreamEventItems {
				raw, _ := json.Marshal(ev.Data)
				if strings.Contains(string(raw), "initial") {
					select {
					case gotInitial <- struct{}{}:
					default:
					}
				}
				if strings.Contains(string(raw), "incremental-2") {
					select {
					case gotIncremental <- struct{}{}:
					default:
					}
				}
			}
			if ev.Type == StreamEventSessionChanged {
				select {
				case gotSessionChanged <- struct{}{}:
				default:
				}
			}
			return nil
		})
	}()

	select {
	case <-gotInitial:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial catch-up items event")
	}

	// Append incremental update.
	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = f.WriteString(`{"type":"assistant","message":{"content":"incremental-2"}}` + "\n")
	_ = f.Close()

	select {
	case <-gotIncremental:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for incremental update")
	}

	// Truncate file to trigger session_changed.
	writeTestFixture(t, file, []byte(`{"type":"user","sessionId":"`+sid+`","message":{"content":"fresh"}}`+"\n"))
	select {
	case <-gotSessionChanged:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for session_changed on truncation")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Stream did not exit promptly after context cancellation (goroutine leak)")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(events) < 3 || events[0].Type != StreamEventItems {
		t.Fatalf("expected initial items first, got events=%+v", events)
	}
}

func TestImageStoreValidationAtomicAndLRU(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "images")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	store := NewImageStore(ImageStoreOptions{
		RootDir:       dir,
		MaxImageBytes: 256,
		MaxTotalBytes: 200,
		Now:           func() time.Time { return now },
	})

	ref1, err := store.Put(samplePNGBytes, "image/png", "/api/v1/computers/c1/herdr-core/image")
	if err != nil {
		t.Fatalf("Put png1 failed: %v", err)
	}
	if !IsValidImageName(ref1.Name) || ref1.MIME != "image/png" {
		t.Fatalf("invalid ref1: %+v", ref1)
	}
	gotBytes, gotMIME, err := store.Read(ref1.Name)
	if err != nil || gotMIME != "image/png" || len(gotBytes) != len(samplePNGBytes) {
		t.Fatalf("Read failed: err=%v mime=%q len=%d", err, gotMIME, len(gotBytes))
	}

	// Reject traversal, symlinks, bad extensions, oversized payloads, unsupported MIME.
	for _, bad := range []string{"../etc/passwd", "a/b.png", "deadbeef.png", strings.Repeat("a", 32) + ".svg", "..\\x.png"} {
		if _, _, err := store.Read(bad); !errors.Is(err, ErrInvalidImageName) {
			t.Fatalf("expected ErrInvalidImageName for %q, got %v", bad, err)
		}
	}
	if _, err := store.Put(make([]byte, 300), "image/png", ""); !errors.Is(err, ErrImageTooLarge) {
		t.Fatalf("expected ErrImageTooLarge, got %v", err)
	}
	if _, err := store.Put([]byte("<svg/>"), "image/svg+xml", ""); !errors.Is(err, ErrUnsupportedImageMIME) {
		t.Fatalf("expected ErrUnsupportedImageMIME, got %v", err)
	}

	// Verify LRU pruning evicts oldest image without cliff-clearing newer ones.
	now = now.Add(time.Second)
	png2 := append(append([]byte(nil), samplePNGBytes...), 1)
	ref2, err := store.Put(png2, "image/png", "")
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(time.Second)
	png3 := append(append([]byte(nil), samplePNGBytes...), 2)
	ref3, err := store.Put(png3, "image/png", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := store.Read(ref1.Name); err == nil {
		t.Fatalf("expected oldest image %s to be LRU-evicted", ref1.Name)
	}
	if _, _, err := store.Read(ref2.Name); err != nil {
		t.Fatalf("expected second image %s to remain (no cliff clear): %v", ref2.Name, err)
	}
	if _, _, err := store.Read(ref3.Name); err != nil {
		t.Fatalf("expected newest image %s to remain: %v", ref3.Name, err)
	}
}

func TestMultiInstanceSameCWDDisambiguation(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	cwd := filepath.Join(home, "shared-cwd")
	proj := claudeProjectUnsafeRe.ReplaceAllString(cwd, "-")
	f1 := filepath.Join(home, ".claude", "projects", proj, "aaaa1111-0000-4000-8000-000000000001.jsonl")
	f2 := filepath.Join(home, ".claude", "projects", proj, "bbbb2222-0000-4000-8000-000000000002.jsonl")
	writeTestFixture(t, f1, []byte(`{"type":"user","message":{"content":"Pane 1 task"}}`+"\n"))
	writeTestFixture(t, f2, []byte(`{"type":"user","message":{"content":"Pane 2 task"}}`+"\n"))

	eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
	t1 := TerminalContext{Address: "t1", Cwd: cwd, CreatedMS: 1000, Argv: []string{"claude"}}
	t2 := TerminalContext{Address: "t2", Cwd: cwd, CreatedMS: 2000, Argv: []string{"claude"}}

	p1, err := eng.ReadConversation(t.Context(), t1, PageOptions{})
	if err != nil || !p1.Supported {
		t.Fatalf("pane 1 failed: %v %+v", err, p1)
	}
	p2, err := eng.ReadConversation(t.Context(), t2, PageOptions{})
	if err != nil || !p2.Supported {
		t.Fatalf("pane 2 failed: %v %+v", err, p2)
	}
	if p1.SourcePath == p2.SourcePath {
		t.Fatalf("same-CWD disambiguation failed: both panes bound to %s", p1.SourcePath)
	}
}

func TestToolInputRedactionAcrossConversationAndStream(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	cwd := filepath.Join(home, "redact-repo")
	proj := claudeProjectUnsafeRe.ReplaceAllString(cwd, "-")
	sid := "2ce5e415-0000-4000-8000-000000000777"
	file := filepath.Join(home, ".claude", "projects", proj, sid+".jsonl")

	initialLine := `{"type":"assistant","sessionId":"` + sid + `","message":{"content":[{"type":"tool_use","id":"toolu_sec_1","name":"custom_api","input":{"password":"hunter2","token":987654321,"pin":432199,"secret":true,"auth":{"secret":"nested-auth-secret-999"},"headers":{"Authorization":"raw-header-secret-888","X-Safe":"visible-header"},"nested":{"config":{"secret":"deep-nested-secret-666","pin":654321}},"entries":[{"password":"slice-secret-555","pin":112233,"note":"Bearer slice-bearer-secret-444"}],"note":"free text sk-ant-api03-1234567890abcdefghij1234567890","host":"api.example.test","port":443}}]}}` + "\n"
	writeTestFixture(t, file, []byte(initialLine))

	eng := NewEngine(EngineOptions{HomeDir: home, StateDir: stateDir})
	term := TerminalContext{Address: "t-sec", Cwd: cwd, Argv: []string{"claude", "--session-id", sid}}

	forbiddenLeaks := []string{
		"hunter2",
		"987654321",
		"432199",
		"nested-auth-secret-999",
		"raw-header-secret-888",
		"deep-nested-secret-666",
		"654321",
		"slice-secret-555",
		"112233",
		"slice-bearer-secret-444",
		"1234567890abcdefghij1234567890",
		"incremental-pw-333",
		"889900",
		"inc-auth-secret-222",
		"inc-header-secret-111",
	}

	assertNoLeaks := func(label string, payload []byte) {
		t.Helper()
		s := string(payload)
		for _, secret := range forbiddenLeaks {
			if strings.Contains(s, secret) {
				t.Fatalf("%s leaked secret %q in payload: %s", label, secret, s)
			}
		}
	}

	// 1. Conversation API path must redact all top-level and nested secrets.
	page, err := eng.ReadConversation(t.Context(), term, PageOptions{Limit: 60})
	if err != nil || !page.Supported || len(page.Items) != 1 || page.Items[0].Tool == nil {
		t.Fatalf("ReadConversation failed: err=%v page=%+v", err, page)
	}
	rawPage, err := json.Marshal(page)
	if err != nil {
		t.Fatal(err)
	}
	assertNoLeaks("ReadConversation", rawPage)

	inp := page.Items[0].Tool.Input
	for _, key := range []string{"password", "token", "pin", "secret", "auth"} {
		if inp[key] != "[REDACTED]" {
			t.Fatalf("expected input[%q] == [REDACTED], got %#v", key, inp[key])
		}
	}
	headers, _ := inp["headers"].(map[string]any)
	if headers["Authorization"] != "[REDACTED]" || headers["X-Safe"] != "visible-header" {
		t.Fatalf("unexpected headers redaction: %#v", headers)
	}
	nested, _ := inp["nested"].(map[string]any)
	cfg, _ := nested["config"].(map[string]any)
	if cfg["secret"] != "[REDACTED]" || cfg["pin"] != "[REDACTED]" {
		t.Fatalf("unexpected nested config redaction: %#v", cfg)
	}
	entries, _ := inp["entries"].([]any)
	if len(entries) != 1 {
		t.Fatalf("expected 1 entry in slice, got %#v", entries)
	}
	entry0, _ := entries[0].(map[string]any)
	if entry0["password"] != "[REDACTED]" || entry0["pin"] != "[REDACTED]" {
		t.Fatalf("unexpected slice entry redaction: %#v", entry0)
	}
	if inp["host"] != "api.example.test" || inp["port"] != float64(443) {
		t.Fatalf("safe fields should survive redaction: host=%#v port=%#v", inp["host"], inp["port"])
	}

	// 2. Stream SSE path (initial catch-up + incremental append) must never leak secrets.
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()

	gotInitial := make(chan struct{}, 1)
	gotIncremental := make(chan struct{}, 1)
	var mu sync.Mutex
	var streamPayloads [][]byte

	done := make(chan error, 1)
	go func() {
		done <- eng.Stream(ctx, term, StreamOptions{Interval: 20 * time.Millisecond}, func(ev StreamEvent) error {
			raw, _ := json.Marshal(ev)
			mu.Lock()
			streamPayloads = append(streamPayloads, raw)
			mu.Unlock()
			if ev.Type == StreamEventItems {
				if strings.Contains(string(raw), "toolu_sec_1") {
					select {
					case gotInitial <- struct{}{}:
					default:
					}
				}
				if strings.Contains(string(raw), "toolu_sec_2") {
					select {
					case gotIncremental <- struct{}{}:
					default:
					}
				}
			}
			return nil
		})
	}()

	select {
	case <-gotInitial:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for initial redacted stream event")
	}

	f, err := os.OpenFile(file, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	incLine := `{"type":"assistant","message":{"content":[{"type":"tool_use","id":"toolu_sec_2","name":"custom_api","input":{"password":"incremental-pw-333","token":889900,"auth":{"secret":"inc-auth-secret-222"},"headers":{"Authorization":"inc-header-secret-111"}}}]}}` + "\n"
	_, _ = f.WriteString(incLine)
	_ = f.Close()

	select {
	case <-gotIncremental:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for incremental redacted stream event")
	}

	cancel()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Stream did not exit after cancel")
	}

	mu.Lock()
	defer mu.Unlock()
	if len(streamPayloads) < 2 {
		t.Fatalf("expected at least 2 stream events, got %d", len(streamPayloads))
	}
	for i, payload := range streamPayloads {
		assertNoLeaks(fmt.Sprintf("StreamEvent[%d]", i), payload)
	}
}

func TestRemoteMirrorEvictionAndPruneRemoveDiskFiles(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

	remotePathByAddr := map[string]string{
		"vps/t1": "/home/vps/.claude/projects/-srv/s1.jsonl",
		"vps/t2": "/home/vps/.claude/projects/-srv/s2.jsonl",
		"vps/t3": "/home/vps/.claude/projects/-srv/s3.jsonl",
	}
	source := remoteSourceFunc(func(_ context.Context, _ string, term TerminalContext, _ int64, _ int64) (RemoteChunk, error) {
		return RemoteChunk{
			Agent:      AgentClaude,
			SessionID:  "sid-" + term.Address,
			RemotePath: remotePathByAddr[term.Address],
			Offset:     0,
			TotalSize:  48,
			Data:       []byte(`{"type":"user","message":{"content":"hello"}}` + "\n"),
		}, nil
	})

	mirror := NewRemoteMirror(stateDir, source, func() time.Time { return now })
	mirror.maxEntries = 2

	ref1, err := mirror.Sync(t.Context(), TerminalContext{Address: "vps/t1", Cwd: "/srv"})
	if err != nil || ref1 == nil {
		t.Fatalf("sync t1 failed: err=%v ref=%+v", err, ref1)
	}
	if _, err := os.Stat(ref1.FullPath); err != nil {
		t.Fatalf("expected t1 mirror file on disk: %v", err)
	}

	now = now.Add(time.Second)
	ref2, err := mirror.Sync(t.Context(), TerminalContext{Address: "vps/t2", Cwd: "/srv"})
	if err != nil || ref2 == nil {
		t.Fatalf("sync t2 failed: err=%v ref=%+v", err, ref2)
	}
	if _, err := os.Stat(ref2.FullPath); err != nil {
		t.Fatalf("expected t2 mirror file on disk: %v", err)
	}

	// Syncing a 3rd address with maxEntries=2 must LRU-evict vps/t1 AND delete its file on disk.
	now = now.Add(time.Second)
	ref3, err := mirror.Sync(t.Context(), TerminalContext{Address: "vps/t3", Cwd: "/srv"})
	if err != nil || ref3 == nil {
		t.Fatalf("sync t3 failed: err=%v ref=%+v", err, ref3)
	}
	if _, err := os.Stat(ref1.FullPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected evicted mirror file %s to be deleted, stat err=%v", ref1.FullPath, err)
	}
	if _, err := os.Stat(ref2.FullPath); err != nil {
		t.Fatalf("expected live mirror file t2 to remain: %v", err)
	}
	if _, err := os.Stat(ref3.FullPath); err != nil {
		t.Fatalf("expected live mirror file t3 to remain: %v", err)
	}

	// Session switch on vps/t2 must remove the previous mirror file on disk.
	now = now.Add(time.Second)
	remotePathByAddr["vps/t2"] = "/home/vps/.claude/projects/-srv/s2-next.jsonl"
	ref2Next, err := mirror.Sync(t.Context(), TerminalContext{Address: "vps/t2", Cwd: "/srv"})
	if err != nil || ref2Next == nil || ref2Next.FullPath == ref2.FullPath {
		t.Fatalf("session switch sync t2 failed: err=%v ref=%+v", err, ref2Next)
	}
	if _, err := os.Stat(ref2.FullPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected old session mirror file %s to be deleted, stat err=%v", ref2.FullPath, err)
	}
	if _, err := os.Stat(ref2Next.FullPath); err != nil {
		t.Fatalf("expected new session mirror file %s to exist: %v", ref2Next.FullPath, err)
	}

	// Guard check: an entry pointing outside mirrorRoot must never be deleted on Prune.
	outsideFile := filepath.Join(stateDir, "outside-keep.jsonl")
	if err := os.WriteFile(outsideFile, []byte("keep"), 0600); err != nil {
		t.Fatal(err)
	}
	mirror.mu.Lock()
	mirror.entries["vps/escape"] = &remoteMirrorEntry{
		localPath:  outsideFile,
		lastSyncAt: now.Add(-time.Hour),
	}
	mirror.mu.Unlock()

	// Prune keeping only vps/t3 must remove vps/t2's file and leave both vps/t3 and outsideFile intact.
	mirror.Prune(map[string]struct{}{"vps/t3": {}})
	if _, err := os.Stat(ref2Next.FullPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected pruned mirror file %s to be deleted, stat err=%v", ref2Next.FullPath, err)
	}
	if _, err := os.Stat(ref3.FullPath); err != nil {
		t.Fatalf("expected live mirror file t3 to remain after prune: %v", err)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("expected file outside mirrorRoot to never be deleted: %v", err)
	}
}

func jsonQuote(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}
