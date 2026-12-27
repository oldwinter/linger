package daemon

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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

	lingercontext "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/context"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/registration"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/sqlitedb"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/storagemanager"
)

const (
	upgradeFakeRuntimeEnv = "LINGER_UPGRADE_E2E_FAKE_RUNTIME"
)

func init() {
	if runtimeKind := os.Getenv(upgradeFakeRuntimeEnv); runtimeKind != "" {
		os.Exit(runUpgradeFakeRuntime(runtimeKind, os.Args[1:]))
	}
}

type upgradeFakeRecord struct {
	Runtime       string `json:"runtime"`
	Method        string `json:"method"`
	SessionID     string `json:"session_id,omitempty"`
	Cwd           string `json:"cwd,omitempty"`
	ProcessCwd    string `json:"process_cwd,omitempty"`
	MemoryContent string `json:"memory_content,omitempty"`
	LegacyContent string `json:"legacy_content,omitempty"`
	PromptText    string `json:"prompt_text,omitempty"`
}

func appendUpgradeFakeRecord(cwd string, rec upgradeFakeRecord) {
	if cwd == "" {
		return
	}
	pgDir := filepath.Join(cwd, "playground")
	if err := os.MkdirAll(pgDir, 0o750); err != nil {
		return
	}
	path := filepath.Join(pgDir, "fake-runtime-records.jsonl")
	encoded, err := json.Marshal(rec)
	if err != nil {
		return
	}
	f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	_, _ = f.Write(append(encoded, '\n'))
	_ = f.Close()
}

func readFileTrimmed(path string) string {
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func writeUpgradeTurnMarker(cwd, prefix string, turn int, sessionID string) {
	if cwd == "" {
		return
	}
	pgDir := filepath.Join(cwd, "playground")
	if err := os.MkdirAll(pgDir, 0o750); err != nil {
		return
	}
	markerPath := filepath.Join(pgDir, fmt.Sprintf("%s-turn-%d.txt", prefix, turn))
	_ = os.WriteFile(markerPath, []byte(fmt.Sprintf("session=%s turn=%d\n", sessionID, turn)), 0o600)
}

func runUpgradeFakeRuntime(kind string, args []string) int {
	switch kind {
	case "antigravity":
		return runUpgradeFakeAntigravity()
	case "codex":
		return runUpgradeFakeCodex(args)
	default:
		return 2
	}
}

func runUpgradeFakeAntigravity() int {
	writer := bufio.NewWriter(os.Stdout)
	send := func(msg map[string]any) {
		msg["jsonrpc"] = "2.0"
		raw, _ := json.Marshal(msg)
		_, _ = writer.Write(append(raw, '\n'))
		_ = writer.Flush()
	}
	procCwd, _ := os.Getwd()
	activeSessionID := "agy-sess-new"
	activeCwd := procCwd
	turnNum := 0

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if json.Unmarshal(line, &req) != nil || len(req.ID) == 0 || req.Method == "" {
			continue
		}
		switch req.Method {
		case "initialize":
			send(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"protocolVersion": 1,
					"agentCapabilities": map[string]any{
						"sessionCapabilities": map[string]any{
							"list":   map[string]any{},
							"resume": map[string]any{},
						},
					},
				},
			})
		case "session/list":
			send(map[string]any{"id": req.ID, "result": map[string]any{"sessions": []any{}}})
		case "session/resume", "session/load":
			if sid, _ := req.Params["sessionId"].(string); sid != "" {
				activeSessionID = sid
			}
			if cwd, _ := req.Params["cwd"].(string); cwd != "" {
				activeCwd = cwd
			}
			appendUpgradeFakeRecord(activeCwd, upgradeFakeRecord{
				Runtime:       "antigravity",
				Method:        req.Method,
				SessionID:     activeSessionID,
				Cwd:           activeCwd,
				ProcessCwd:    procCwd,
				MemoryContent: readFileTrimmed(filepath.Join(activeCwd, "memory", "MEMORY.md")),
				LegacyContent: readFileTrimmed(filepath.Join(activeCwd, "playground", "legacy-note.txt")),
			})
			send(map[string]any{"id": req.ID, "result": map[string]any{"sessionId": activeSessionID}})
		case "session/new":
			activeSessionID = "agy-sess-brand-new"
			if cwd, _ := req.Params["cwd"].(string); cwd != "" {
				activeCwd = cwd
			}
			appendUpgradeFakeRecord(activeCwd, upgradeFakeRecord{
				Runtime:    "antigravity",
				Method:     req.Method,
				SessionID:  activeSessionID,
				Cwd:        activeCwd,
				ProcessCwd: procCwd,
			})
			send(map[string]any{"id": req.ID, "result": map[string]any{"sessionId": activeSessionID}})
		case "session/prompt":
			turnNum++
			promptText := extractACPPromptText(req.Params["prompt"])
			writeUpgradeTurnMarker(activeCwd, "agy", turnNum, activeSessionID)
			appendUpgradeFakeRecord(activeCwd, upgradeFakeRecord{
				Runtime:       "antigravity",
				Method:        req.Method,
				SessionID:     activeSessionID,
				Cwd:           activeCwd,
				ProcessCwd:    procCwd,
				MemoryContent: readFileTrimmed(filepath.Join(activeCwd, "memory", "MEMORY.md")),
				LegacyContent: readFileTrimmed(filepath.Join(activeCwd, "playground", "legacy-note.txt")),
				PromptText:    promptText,
			})
			send(map[string]any{
				"method": "session/update",
				"params": map[string]any{
					"sessionId": activeSessionID,
					"update": map[string]any{
						"sessionUpdate": "agent_message_chunk",
						"content": map[string]any{
							"type": "text",
							"text": fmt.Sprintf("antigravity resumed %s turn %d", activeSessionID, turnNum),
						},
					},
				},
			})
			send(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"stopReason": "end_turn",
					"usage": map[string]any{
						"inputTokens":  12,
						"outputTokens": 6,
					},
				},
			})
		default:
			send(map[string]any{"id": req.ID, "result": map[string]any{}})
		}
	}
	return 0
}

func extractACPPromptText(raw any) string {
	items, ok := raw.([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if text, ok := m["text"].(string); ok && text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n")
}

func runUpgradeFakeCodex(args []string) int {
	if len(args) == 1 && args[0] == "--version" {
		_, _ = fmt.Fprintln(os.Stdout, "codex-cli 0.171.0")
		return 0
	}
	writer := bufio.NewWriter(os.Stdout)
	send := func(msg map[string]any) {
		msg["jsonrpc"] = "2.0"
		raw, _ := json.Marshal(msg)
		_, _ = writer.Write(append(raw, '\n'))
		_ = writer.Flush()
	}
	procCwd, _ := os.Getwd()
	activeThreadID := "codex-thr-new"
	activeCwd := procCwd
	turnNum := 0

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 0, 64*1024), 4*1024*1024)
	for scanner.Scan() {
		line := bytes.TrimSpace(scanner.Bytes())
		if len(line) == 0 {
			continue
		}
		var req struct {
			ID     json.RawMessage `json:"id"`
			Method string          `json:"method"`
			Params map[string]any  `json:"params"`
		}
		if json.Unmarshal(line, &req) != nil || len(req.ID) == 0 || req.Method == "" {
			continue
		}
		switch req.Method {
		case "config/read":
			send(map[string]any{
				"id": req.ID,
				"result": map[string]any{
					"config": map[string]any{
						"features": map[string]any{
							"memories":    false,
							"memory_tool": false,
						},
					},
				},
			})
		case "thread/resume":
			if tid, _ := req.Params["threadId"].(string); tid != "" {
				activeThreadID = tid
			}
			if cwd, _ := req.Params["cwd"].(string); cwd != "" {
				activeCwd = cwd
			}
			appendUpgradeFakeRecord(activeCwd, upgradeFakeRecord{
				Runtime:       "codex",
				Method:        req.Method,
				SessionID:     activeThreadID,
				Cwd:           activeCwd,
				ProcessCwd:    procCwd,
				MemoryContent: readFileTrimmed(filepath.Join(activeCwd, "memory", "MEMORY.md")),
				LegacyContent: readFileTrimmed(filepath.Join(activeCwd, "playground", "legacy-note.txt")),
			})
			send(map[string]any{
				"id":     req.ID,
				"result": map[string]any{"thread": map[string]any{"id": activeThreadID}},
			})
		case "thread/start":
			activeThreadID = "codex-thr-brand-new"
			if cwd, _ := req.Params["cwd"].(string); cwd != "" {
				activeCwd = cwd
			}
			appendUpgradeFakeRecord(activeCwd, upgradeFakeRecord{
				Runtime:    "codex",
				Method:     req.Method,
				SessionID:  activeThreadID,
				Cwd:        activeCwd,
				ProcessCwd: procCwd,
			})
			send(map[string]any{
				"id":     req.ID,
				"result": map[string]any{"thread": map[string]any{"id": activeThreadID}},
			})
		case "turn/start":
			turnNum++
			if tid, _ := req.Params["threadId"].(string); tid != "" {
				activeThreadID = tid
			}
			promptText := extractCodexPromptText(req.Params["input"])
			writeUpgradeTurnMarker(activeCwd, "codex", turnNum, activeThreadID)
			appendUpgradeFakeRecord(activeCwd, upgradeFakeRecord{
				Runtime:       "codex",
				Method:        req.Method,
				SessionID:     activeThreadID,
				Cwd:           activeCwd,
				ProcessCwd:    procCwd,
				MemoryContent: readFileTrimmed(filepath.Join(activeCwd, "memory", "MEMORY.md")),
				LegacyContent: readFileTrimmed(filepath.Join(activeCwd, "playground", "legacy-note.txt")),
				PromptText:    promptText,
			})
			turnID := fmt.Sprintf("turn-%d", turnNum)
			send(map[string]any{"id": req.ID, "result": map[string]any{}})
			send(map[string]any{
				"method": "turn/started",
				"params": map[string]any{
					"threadId": activeThreadID,
					"turn":     map[string]any{"id": turnID},
				},
			})
			send(map[string]any{
				"method": "item/completed",
				"params": map[string]any{
					"threadId": activeThreadID,
					"turnId":   turnID,
					"item": map[string]any{
						"type": "agentMessage",
						"id":   fmt.Sprintf("msg-%d", turnNum),
						"text": fmt.Sprintf("codex resumed %s turn %d", activeThreadID, turnNum),
					},
				},
			})
			send(map[string]any{
				"method": "turn/completed",
				"params": map[string]any{
					"threadId": activeThreadID,
					"turn": map[string]any{
						"id":     turnID,
						"status": "completed",
					},
				},
			})
		default:
			send(map[string]any{"id": req.ID, "result": map[string]any{}})
		}
	}
	return 0
}

func extractCodexPromptText(raw any) string {
	items, ok := raw.([]any)
	if !ok {
		return ""
	}
	var parts []string
	for _, item := range items {
		m, ok := item.(map[string]any)
		if !ok {
			continue
		}
		if text, ok := m["text"].(string); ok && text != "" {
			parts = append(parts, text)
		}
	}
	return strings.Join(parts, "\n")
}

func canonicalTestPath(path string) string {
	cleaned := filepath.Clean(path)
	if resolved, err := filepath.EvalSymlinks(cleaned); err == nil {
		return filepath.Clean(resolved)
	}
	return cleaned
}

func readWorkspaceFakeRecords(t *testing.T, workspaces ...string) []upgradeFakeRecord {
	t.Helper()
	var out []upgradeFakeRecord
	for _, ws := range workspaces {
		path := filepath.Join(ws, "playground", "fake-runtime-records.jsonl")
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read fake runtime record %s: %v", path, err)
		}
		scanner := bufio.NewScanner(bytes.NewReader(raw))
		for scanner.Scan() {
			line := bytes.TrimSpace(scanner.Bytes())
			if len(line) == 0 {
				continue
			}
			var rec upgradeFakeRecord
			if err := json.Unmarshal(line, &rec); err != nil {
				t.Fatalf("decode fake runtime record %q: %v", string(line), err)
			}
			out = append(out, rec)
		}
	}
	return out
}

func legacyContextWorkspacePath(viewsRoot, executionContextKey string) string {
	sum := sha256.Sum256([]byte(executionContextKey))
	return filepath.Join(viewsRoot, hex.EncodeToString(sum[:16]), "workspace")
}

type seededLegacyContext struct {
	TenantID            string
	RunnerID            string
	AgentID             string
	WorkspaceGrantID    string
	ExecutionContextKey string
	RuntimeInstanceID   string
	ViewDigest          string
	WorkspacePath       string
	MemoryBody          string
	LegacyFileBody      string
	InstanceID          string // only used when schema already has instance_id
}

// seedV0110ContextViewDB creates an authentic on-disk v0.11.0 SQLite database
// (without the instance_id column or assistant_visible_workspaces table) or an
// intermediate v0.12.0-migrated database (instance_id column added with empty
// string default on all legacy rows), along with real workspace files on disk.
func seedV0110ContextViewDB(
	t *testing.T,
	dbPath string,
	viewsRoot string,
	intermediateV0120Schema bool,
	rows []seededLegacyContext,
) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(dbPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(viewsRoot, 0o700); err != nil {
		t.Fatal(err)
	}
	db, err := sqlitedb.Open(dbPath)
	if err != nil {
		t.Fatalf("sqlitedb.Open(%s): %v", dbPath, err)
	}
	defer func() { _ = db.Close() }()

	if _, err := db.Exec(`CREATE TABLE context_views_v3 (
		execution_context_key TEXT PRIMARY KEY,
		view_json TEXT NOT NULL,
		workspace_path TEXT NOT NULL,
		ready INTEGER NOT NULL CHECK (ready IN (0,1)),
		pending_projection_json TEXT
	) STRICT`); err != nil {
		t.Fatalf("create v0.11.0 context_views_v3: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE shared_task_scopes (
		execution_context_key TEXT PRIMARY KEY,
		scope_json TEXT NOT NULL
	) STRICT`); err != nil {
		t.Fatalf("create shared_task_scopes: %v", err)
	}
	if _, err := db.Exec(`CREATE TABLE shared_task_links (
		execution_context_key TEXT NOT NULL,
		task_id TEXT NOT NULL,
		link_path TEXT NOT NULL,
		target_path TEXT NOT NULL,
		PRIMARY KEY (execution_context_key, task_id)
	) STRICT`); err != nil {
		t.Fatalf("create shared_task_links: %v", err)
	}
	if intermediateV0120Schema {
		if _, err := db.Exec(`ALTER TABLE context_views_v3 ADD COLUMN instance_id TEXT NOT NULL DEFAULT ''`); err != nil {
			t.Fatalf("alter context_views_v3 for v0.12.0 schema: %v", err)
		}
		if _, err := db.Exec(`CREATE TABLE assistant_visible_workspaces (
			execution_context_key TEXT PRIMARY KEY,
			agent_id TEXT NOT NULL,
			visible_workspace_path TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'bound' CHECK (status IN ('pending', 'bound')),
			created_at_ms INTEGER NOT NULL
		) STRICT`); err != nil {
			t.Fatalf("create assistant_visible_workspaces: %v", err)
		}
	}

	for _, row := range rows {
		wsPath := row.WorkspacePath
		if wsPath == "" {
			wsPath = legacyContextWorkspacePath(viewsRoot, row.ExecutionContextKey)
		}
		if err := os.MkdirAll(filepath.Join(wsPath, "memory"), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(wsPath, "playground"), 0o700); err != nil {
			t.Fatal(err)
		}
		memSum := sha256.Sum256([]byte(row.MemoryBody))
		memDigest := hex.EncodeToString(memSum[:])
		memPath := filepath.Join(wsPath, "memory", "MEMORY.md")
		if err := os.WriteFile(memPath, []byte(row.MemoryBody), 0o400); err != nil {
			t.Fatal(err)
		}
		if row.LegacyFileBody != "" {
			if err := os.WriteFile(filepath.Join(wsPath, "playground", "legacy-note.txt"), []byte(row.LegacyFileBody), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		view := lingercontext.View{
			TenantID:            row.TenantID,
			RunnerID:            row.RunnerID,
			AgentID:             row.AgentID,
			WorkspaceGrantID:    row.WorkspaceGrantID,
			ExecutionContextKey: row.ExecutionContextKey,
			RuntimeInstanceID:   row.RuntimeInstanceID,
			ViewDigest:          row.ViewDigest,
			Mappings: []lingercontext.Mapping{
				{
					Kind:       "memory",
					TargetPath: "memory",
					Access:     "read_only",
					Files: []lingercontext.FileInput{
						{
							RelativePath: "MEMORY.md",
							MediaType:    "text/markdown",
							SizeBytes:    int64(len(row.MemoryBody)),
							SHA256:       memDigest,
						},
					},
				},
			},
		}
		encodedView, err := json.Marshal(view)
		if err != nil {
			t.Fatal(err)
		}
		if intermediateV0120Schema {
			if _, err := db.Exec(
				`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json, instance_id)
				 VALUES(?, ?, ?, 1, NULL, ?)`,
				row.ExecutionContextKey, string(encodedView), wsPath, row.InstanceID,
			); err != nil {
				t.Fatalf("insert v0.12.0 row %s: %v", row.ExecutionContextKey, err)
			}
		} else {
			if _, err := db.Exec(
				`INSERT INTO context_views_v3(execution_context_key, view_json, workspace_path, ready, pending_projection_json)
				 VALUES(?, ?, ?, 1, NULL)`,
				row.ExecutionContextKey, string(encodedView), wsPath,
			); err != nil {
				t.Fatalf("insert v0.11.0 row %s: %v", row.ExecutionContextKey, err)
			}
		}
	}
}

func makeCleanupWritable(t *testing.T, root string) {
	t.Helper()
	t.Cleanup(func() {
		_ = filepath.Walk(root, func(path string, _ os.FileInfo, err error) error {
			if err == nil {
				_ = os.Chmod(path, 0o700)
			}
			return nil
		})
	})
}

type upgradeDaemonHarness struct {
	daemon         *Daemon
	stream         *fakeStream
	views          *lingercontext.ViewStore
	storageManager *storagemanager.Service
	content        *testViewContent
	contextKeys    []string
}

func bootUpgradedDaemon(
	t *testing.T,
	stateDir string,
	homeDir string,
	grantDir string,
	instanceID string,
	runnerID string,
	tenantID string,
	content *testViewContent,
	enableVisibleWorkspaces bool,
	defaultVisibleRoot string,
	customOverrides map[string]string,
) *upgradeDaemonHarness {
	t.Helper()
	views, err := lingercontext.OpenViewStore(
		filepath.Join(stateDir, "context-views.sqlite"),
		filepath.Join(stateDir, "context-views"),
		nil,
	)
	if err != nil {
		t.Fatalf("OpenViewStore: %v", err)
	}
	views.SetInstanceID(instanceID)
	if err := views.UseSharedTaskStorage(lingercontext.LocalSharedTaskStorage(filepath.Join(stateDir, "task-workspaces"))); err != nil {
		_ = views.Close()
		t.Fatalf("UseSharedTaskStorage: %v", err)
	}

	var storageSvc *storagemanager.Service
	var validateVisible func(string) error
	if enableVisibleWorkspaces {
		storageSvc = storagemanager.NewService(storagemanager.Dependencies{
			StateDirectory:                       stateDir,
			HomeDirectory:                        homeDir,
			ProtectedPaths:                       []string{stateDir},
			InitialDefaultAssistantWorkspaceRoot: defaultVisibleRoot,
			AssistantWorkspacesInstanceID:        instanceID,
			AgentContexts: func(ctx context.Context) ([]storagemanager.AgentContextSnapshot, error) {
				raw, snapErr := views.AgentContextSnapshots(ctx)
				if snapErr != nil {
					return nil, snapErr
				}
				out := make([]storagemanager.AgentContextSnapshot, 0, len(raw))
				for _, item := range raw {
					out = append(out, storagemanager.AgentContextSnapshot{
						ExecutionContextKey:  item.ExecutionContextKey,
						AgentID:              item.AgentID,
						WorkspacePath:        item.WorkspacePath,
						VisibleWorkspacePath: item.VisibleWorkspacePath,
					})
				}
				return out, nil
			},
		})
		for agentID, customPath := range customOverrides {
			cp := customPath
			if _, cfgErr := storageSvc.UpdateAssistantWorkspaceConfig(context.Background(), storagemanager.AssistantWorkspaceConfigUpdateRequest{
				AgentID:       agentID,
				SetCustomPath: &cp,
			}); cfgErr != nil {
				_ = views.Close()
				t.Fatalf("UpdateAssistantWorkspaceConfig(%s): %v", agentID, cfgErr)
			}
		}
		views.SetAssistantWorkspaceResolver(storageSvc.ResolveOrCreateAssistantWorkspaceForNewContext)
		views.SetAssistantWorkspaceValidator(storageSvc.EnsureSafeExistingVisibleWorkspace)
		validateVisible = storageSvc.EnsureSafeExistingVisibleWorkspace
	}

	exePath, err := os.Executable()
	if err != nil {
		_ = views.Close()
		t.Fatalf("os.Executable: %v", err)
	}
	agyHome := filepath.Join(stateDir, "e2e-agy-home")
	codexHome := filepath.Join(stateDir, "e2e-codex-home")
	if err := os.MkdirAll(agyHome, 0o700); err != nil {
		_ = views.Close()
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(codexHome, "sessions"), 0o700); err != nil {
		_ = views.Close()
		t.Fatal(err)
	}
	baseEnv := func(kind string, extra map[string]string) map[string]string {
		env := map[string]string{
			"PATH":                os.Getenv("PATH"),
			"GORACE":              "atexit_sleep_ms=0",
			upgradeFakeRuntimeEnv: kind,
		}
		if runtime.GOOS == "windows" {
			env["SYSTEMROOT"] = os.Getenv("SYSTEMROOT")
			env["USERPROFILE"] = homeDir
		}
		for k, v := range extra {
			env[k] = v
		}
		return env
	}

	resolver := lingercontext.ExecutionResolver{
		Providers: map[string]lingercontext.ProviderInstallation{
			"antigravity": {
				Type:           "antigravity",
				ExecutablePath: exePath,
				Version:        "1.6.2",
				Environment:    baseEnv("antigravity", map[string]string{"HOME": agyHome}),
			},
			"codex": {
				Type:           "codex",
				ExecutablePath: exePath,
				Version:        "0.171.0",
				Environment:    baseEnv("codex", map[string]string{"HOME": homeDir, "CODEX_HOME": codexHome}),
			},
		},
		WorkspaceGrants: map[string]lingercontext.WorkspaceGrant{
			"grant-1": {GrantID: "grant-1", TenantID: tenantID, Path: grantDir},
		},
		Registrations: map[string]lingercontext.RegistrationBinding{
			"reg-agy": {
				RegistrationID: "reg-agy",
				TenantID:       tenantID,
				OwnerActorID:   "owner-1",
				ProviderType:   "antigravity",
				Status:         registration.StatusOnline,
			},
			"reg-codex": {
				RegistrationID: "reg-codex",
				TenantID:       tenantID,
				OwnerActorID:   "owner-1",
				ProviderType:   "codex",
				Status:         registration.StatusOnline,
			},
		},
		Views:                    views,
		ValidateVisibleWorkspace: validateVisible,
	}

	device, err := transport.GenerateIdentity()
	if err != nil {
		_ = views.Close()
		t.Fatal(err)
	}
	stream := &fakeStream{}
	d, err := newTestDaemon(t, Options{
		ComputerID:        runnerID,
		ControlPlane:      fakeControlPlane{stream: stream},
		IdentityStore:     fakeStore{value: device},
		OperationResolver: resolver,
		ContextViews:      views,
		StateDirectory:    stateDir,
		RuntimeHomeRoot:   filepath.Join(stateDir, "runtime-homes"),
		Owners:            []ComputerOwner{{TenantID: tenantID, OwnerActorID: "owner-1"}},
		EnabledRuntimes:   []string{"antigravity", "codex"},
		RuntimeDiagnostics: json.RawMessage(`[
			{"type":"antigravity","status":"ready","protocol":"acp","version":"1.6.2","checked_at":"2026-12-22T00:00:00Z","models":[]},
			{"type":"codex","status":"ready","protocol":"app-server","version":"0.171.0","checked_at":"2026-12-22T00:00:00Z","models":[]}
		]`),
	})
	if err != nil {
		_ = views.Close()
		t.Fatalf("newTestDaemon: %v", err)
	}
	d.daemonID = device.DaemonID
	d.operationStream = stream
	d.runtimeFailureDetail.Store(true)
	contentURL := content.url()
	d.contentURL.Store(&contentURL)

	return &upgradeDaemonHarness{
		daemon:         d,
		stream:         stream,
		views:          views,
		storageManager: storageSvc,
		content:        content,
	}
}

func (h *upgradeDaemonHarness) shutdown() {
	h.daemon.WaitForOperations()
	if len(h.contextKeys) > 0 {
		for _, k := range h.contextKeys {
			_, _ = native.StopParkedResidentsForContext(k)
		}
	} else {
		_, _ = native.StopAllParkedResidents()
	}
	_ = h.views.Close()
}

func buildRealOperationStartCommand(
	opID string,
	tenantID string,
	runnerID string,
	agentID string,
	regID string,
	runtimeType string,
	ctxKey string,
	runtimeInstanceID string,
	viewRef json.RawMessage,
	semanticPayload map[string]any,
) protocol.Command {
	return protocol.Command{
		Type:                protocol.CommandOperationStart,
		CommandID:           "cmd-" + opID,
		OperationID:         opID,
		OperationKind:       "run.start",
		ProtocolVersion:     protocol.Version,
		TenantID:            tenantID,
		RunnerID:            runnerID,
		AgentID:             agentID,
		ExecutionLeaseID:    "lease-" + opID,
		RegistrationID:      regID,
		AssignmentRevision:  1,
		RuntimeType:         runtimeType,
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: ctxKey,
		RuntimeInstanceID:   runtimeInstanceID,
		ContextViewRef:      viewRef,
		Payload:             mustJSON(semanticPayload),
	}
}

func waitTerminalOperationEvent(t *testing.T, stream *fakeStream, operationID string) protocol.Event {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		for _, event := range stream.snapshotEvents() {
			if event.OperationID == operationID &&
				(event.Type == protocol.EventOperationCompleted || event.Type == protocol.EventOperationFailed || event.Type == protocol.EventOperationCancelled) {
				return event
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for terminal event of %s; events=%s", operationID, describeEvents(stream.snapshotEvents()))
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestV0110ToV0120UpgradeResumeAntigravityAndCodexE2E(t *testing.T) {
	t.Cleanup(func() { _, _ = native.StopAllParkedResidents() })

	const (
		runnerID       = "runner-upgrade-e2e"
		tenantID       = "tenant-upgrade-e2e"
		instanceID     = "default-a1b2c3d4e5f6"
		agyAgentID     = "agent-agy-existing"
		codexAgentID   = "agent-codex-existing"
		agySessionID   = "agy-sess-v0110-retained"
		codexThreadID  = "codex-thr-v0110-retained"
		agyLegacyNote  = "antigravity-v0110-deliverable"
		codexLegacyMsg = "codex-v0110-deliverable"
		memV1          = "memory from v0.11.0\n"
		memV2          = "memory refreshed after v0.12.x upgrade\n"
	)

	for _, scenario := range []struct {
		name                    string
		intermediateV0120Schema bool
	}{
		{name: "direct_v0110_schema_without_instance_id_column", intermediateV0120Schema: false},
		{name: "intermediate_v0120_schema_with_empty_instance_id_rows", intermediateV0120Schema: true},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			t.Parallel()
			agyCtxKeyBytes, _ := json.Marshal([]string{"meta", agyAgentID, "room", "room-central-" + scenario.name})
			agyCtxKey := string(agyCtxKeyBytes)
			codexCtxKeyBytes, _ := json.Marshal([]string{"meta", codexAgentID, "room", "room-central-" + scenario.name})
			codexCtxKey := string(codexCtxKeyBytes)
			root := t.TempDir()
			makeCleanupWritable(t, root)
			stateDir := filepath.Join(root, "state")
			homeDir := filepath.Join(root, "home")
			grantDir := filepath.Join(root, "grant")
			if err := os.MkdirAll(homeDir, 0o750); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(grantDir, 0o750); err != nil {
				t.Fatal(err)
			}
			viewsRoot := filepath.Join(stateDir, "context-views")
			dbPath := filepath.Join(stateDir, "context-views.sqlite")

			content := newTestViewContent(t)
			agySeedCmd := protocol.Command{
				ExecutionContextKey: agyCtxKey,
				RuntimeInstanceID:   "rt-agy-1",
			}
			codexSeedCmd := protocol.Command{
				ExecutionContextKey: codexCtxKey,
				RuntimeInstanceID:   "rt-codex-1",
			}
			agyRefV1 := content.publish(t, agySeedCmd, content.mapping("MEMORY.md", memV1))
			codexRefV1 := content.publish(t, codexSeedCmd, content.mapping("MEMORY.md", memV1))
			agyRefV2 := content.publish(t, agySeedCmd, content.mapping("MEMORY.md", memV2))
			codexRefV2 := content.publish(t, codexSeedCmd, content.mapping("MEMORY.md", memV2))

			var agyDigestV1, codexDigestV1 lingercontext.ViewRef
			_ = json.Unmarshal(agyRefV1, &agyDigestV1)
			_ = json.Unmarshal(codexRefV1, &codexDigestV1)

			agyWS := legacyContextWorkspacePath(viewsRoot, agyCtxKey)
			codexWS := legacyContextWorkspacePath(viewsRoot, codexCtxKey)

			rows := []seededLegacyContext{
				{
					TenantID:            tenantID,
					RunnerID:            runnerID,
					AgentID:             agyAgentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: agyCtxKey,
					RuntimeInstanceID:   "rt-agy-1",
					ViewDigest:          agyDigestV1.ViewDigest,
					WorkspacePath:       agyWS,
					MemoryBody:          memV1,
					LegacyFileBody:      agyLegacyNote,
					InstanceID:          "",
				},
				{
					TenantID:            tenantID,
					RunnerID:            runnerID,
					AgentID:             codexAgentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: codexCtxKey,
					RuntimeInstanceID:   "rt-codex-1",
					ViewDigest:          codexDigestV1.ViewDigest,
					WorkspacePath:       codexWS,
					MemoryBody:          memV1,
					LegacyFileBody:      codexLegacyMsg,
					InstanceID:          "",
				},
			}
			if scenario.intermediateV0120Schema {
				// Simulate a user who already booted broken v0.12.0 and created one
				// brand-new room context tagged with the new instance_id alongside
				// their legacy empty-instance_id rows.
				newV0120KeyBytes, _ := json.Marshal([]string{"meta", agyAgentID, "room", "room-created-in-v0120"})
				newV0120Key := string(newV0120KeyBytes)
				newV0120Ref := content.publish(t, protocol.Command{
					ExecutionContextKey: newV0120Key,
					RuntimeInstanceID:   "rt-agy-v0120",
				}, content.mapping("MEMORY.md", memV1))
				var newV0120Digest lingercontext.ViewRef
				_ = json.Unmarshal(newV0120Ref, &newV0120Digest)
				rows = append(rows, seededLegacyContext{
					TenantID:            tenantID,
					RunnerID:            runnerID,
					AgentID:             agyAgentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: newV0120Key,
					RuntimeInstanceID:   "rt-agy-v0120",
					ViewDigest:          newV0120Digest.ViewDigest,
					MemoryBody:          memV1,
					LegacyFileBody:      "created-in-v0120",
					InstanceID:          instanceID,
				})
			}
			seedV0110ContextViewDB(t, dbPath, viewsRoot, scenario.intermediateV0120Schema, rows)

			// Boot upgraded daemon #1 (simulates v0.12.x rotation after v0.11.0).
			h1 := bootUpgradedDaemon(t, stateDir, homeDir, grantDir, instanceID, runnerID, tenantID, content, true, "", nil)
			h1.contextKeys = []string{agyCtxKey, codexCtxKey}

			// Turn 1 (Antigravity): same digest, resume existing v0.11.0 session.
			agyTurn1 := buildRealOperationStartCommand(
				"op-agy-turn1", tenantID, runnerID, agyAgentID, "reg-agy", "antigravity",
				agyCtxKey, "rt-agy-1", agyRefV1,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"sessionId": agySessionID, "lingerMaterialized": true},
					"input":   map[string]any{"text": "continue antigravity turn 1"},
				},
			)
			if err := h1.daemon.handleOperationStart(t.Context(), h1.stream, agyTurn1); err != nil {
				h1.shutdown()
				t.Fatalf("Antigravity turn 1 handleOperationStart: %v", err)
			}
			ev := waitTerminalOperationEvent(t, h1.stream, agyTurn1.OperationID)
			if ev.Type != protocol.EventOperationCompleted {
				h1.shutdown()
				t.Fatalf("Antigravity turn 1 terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			// Turn 1 (Codex): same digest, resume existing v0.11.0 thread.
			codexTurn1 := buildRealOperationStartCommand(
				"op-codex-turn1", tenantID, runnerID, codexAgentID, "reg-codex", "codex",
				codexCtxKey, "rt-codex-1", codexRefV1,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "codex", "model": "gpt-5.4"},
					"session": map[string]any{"threadId": codexThreadID, "lingerMaterialized": true},
					"input":   map[string]any{"text": "continue codex turn 1"},
				},
			)
			if err := h1.daemon.handleOperationStart(t.Context(), h1.stream, codexTurn1); err != nil {
				h1.shutdown()
				t.Fatalf("Codex turn 1 handleOperationStart: %v", err)
			}
			ev = waitTerminalOperationEvent(t, h1.stream, codexTurn1.OperationID)
			if ev.Type != protocol.EventOperationCompleted {
				h1.shutdown()
				t.Fatalf("Codex turn 1 terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			// Turn 2 (Antigravity & Codex): UPDATED view_digest (triggers ViewStore.apply)
			// while preserving existing v0.11.0 workspace path and files.
			agyTurn2 := buildRealOperationStartCommand(
				"op-agy-turn2", tenantID, runnerID, agyAgentID, "reg-agy", "antigravity",
				agyCtxKey, "rt-agy-1", agyRefV2,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"sessionId": agySessionID, "lingerMaterialized": true},
					"input":   map[string]any{"text": "continue antigravity turn 2"},
				},
			)
			if err := h1.daemon.handleOperationStart(t.Context(), h1.stream, agyTurn2); err != nil {
				h1.shutdown()
				t.Fatalf("Antigravity turn 2 handleOperationStart: %v", err)
			}
			ev = waitTerminalOperationEvent(t, h1.stream, agyTurn2.OperationID)
			if ev.Type != protocol.EventOperationCompleted {
				h1.shutdown()
				t.Fatalf("Antigravity turn 2 terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			codexTurn2 := buildRealOperationStartCommand(
				"op-codex-turn2", tenantID, runnerID, codexAgentID, "reg-codex", "codex",
				codexCtxKey, "rt-codex-1", codexRefV2,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "codex", "model": "gpt-5.4"},
					"session": map[string]any{"threadId": codexThreadID, "lingerMaterialized": true},
					"input":   map[string]any{"text": "continue codex turn 2"},
				},
			)
			if err := h1.daemon.handleOperationStart(t.Context(), h1.stream, codexTurn2); err != nil {
				h1.shutdown()
				t.Fatalf("Codex turn 2 handleOperationStart: %v", err)
			}
			ev = waitTerminalOperationEvent(t, h1.stream, codexTurn2.OperationID)
			if ev.Type != protocol.EventOperationCompleted {
				h1.shutdown()
				t.Fatalf("Codex turn 2 terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			// Verify Phase 1 (pre-restart) records strictly before restarting the daemon.
			h1.shutdown()

			preAgyRecords := readWorkspaceFakeRecords(t, agyWS)
			preCodexRecords := readWorkspaceFakeRecords(t, codexWS)
			assertRuntimePhaseRecords(t, "pre-restart antigravity", preAgyRecords, runtimePhaseExpectation{
				runtimeName:       "antigravity",
				forbiddenMethod:   "session/new",
				resumeMethod:      "session/resume",
				promptMethod:      "session/prompt",
				wantSessionID:     agySessionID,
				wantCwd:           agyWS,
				wantLegacyContent: agyLegacyNote,
				minResumeCount:    1,
				wantPrompts: []promptExpectation{
					{substring: "continue antigravity turn 1", memoryContent: strings.TrimSpace(memV1)},
					{substring: "continue antigravity turn 2", memoryContent: strings.TrimSpace(memV2)},
				},
			})
			assertRuntimePhaseRecords(t, "pre-restart codex", preCodexRecords, runtimePhaseExpectation{
				runtimeName:       "codex",
				forbiddenMethod:   "thread/start",
				resumeMethod:      "thread/resume",
				promptMethod:      "turn/start",
				wantSessionID:     codexThreadID,
				wantCwd:           codexWS,
				wantLegacyContent: codexLegacyMsg,
				minResumeCount:    1,
				wantPrompts: []promptExpectation{
					{substring: "continue codex turn 1", memoryContent: strings.TrimSpace(memV1)},
					{substring: "continue codex turn 2", memoryContent: strings.TrimSpace(memV2)},
				},
			})
			preAgyCount := len(preAgyRecords)
			preCodexCount := len(preCodexRecords)

			// Simulate daemon restart / binary rotation and verify Turn 3 works seamlessly.
			h2 := bootUpgradedDaemon(t, stateDir, homeDir, grantDir, instanceID, runnerID, tenantID, content, true, "", nil)
			h2.contextKeys = []string{agyCtxKey, codexCtxKey}
			defer h2.shutdown()

			agyTurn3 := buildRealOperationStartCommand(
				"op-agy-turn3-after-restart", tenantID, runnerID, agyAgentID, "reg-agy", "antigravity",
				agyCtxKey, "rt-agy-1", agyRefV2,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"sessionId": agySessionID, "lingerMaterialized": true},
					"input":   map[string]any{"text": "continue antigravity turn 3 after restart"},
				},
			)
			if err := h2.daemon.handleOperationStart(t.Context(), h2.stream, agyTurn3); err != nil {
				t.Fatalf("Antigravity turn 3 handleOperationStart: %v", err)
			}
			if ev := waitTerminalOperationEvent(t, h2.stream, agyTurn3.OperationID); ev.Type != protocol.EventOperationCompleted {
				t.Fatalf("Antigravity turn 3 terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			codexTurn3 := buildRealOperationStartCommand(
				"op-codex-turn3-after-restart", tenantID, runnerID, codexAgentID, "reg-codex", "codex",
				codexCtxKey, "rt-codex-1", codexRefV2,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "codex", "model": "gpt-5.4"},
					"session": map[string]any{"threadId": codexThreadID, "lingerMaterialized": true},
					"input":   map[string]any{"text": "continue codex turn 3 after restart"},
				},
			)
			if err := h2.daemon.handleOperationStart(t.Context(), h2.stream, codexTurn3); err != nil {
				t.Fatalf("Codex turn 3 handleOperationStart: %v", err)
			}
			if ev := waitTerminalOperationEvent(t, h2.stream, codexTurn3.OperationID); ev.Type != protocol.EventOperationCompleted {
				t.Fatalf("Codex turn 3 terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			// Verify original v0.11.0 files AND newly written files survive in the original workspaces.
			if got := readFileTrimmed(filepath.Join(agyWS, "playground", "legacy-note.txt")); got != agyLegacyNote {
				t.Fatalf("Antigravity legacy file = %q, want %q", got, agyLegacyNote)
			}
			if got := readFileTrimmed(filepath.Join(codexWS, "playground", "legacy-note.txt")); got != codexLegacyMsg {
				t.Fatalf("Codex legacy file = %q, want %q", got, codexLegacyMsg)
			}
			if got := readFileTrimmed(filepath.Join(agyWS, "memory", "MEMORY.md")); got != strings.TrimSpace(memV2) {
				t.Fatalf("Antigravity updated MEMORY.md = %q, want %q", got, strings.TrimSpace(memV2))
			}
			if got := readFileTrimmed(filepath.Join(codexWS, "memory", "MEMORY.md")); got != strings.TrimSpace(memV2) {
				t.Fatalf("Codex updated MEMORY.md = %q, want %q", got, strings.TrimSpace(memV2))
			}
			if _, err := os.Stat(filepath.Join(agyWS, "playground", "agy-turn-1.txt")); err != nil {
				t.Fatalf("missing Antigravity turn marker in original workspace: %v", err)
			}
			if _, err := os.Stat(filepath.Join(codexWS, "playground", "codex-turn-1.txt")); err != nil {
				t.Fatalf("missing Codex turn marker in original workspace: %v", err)
			}

			// Verify Phase 2 (post-restart) records independently so a wrong session ID
			// or silent new-session fallback after restart can never be masked by Phase 1.
			allAgyRecords := readWorkspaceFakeRecords(t, agyWS)
			allCodexRecords := readWorkspaceFakeRecords(t, codexWS)
			postAgyRecords := allAgyRecords[preAgyCount:]
			postCodexRecords := allCodexRecords[preCodexCount:]
			assertRuntimePhaseRecords(t, "post-restart antigravity", postAgyRecords, runtimePhaseExpectation{
				runtimeName:       "antigravity",
				forbiddenMethod:   "session/new",
				resumeMethod:      "session/resume",
				promptMethod:      "session/prompt",
				wantSessionID:     agySessionID,
				wantCwd:           agyWS,
				wantLegacyContent: agyLegacyNote,
				minResumeCount:    1,
				wantPrompts: []promptExpectation{
					{substring: "continue antigravity turn 3 after restart", memoryContent: strings.TrimSpace(memV2)},
				},
			})
			assertRuntimePhaseRecords(t, "post-restart codex", postCodexRecords, runtimePhaseExpectation{
				runtimeName:       "codex",
				forbiddenMethod:   "thread/start",
				resumeMethod:      "thread/resume",
				promptMethod:      "turn/start",
				wantSessionID:     codexThreadID,
				wantCwd:           codexWS,
				wantLegacyContent: codexLegacyMsg,
				minResumeCount:    1,
				wantPrompts: []promptExpectation{
					{substring: "continue codex turn 3 after restart", memoryContent: strings.TrimSpace(memV2)},
				},
			})
		})
	}
}

type promptExpectation struct {
	substring     string
	memoryContent string
}

type runtimePhaseExpectation struct {
	runtimeName       string
	forbiddenMethod   string
	resumeMethod      string
	promptMethod      string
	wantSessionID     string
	wantCwd           string
	wantLegacyContent string
	minResumeCount    int
	wantPrompts       []promptExpectation
}

func assertRuntimePhaseRecords(t *testing.T, phase string, records []upgradeFakeRecord, want runtimePhaseExpectation) {
	t.Helper()
	if len(records) == 0 {
		t.Fatalf("%s: expected non-empty runtime records", phase)
	}
	wantCanonicalCwd := canonicalTestPath(want.wantCwd)
	resumeCount := 0
	var prompts []upgradeFakeRecord
	for idx, rec := range records {
		if rec.Runtime != want.runtimeName {
			t.Fatalf("%s[%d]: runtime=%q, want %q (rec=%+v)", phase, idx, rec.Runtime, want.runtimeName, rec)
		}
		if rec.Method == want.forbiddenMethod {
			t.Fatalf("%s[%d]: unexpectedly created new session via %q instead of resuming %q (rec=%+v)",
				phase, idx, rec.Method, want.wantSessionID, rec)
		}
		if rec.SessionID != want.wantSessionID {
			t.Fatalf("%s[%d]: session_id=%q, want %q (method=%q rec=%+v)",
				phase, idx, rec.SessionID, want.wantSessionID, rec.Method, rec)
		}
		if canonicalTestPath(rec.Cwd) != wantCanonicalCwd {
			t.Fatalf("%s[%d]: cwd=%q, want %q (rec=%+v)", phase, idx, rec.Cwd, want.wantCwd, rec)
		}
		if rec.LegacyContent != want.wantLegacyContent {
			t.Fatalf("%s[%d]: legacy_content=%q, want %q (rec=%+v)", phase, idx, rec.LegacyContent, want.wantLegacyContent, rec)
		}
		switch rec.Method {
		case want.resumeMethod:
			resumeCount++
		case want.promptMethod:
			prompts = append(prompts, rec)
		}
	}
	if resumeCount < want.minResumeCount {
		t.Fatalf("%s: %s count = %d, want >= %d (records=%+v)", phase, want.resumeMethod, resumeCount, want.minResumeCount, records)
	}
	if len(prompts) != len(want.wantPrompts) {
		t.Fatalf("%s: %s count = %d, want %d (records=%+v)", phase, want.promptMethod, len(prompts), len(want.wantPrompts), records)
	}
	for i, exp := range want.wantPrompts {
		got := prompts[i]
		if !strings.Contains(got.PromptText, exp.substring) {
			t.Fatalf("%s: prompt[%d]=%q does not contain %q", phase, i, got.PromptText, exp.substring)
		}
		if got.MemoryContent != exp.memoryContent {
			t.Fatalf("%s: prompt[%d] memory=%q, want %q", phase, i, got.MemoryContent, exp.memoryContent)
		}
	}
}

func TestV0110UpgradeVisibleWorkspaceConfigurationsE2E(t *testing.T) {
	t.Cleanup(func() { _, _ = native.StopAllParkedResidents() })

	const (
		runnerID   = "runner-visible-matrix"
		tenantID   = "tenant-visible-matrix"
		instanceID = "default-vis123456789"
		agentID    = "agent-visible-e2e"
		memV1      = "memory v1\n"
	)

	cases := []struct {
		name                 string
		enableVisible        bool
		useCustomDefaultRoot bool
		useAgentOverride     bool
	}{
		{name: "visible_binding_disabled", enableVisible: false},
		{name: "default_visible_assistants_root", enableVisible: true},
		{name: "custom_default_root_and_per_assistant_override", enableVisible: true, useCustomDefaultRoot: true, useAgentOverride: true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			root := t.TempDir()
			makeCleanupWritable(t, root)
			stateDir := filepath.Join(root, "state")
			homeDir := filepath.Join(root, "home")
			grantDir := filepath.Join(root, "grant")
			if err := os.MkdirAll(homeDir, 0o750); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(grantDir, 0o750); err != nil {
				t.Fatal(err)
			}
			viewsRoot := filepath.Join(stateDir, "context-views")
			dbPath := filepath.Join(stateDir, "context-views.sqlite")

			legacyCtxKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-legacy-" + tc.name})
			legacyCtxKey := string(legacyCtxKeyBytes)
			newCtxKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-new-post-upgrade-" + tc.name})
			newCtxKey := string(newCtxKeyBytes)

			content := newTestViewContent(t)
			legacyRef := content.publish(t, protocol.Command{
				ExecutionContextKey: legacyCtxKey,
				RuntimeInstanceID:   "rt-legacy",
			}, content.mapping("MEMORY.md", memV1))
			newRef := content.publish(t, protocol.Command{
				ExecutionContextKey: newCtxKey,
				RuntimeInstanceID:   "rt-new",
			}, content.mapping("MEMORY.md", memV1))

			var legacyDigest lingercontext.ViewRef
			_ = json.Unmarshal(legacyRef, &legacyDigest)
			legacyWS := legacyContextWorkspacePath(viewsRoot, legacyCtxKey)

			seedV0110ContextViewDB(t, dbPath, viewsRoot, false, []seededLegacyContext{
				{
					TenantID:            tenantID,
					RunnerID:            runnerID,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: legacyCtxKey,
					RuntimeInstanceID:   "rt-legacy",
					ViewDigest:          legacyDigest.ViewDigest,
					WorkspacePath:       legacyWS,
					MemoryBody:          memV1,
					LegacyFileBody:      "pre-upgrade-artifact",
				},
			})

			defaultVisibleRoot := ""
			var overrides map[string]string
			expectedOverrideDir := ""
			if tc.useCustomDefaultRoot {
				defaultVisibleRoot = filepath.Join(homeDir, "CustomAssistantsRoot")
				if err := os.MkdirAll(defaultVisibleRoot, 0o750); err != nil {
					t.Fatal(err)
				}
			}
			if tc.useAgentOverride {
				expectedOverrideDir = filepath.Join(homeDir, "SingleAssistantOverride")
				if err := os.MkdirAll(expectedOverrideDir, 0o750); err != nil {
					t.Fatal(err)
				}
				overrides = map[string]string{agentID: expectedOverrideDir}
			}

			h := bootUpgradedDaemon(
				t, stateDir, homeDir, grantDir, instanceID, runnerID, tenantID,
				content, tc.enableVisible, defaultVisibleRoot, overrides,
			)
			h.contextKeys = []string{legacyCtxKey, newCtxKey}
			defer h.shutdown()

			// 1. Existing v0.11.0 context MUST stay in original hidden workspace.
			legacyCmd := buildRealOperationStartCommand(
				"op-legacy", tenantID, runnerID, agentID, "reg-agy", "antigravity",
				legacyCtxKey, "rt-legacy", legacyRef,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"sessionId": "agy-legacy-sess", "lingerMaterialized": true},
					"input":   map[string]any{"text": "resume legacy room"},
				},
			)
			if err := h.daemon.handleOperationStart(t.Context(), h.stream, legacyCmd); err != nil {
				t.Fatalf("legacy handleOperationStart: %v", err)
			}
			if ev := waitTerminalOperationEvent(t, h.stream, legacyCmd.OperationID); ev.Type != protocol.EventOperationCompleted {
				t.Fatalf("legacy operation terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			// 2. Brand-new context created post-upgrade follows visible folder configuration.
			newCmd := buildRealOperationStartCommand(
				"op-new", tenantID, runnerID, agentID, "reg-agy", "antigravity",
				newCtxKey, "rt-new", newRef,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"lingerMaterialized": false},
					"input":   map[string]any{"text": "start new room"},
				},
			)
			if err := h.daemon.handleOperationStart(t.Context(), h.stream, newCmd); err != nil {
				t.Fatalf("new handleOperationStart: %v", err)
			}
			if ev := waitTerminalOperationEvent(t, h.stream, newCmd.OperationID); ev.Type != protocol.EventOperationCompleted {
				t.Fatalf("new operation terminal = %s payload=%s", ev.Type, string(ev.Payload))
			}

			var newDigest lingercontext.ViewRef
			_ = json.Unmarshal(newRef, &newDigest)
			legacyView, err := h.views.CurrentView(t.Context(), legacyCtxKey, legacyDigest.ViewDigest)
			if err != nil {
				t.Fatalf("CurrentView(legacy): %v", err)
			}
			if legacyView.VisibleWorkspacePath != "" {
				t.Fatalf("legacy v0.11.0 context must stay unbound to visible dir, got %q", legacyView.VisibleWorkspacePath)
			}
			newView, err := h.views.CurrentView(t.Context(), newCtxKey, newDigest.ViewDigest)
			if err != nil {
				t.Fatalf("CurrentView(new): %v", err)
			}
			switch {
			case !tc.enableVisible:
				if newView.VisibleWorkspacePath != "" {
					t.Fatalf("expected unbound visible path when disabled, got %q", newView.VisibleWorkspacePath)
				}
			case tc.useAgentOverride:
				if filepath.Clean(newView.VisibleWorkspacePath) != filepath.Clean(expectedOverrideDir) {
					t.Fatalf("new context visible path = %q, want override %q", newView.VisibleWorkspacePath, expectedOverrideDir)
				}
			default:
				expectedPrefix := filepath.Join(homeDir, "LingerX", "Assistants") + string(filepath.Separator)
				if !strings.HasPrefix(filepath.Clean(newView.VisibleWorkspacePath), expectedPrefix) {
					t.Fatalf("new context visible path = %q, want under %q", newView.VisibleWorkspacePath, expectedPrefix)
				}
			}

			// 3. When StorageManager is enabled, summary MUST see legacy outputs from the adopted v0.11.0 context.
			if h.storageManager != nil {
				sum, err := h.storageManager.AssistantWorkspacesSummary(t.Context())
				if err != nil {
					t.Fatalf("AssistantWorkspacesSummary: %v", err)
				}
				foundLegacy := false
				for _, item := range sum.Assistants {
					if item.AgentID == agentID && item.Legacy.HasLegacyOutputs {
						foundLegacy = true
					}
				}
				if !foundLegacy {
					t.Fatalf("expected AssistantWorkspacesSummary to report legacy outputs for %s, got %+v", agentID, sum.Assistants)
				}
			}
		})
	}
}

func TestForeignInstanceContextViewRemainsFailClosedE2E(t *testing.T) {
	t.Cleanup(func() { _, _ = native.StopAllParkedResidents() })

	const (
		localRunner = "runner-local-1"
		localTenant = "tenant-local-1"
		localInst   = "default-local1111111"
		foreignInst = "default-foreign99999"
		agentID     = "agent-conflict"
		memV1       = "secret foreign memory\n"
	)

	ctxKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-conflict"})
	ctxKey := string(ctxKeyBytes)

	cases := []struct {
		name             string
		daemonInstanceID string
		seedRows         func(viewsRoot, digest string) []seededLegacyContext
		commandTenantID  string
		commandRunnerID  string
	}{
		{
			name:             "explicit_foreign_instance_same_runner_and_tenant",
			daemonInstanceID: localInst,
			commandTenantID:  localTenant,
			commandRunnerID:  localRunner,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            localTenant,
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          foreignInst,
				}}
			},
		},
		{
			name:             "unowned_row_belonging_to_foreign_tenant",
			daemonInstanceID: localInst,
			commandTenantID:  localTenant,
			commandRunnerID:  localRunner,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            "tenant-other-home",
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          "",
				}}
			},
		},
		{
			name:             "unowned_row_belonging_to_foreign_runner",
			daemonInstanceID: localInst,
			commandTenantID:  localTenant,
			commandRunnerID:  localRunner,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            localTenant,
					RunnerID:            "runner-other-machine",
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          "",
				}}
			},
		},
		{
			name:             "unowned_row_blocked_when_other_instance_already_claims_runner_tenant",
			daemonInstanceID: localInst,
			commandTenantID:  localTenant,
			commandRunnerID:  localRunner,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				siblingKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-already-owned-by-foreign"})
				siblingKey := string(siblingKeyBytes)
				return []seededLegacyContext{
					{
						TenantID:            localTenant,
						RunnerID:            localRunner,
						AgentID:             agentID,
						WorkspaceGrantID:    "grant-1",
						ExecutionContextKey: ctxKey,
						RuntimeInstanceID:   "rt-1",
						ViewDigest:          digest,
						WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
						MemoryBody:          memV1,
						InstanceID:          "",
					},
					{
						TenantID:            localTenant,
						RunnerID:            localRunner,
						AgentID:             agentID,
						WorkspaceGrantID:    "grant-1",
						ExecutionContextKey: siblingKey,
						RuntimeInstanceID:   "rt-2",
						ViewDigest:          digest,
						WorkspacePath:       legacyContextWorkspacePath(viewsRoot, siblingKey),
						MemoryBody:          memV1,
						InstanceID:          foreignInst,
					},
				}
			},
		},
		{
			name:             "command_forging_unauthenticated_tenant_rejected_without_adoption",
			daemonInstanceID: localInst,
			commandTenantID:  "tenant-unauthenticated",
			commandRunnerID:  localRunner,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            "tenant-unauthenticated",
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          "",
				}}
			},
		},
		{
			name:             "uninstanced_daemon_cannot_access_instanced_row",
			daemonInstanceID: "",
			commandTenantID:  localTenant,
			commandRunnerID:  localRunner,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            localTenant,
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          foreignInst,
				}}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			makeCleanupWritable(t, root)
			stateDir := filepath.Join(root, "state")
			homeDir := filepath.Join(root, "home")
			grantDir := filepath.Join(root, "grant")
			if err := os.MkdirAll(homeDir, 0o750); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(grantDir, 0o750); err != nil {
				t.Fatal(err)
			}
			viewsRoot := filepath.Join(stateDir, "context-views")
			dbPath := filepath.Join(stateDir, "context-views.sqlite")

			content := newTestViewContent(t)
			ref := content.publish(t, protocol.Command{
				ExecutionContextKey: ctxKey,
				RuntimeInstanceID:   "rt-1",
			}, content.mapping("MEMORY.md", memV1))
			var viewRef lingercontext.ViewRef
			_ = json.Unmarshal(ref, &viewRef)

			seedV0110ContextViewDB(t, dbPath, viewsRoot, true, tc.seedRows(viewsRoot, viewRef.ViewDigest))

			h := bootUpgradedDaemon(
				t, stateDir, homeDir, grantDir, tc.daemonInstanceID, localRunner, localTenant,
				content, true, "", nil,
			)
			defer h.shutdown()

			cmd := buildRealOperationStartCommand(
				"op-foreign-conflict", tc.commandTenantID, tc.commandRunnerID, agentID, "reg-agy", "antigravity",
				ctxKey, "rt-1", ref,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"sessionId": "agy-foreign", "lingerMaterialized": true},
					"input":   map[string]any{"text": "must be refused"},
				},
			)
			if err := h.daemon.handleOperationStart(t.Context(), h.stream, cmd); err != nil {
				t.Fatalf("handleOperationStart returned connection error: %v", err)
			}
			ev := waitTerminalOperationEvent(t, h.stream, cmd.OperationID)
			if ev.Type != protocol.EventOperationFailed {
				t.Fatalf("expected operation.failed for foreign instance, got %s payload=%s", ev.Type, string(ev.Payload))
			}
			var payload struct {
				Code      string                            `json:"code"`
				Retryable bool                              `json:"retryable"`
				Failure   *provider.RuntimeExecutionFailure `json:"failure"`
			}
			if err := json.Unmarshal(ev.Payload, &payload); err != nil {
				t.Fatalf("unmarshal failure payload: %v", err)
			}
			if payload.Code != "CONTEXT_VIEW_FAILED" || payload.Retryable {
				t.Fatalf("unexpected failure payload: %+v", payload)
			}
			wantDetail := "stage=context_view; code=CONTEXT_VIEW_FAILED; reason=context_conflict"
			if payload.Failure == nil || payload.Failure.Detail != wantDetail {
				t.Fatalf("failure=%+v, want detail=%q", payload.Failure, wantDetail)
			}
		})
	}
}

func TestForeignInstanceConflictUnderSQLiteWriteLockFailsImmediatelyE2E(t *testing.T) {
	t.Cleanup(func() { _, _ = native.StopAllParkedResidents() })

	const (
		localRunner = "runner-lock-conflict"
		localTenant = "tenant-lock-conflict"
		localInst   = "default-local2222222"
		foreignInst = "default-foreign88888"
		agentID     = "agent-lock-conflict"
		memV1       = "foreign memory under sqlite write lock\n"
	)

	ctxKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-lock-conflict"})
	ctxKey := string(ctxKeyBytes)

	cases := []struct {
		name               string
		daemonInstanceID   string
		expectLegacyMarker bool
		seedRows           func(viewsRoot, digest string) []seededLegacyContext
	}{
		{
			name:               "explicit_foreign_instance_same_runner_and_tenant",
			daemonInstanceID:   localInst,
			expectLegacyMarker: false,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            localTenant,
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          foreignInst,
				}}
			},
		},
		{
			name:               "unowned_row_belonging_to_foreign_tenant",
			daemonInstanceID:   localInst,
			expectLegacyMarker: false,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            "tenant-other-home",
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          "",
				}}
			},
		},
		{
			name:               "unowned_row_blocked_when_other_instance_already_claims_runner_tenant",
			daemonInstanceID:   localInst,
			expectLegacyMarker: true,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				siblingKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-foreign-sibling"})
				siblingKey := string(siblingKeyBytes)
				return []seededLegacyContext{
					{
						TenantID:            localTenant,
						RunnerID:            localRunner,
						AgentID:             agentID,
						WorkspaceGrantID:    "grant-1",
						ExecutionContextKey: ctxKey,
						RuntimeInstanceID:   "rt-1",
						ViewDigest:          digest,
						WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
						MemoryBody:          memV1,
						InstanceID:          "",
					},
					{
						TenantID:            localTenant,
						RunnerID:            localRunner,
						AgentID:             agentID,
						WorkspaceGrantID:    "grant-1",
						ExecutionContextKey: siblingKey,
						RuntimeInstanceID:   "rt-2",
						ViewDigest:          digest,
						WorkspacePath:       legacyContextWorkspacePath(viewsRoot, siblingKey),
						MemoryBody:          memV1,
						InstanceID:          foreignInst,
					},
				}
			},
		},
		{
			name:               "uninstanced_daemon_cannot_access_instanced_row",
			daemonInstanceID:   "",
			expectLegacyMarker: false,
			seedRows: func(viewsRoot, digest string) []seededLegacyContext {
				return []seededLegacyContext{{
					TenantID:            localTenant,
					RunnerID:            localRunner,
					AgentID:             agentID,
					WorkspaceGrantID:    "grant-1",
					ExecutionContextKey: ctxKey,
					RuntimeInstanceID:   "rt-1",
					ViewDigest:          digest,
					WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
					MemoryBody:          memV1,
					InstanceID:          foreignInst,
				}}
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			makeCleanupWritable(t, root)
			stateDir := filepath.Join(root, "state")
			homeDir := filepath.Join(root, "home")
			grantDir := filepath.Join(root, "grant")
			if err := os.MkdirAll(homeDir, 0o750); err != nil {
				t.Fatal(err)
			}
			if err := os.MkdirAll(grantDir, 0o750); err != nil {
				t.Fatal(err)
			}
			viewsRoot := filepath.Join(stateDir, "context-views")
			dbPath := filepath.Join(stateDir, "context-views.sqlite")

			content := newTestViewContent(t)
			ref := content.publish(t, protocol.Command{
				ExecutionContextKey: ctxKey,
				RuntimeInstanceID:   "rt-1",
			}, content.mapping("MEMORY.md", memV1))
			var viewRef lingercontext.ViewRef
			_ = json.Unmarshal(ref, &viewRef)

			seedV0110ContextViewDB(t, dbPath, viewsRoot, true, tc.seedRows(viewsRoot, viewRef.ViewDigest))

			h := bootUpgradedDaemon(
				t, stateDir, homeDir, grantDir, tc.daemonInstanceID, localRunner, localTenant,
				content, true, "", nil,
			)
			defer h.shutdown()

			// Hold an active SQLite BEGIN IMMEDIATE write lock on context-views.sqlite.
			blockerDB, err := sqlitedb.Open(dbPath)
			if err != nil {
				t.Fatalf("open blocker db: %v", err)
			}
			defer func() { _ = blockerDB.Close() }()
			blockerTx, err := blockerDB.Begin()
			if err != nil {
				t.Fatalf("acquire blocker write lock: %v", err)
			}
			defer func() { _ = blockerTx.Rollback() }()

			cmd := buildRealOperationStartCommand(
				"op-foreign-locked", localTenant, localRunner, agentID, "reg-agy", "antigravity",
				ctxKey, "rt-1", ref,
				map[string]any{
					"kind":    "run.start",
					"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
					"session": map[string]any{"sessionId": "agy-foreign-locked", "lingerMaterialized": true},
					"input":   map[string]any{"text": "must immediately refuse as context_conflict"},
				},
			)

			// 1. Direct ensureContextView must fail immediately (< 500ms) with
			// ErrContextViewInstanceConflict and never stall on SQLITE_BUSY.
			ensureStart := time.Now()
			ensureErr := h.daemon.ensureContextView(t.Context(), cmd, cmd.ContextViewRef)
			ensureElapsed := time.Since(ensureStart)
			if ensureElapsed >= 500*time.Millisecond {
				t.Fatalf("ensureContextView under write lock took %v, want immediate < 500ms", ensureElapsed)
			}
			if !errors.Is(ensureErr, lingercontext.ErrContextViewInstanceConflict) {
				t.Fatalf("ensureContextView err = %v, want ErrContextViewInstanceConflict", ensureErr)
			}
			if errors.Is(ensureErr, lingercontext.ErrContextStorageBusy) {
				t.Fatalf("ensureContextView MUST NOT misclassify foreign conflict as ErrContextStorageBusy: %v", ensureErr)
			}
			if gotLegacy := lingercontext.IsLegacyUnownedInstanceConflict(ensureErr); gotLegacy != tc.expectLegacyMarker {
				t.Fatalf("IsLegacyUnownedInstanceConflict(err) = %v, want %v (err=%v)", gotLegacy, tc.expectLegacyMarker, ensureErr)
			}

			// 2. Real handleOperationStart must fail promptly (< 1s) with
			// non-retryable CONTEXT_VIEW_FAILED / reason=context_conflict.
			opStart := time.Now()
			if err := h.daemon.handleOperationStart(t.Context(), h.stream, cmd); err != nil {
				t.Fatalf("handleOperationStart returned connection error: %v", err)
			}
			ev := waitTerminalOperationEvent(t, h.stream, cmd.OperationID)
			opElapsed := time.Since(opStart)
			if opElapsed >= time.Second {
				t.Fatalf("handleOperationStart under write lock took %v, want < 1s", opElapsed)
			}
			if ev.Type != protocol.EventOperationFailed {
				t.Fatalf("expected operation.failed, got %s payload=%s", ev.Type, string(ev.Payload))
			}
			var payload struct {
				Code      string                            `json:"code"`
				Retryable bool                              `json:"retryable"`
				Failure   *provider.RuntimeExecutionFailure `json:"failure"`
			}
			if err := json.Unmarshal(ev.Payload, &payload); err != nil {
				t.Fatalf("unmarshal failure payload: %v", err)
			}
			if payload.Code != "CONTEXT_VIEW_FAILED" || payload.Retryable {
				t.Fatalf("unexpected failure payload: %+v raw=%s", payload, string(ev.Payload))
			}
			wantDetail := "stage=context_view; code=CONTEXT_VIEW_FAILED; reason=context_conflict"
			if payload.Failure == nil || payload.Failure.Detail != wantDetail {
				t.Fatalf("failure=%+v, want detail=%q", payload.Failure, wantDetail)
			}
		})
	}
}

func TestV0110UpgradeConcurrentOperationStartAdoptionE2E(t *testing.T) {
	t.Cleanup(func() { _, _ = native.StopAllParkedResidents() })

	const (
		runnerID   = "runner-concurrent-e2e"
		tenantID   = "tenant-concurrent-e2e"
		instanceID = "default-conc12345678"
		memV1      = "concurrent legacy memory\n"
		count      = 4
	)

	root := t.TempDir()
	makeCleanupWritable(t, root)
	stateDir := filepath.Join(root, "state")
	homeDir := filepath.Join(root, "home")
	grantDir := filepath.Join(root, "grant")
	if err := os.MkdirAll(homeDir, 0o750); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(grantDir, 0o750); err != nil {
		t.Fatal(err)
	}
	viewsRoot := filepath.Join(stateDir, "context-views")
	dbPath := filepath.Join(stateDir, "context-views.sqlite")

	content := newTestViewContent(t)
	rows := make([]seededLegacyContext, 0, count)
	cmds := make([]protocol.Command, 0, count)

	for i := range count {
		agentID := fmt.Sprintf("agent-conc-%d", i)
		ctxKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", fmt.Sprintf("room-conc-%d", i)})
		ctxKey := string(ctxKeyBytes)
		rtInst := fmt.Sprintf("rt-conc-%d", i)
		ref := content.publish(t, protocol.Command{
			ExecutionContextKey: ctxKey,
			RuntimeInstanceID:   rtInst,
		}, content.mapping("MEMORY.md", memV1))
		var viewRef lingercontext.ViewRef
		_ = json.Unmarshal(ref, &viewRef)
		rows = append(rows, seededLegacyContext{
			TenantID:            tenantID,
			RunnerID:            runnerID,
			AgentID:             agentID,
			WorkspaceGrantID:    "grant-1",
			ExecutionContextKey: ctxKey,
			RuntimeInstanceID:   rtInst,
			ViewDigest:          viewRef.ViewDigest,
			WorkspacePath:       legacyContextWorkspacePath(viewsRoot, ctxKey),
			MemoryBody:          memV1,
			LegacyFileBody:      fmt.Sprintf("legacy-conc-%d", i),
		})
		cmds = append(cmds, buildRealOperationStartCommand(
			fmt.Sprintf("op-conc-%d", i), tenantID, runnerID, agentID, "reg-agy", "antigravity",
			ctxKey, rtInst, ref,
			map[string]any{
				"kind":    "run.start",
				"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
				"session": map[string]any{"sessionId": fmt.Sprintf("agy-conc-sess-%d", i), "lingerMaterialized": true},
				"input":   map[string]any{"text": fmt.Sprintf("concurrent resume %d", i)},
			},
		))
	}
	seedV0110ContextViewDB(t, dbPath, viewsRoot, false, rows)

	h := bootUpgradedDaemon(t, stateDir, homeDir, grantDir, instanceID, runnerID, tenantID, content, true, "", nil)
	defer h.shutdown()

	var wg sync.WaitGroup
	startGate := make(chan struct{})
	startErrs := make(chan error, count)
	for _, cmd := range cmds {
		wg.Add(1)
		go func(c protocol.Command) {
			defer wg.Done()
			<-startGate
			if err := h.daemon.handleOperationStart(t.Context(), h.stream, c); err != nil {
				startErrs <- fmt.Errorf("%s: %w", c.OperationID, err)
			}
		}(cmd)
	}
	close(startGate)
	wg.Wait()
	close(startErrs)
	for err := range startErrs {
		t.Fatal(err)
	}
	for _, cmd := range cmds {
		if ev := waitTerminalOperationEvent(t, h.stream, cmd.OperationID); ev.Type != protocol.EventOperationCompleted {
			t.Fatalf("concurrent %s terminal = %s payload=%s", cmd.OperationID, ev.Type, string(ev.Payload))
		}
	}
}

func TestV0110UpgradeAdoptionSQLiteBusyE2E(t *testing.T) {
	t.Cleanup(func() { _, _ = native.StopAllParkedResidents() })

	const (
		runnerID   = "runner-busy-e2e"
		tenantID   = "tenant-busy-e2e"
		instanceID = "default-busy12345678"
		agentID    = "agent-busy-e2e"
		sessionID  = "agy-sess-busy-retained"
		memV1      = "memory retained across sqlite lock\n"
		legacyNote = "legacy-file-preserved-across-sqlite-busy"
	)

	setupCase := func(t *testing.T, roomSuffix string) (ctxKey, dbPath, agyWS string, ref json.RawMessage, h *upgradeDaemonHarness) {
		t.Helper()
		ctxKeyBytes, _ := json.Marshal([]string{"meta", agentID, "room", "room-busy-" + roomSuffix})
		ctxKey = string(ctxKeyBytes)
		root := t.TempDir()
		makeCleanupWritable(t, root)
		stateDir := filepath.Join(root, "state")
		homeDir := filepath.Join(root, "home")
		grantDir := filepath.Join(root, "grant")
		if err := os.MkdirAll(homeDir, 0o750); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(grantDir, 0o750); err != nil {
			t.Fatal(err)
		}
		viewsRoot := filepath.Join(stateDir, "context-views")
		dbPath = filepath.Join(stateDir, "context-views.sqlite")
		content := newTestViewContent(t)
		ref = content.publish(t, protocol.Command{
			ExecutionContextKey: ctxKey,
			RuntimeInstanceID:   "rt-busy-1",
		}, content.mapping("MEMORY.md", memV1))
		var viewRef lingercontext.ViewRef
		_ = json.Unmarshal(ref, &viewRef)
		agyWS = legacyContextWorkspacePath(viewsRoot, ctxKey)
		seedV0110ContextViewDB(t, dbPath, viewsRoot, true, []seededLegacyContext{{
			TenantID:            tenantID,
			RunnerID:            runnerID,
			AgentID:             agentID,
			WorkspaceGrantID:    "grant-1",
			ExecutionContextKey: ctxKey,
			RuntimeInstanceID:   "rt-busy-1",
			ViewDigest:          viewRef.ViewDigest,
			WorkspacePath:       agyWS,
			MemoryBody:          memV1,
			LegacyFileBody:      legacyNote,
			InstanceID:          "",
		}})
		h = bootUpgradedDaemon(t, stateDir, homeDir, grantDir, instanceID, runnerID, tenantID, content, true, "", nil)
		h.contextKeys = []string{ctxKey}
		return ctxKey, dbPath, agyWS, ref, h
	}

	makeCmd := func(ctxKey, opID string, ref json.RawMessage, prompt string) protocol.Command {
		return buildRealOperationStartCommand(
			opID, tenantID, runnerID, agentID, "reg-agy", "antigravity",
			ctxKey, "rt-busy-1", ref,
			map[string]any{
				"kind":    "run.start",
				"runtime": map[string]any{"type": "antigravity", "model": "gemini-pro"},
				"session": map[string]any{"sessionId": sessionID, "lingerMaterialized": true},
				"input":   map[string]any{"text": prompt},
			},
		)
	}

	t.Run("brief_write_lock_retries_and_completes", func(t *testing.T) {
		t.Parallel()
		ctxKey, dbPath, agyWS, ref, h := setupCase(t, "brief")
		defer h.shutdown()

		blockerDB, err := sqlitedb.Open(dbPath)
		if err != nil {
			t.Fatalf("open blocker db: %v", err)
		}
		defer func() { _ = blockerDB.Close() }()
		blockerTx, err := blockerDB.Begin()
		if err != nil {
			t.Fatalf("acquire blocker write lock: %v", err)
		}
		released := make(chan struct{})
		go func() {
			time.Sleep(150 * time.Millisecond)
			_ = blockerTx.Rollback()
			close(released)
		}()

		cmd := makeCmd(ctxKey, "op-busy-brief", ref, "resume after brief sqlite lock")
		if err := h.daemon.handleOperationStart(t.Context(), h.stream, cmd); err != nil {
			t.Fatalf("handleOperationStart: %v", err)
		}
		<-released
		ev := waitTerminalOperationEvent(t, h.stream, cmd.OperationID)
		if ev.Type != protocol.EventOperationCompleted {
			t.Fatalf("expected operation.completed after brief write lock, got %s payload=%s", ev.Type, string(ev.Payload))
		}
		assertRuntimePhaseRecords(t, "brief-lock antigravity", readWorkspaceFakeRecords(t, agyWS), runtimePhaseExpectation{
			runtimeName:       "antigravity",
			forbiddenMethod:   "session/new",
			resumeMethod:      "session/resume",
			promptMethod:      "session/prompt",
			wantSessionID:     sessionID,
			wantCwd:           agyWS,
			wantLegacyContent: legacyNote,
			minResumeCount:    1,
			wantPrompts: []promptExpectation{
				{substring: "resume after brief sqlite lock", memoryContent: strings.TrimSpace(memV1)},
			},
		})
	})

	t.Run("context_deadline_during_write_lock_not_misclassified_as_conflict", func(t *testing.T) {
		t.Parallel()
		ctxKey, dbPath, _, ref, h := setupCase(t, "deadline")
		defer h.shutdown()

		blockerDB, err := sqlitedb.Open(dbPath)
		if err != nil {
			t.Fatalf("open blocker db: %v", err)
		}
		defer func() { _ = blockerDB.Close() }()
		blockerTx, err := blockerDB.Begin()
		if err != nil {
			t.Fatalf("acquire blocker write lock: %v", err)
		}
		defer func() { _ = blockerTx.Rollback() }()

		shortCtx, cancel := context.WithTimeout(t.Context(), 120*time.Millisecond)
		defer cancel()
		cmd1 := makeCmd(ctxKey, "op-busy-deadline", ref, "deadline while locked")
		snapDone := make(chan struct {
			elapsed time.Duration
			err     error
		}, 1)
		go func() {
			time.Sleep(15 * time.Millisecond)
			snapStart := time.Now()
			_, snapErr := h.views.AgentContextSnapshots(t.Context())
			snapDone <- struct {
				elapsed time.Duration
				err     error
			}{elapsed: time.Since(snapStart), err: snapErr}
		}()
		opStart := time.Now()
		if err := h.daemon.handleOperationStart(shortCtx, h.stream, cmd1); err != nil {
			t.Fatalf("handleOperationStart(shortCtx): %v", err)
		}
		ev1 := waitTerminalOperationEvent(t, h.stream, cmd1.OperationID)
		opElapsed := time.Since(opStart)
		if opElapsed >= time.Second {
			t.Fatalf("handleOperationStart(120ms deadline) under write lock took %v, want < 1s", opElapsed)
		}
		snapRes := <-snapDone
		if snapRes.err != nil {
			t.Fatalf("concurrent AgentContextSnapshots failed: %v", snapRes.err)
		}
		if snapRes.elapsed >= 500*time.Millisecond {
			t.Fatalf("concurrent AgentContextSnapshots blocked for %v, want < 500ms", snapRes.elapsed)
		}
		if ev1.Type != protocol.EventOperationFailed {
			t.Fatalf("expected operation.failed on lock deadline, got %s payload=%s", ev1.Type, string(ev1.Payload))
		}
		if strings.Contains(string(ev1.Payload), "context_conflict") || strings.Contains(string(ev1.Payload), "belongs to another instance") {
			t.Fatalf("lock timeout was misclassified as context_conflict: %s", string(ev1.Payload))
		}
		var payload struct {
			Code    string                            `json:"code"`
			Failure *provider.RuntimeExecutionFailure `json:"failure"`
		}
		if err := json.Unmarshal(ev1.Payload, &payload); err != nil {
			t.Fatalf("decode failure payload: %v", err)
		}
		if payload.Code != "CONTEXT_VIEW_FAILED" || payload.Failure == nil || !strings.Contains(payload.Failure.Detail, "reason=deadline_exceeded") {
			t.Fatalf("unexpected deadline failure payload: %+v raw=%s", payload, string(ev1.Payload))
		}

		// Once lock is released, the very next operation succeeds cleanly.
		if err := blockerTx.Rollback(); err != nil {
			t.Fatalf("release blocker lock: %v", err)
		}
		cmd2 := makeCmd(ctxKey, "op-busy-after-deadline-unlock", ref, "resume after unlock")
		if err := h.daemon.handleOperationStart(t.Context(), h.stream, cmd2); err != nil {
			t.Fatalf("handleOperationStart(after unlock): %v", err)
		}
		if ev2 := waitTerminalOperationEvent(t, h.stream, cmd2.OperationID); ev2.Type != protocol.EventOperationCompleted {
			t.Fatalf("expected operation.completed after unlock, got %s payload=%s", ev2.Type, string(ev2.Payload))
		}
	})

	t.Run("sustained_write_lock_exhausted_returns_retryable_non_conflict_then_recovers", func(t *testing.T) {
		t.Parallel()
		ctxKey, dbPath, _, ref, h := setupCase(t, "exhausted")
		defer h.shutdown()

		blockerDB, err := sqlitedb.Open(dbPath)
		if err != nil {
			t.Fatalf("open blocker db: %v", err)
		}
		defer func() { _ = blockerDB.Close() }()
		blockerTx, err := blockerDB.Begin()
		if err != nil {
			t.Fatalf("acquire blocker write lock: %v", err)
		}
		defer func() { _ = blockerTx.Rollback() }()

		cmd1 := makeCmd(ctxKey, "op-busy-exhausted", ref, "exhaust sqlite busy")
		if err := h.daemon.handleOperationStart(t.Context(), h.stream, cmd1); err != nil {
			t.Fatalf("handleOperationStart(locked): %v", err)
		}
		ev1 := waitTerminalOperationEvent(t, h.stream, cmd1.OperationID)
		if ev1.Type != protocol.EventOperationFailed {
			t.Fatalf("expected operation.failed when lock persists, got %s payload=%s", ev1.Type, string(ev1.Payload))
		}
		if strings.Contains(string(ev1.Payload), "context_conflict") || strings.Contains(string(ev1.Payload), "belongs to another instance") {
			t.Fatalf("SQLITE_BUSY exhaustion was misclassified as context_conflict: %s", string(ev1.Payload))
		}
		var payload struct {
			Code      string                            `json:"code"`
			Retryable bool                              `json:"retryable"`
			Failure   *provider.RuntimeExecutionFailure `json:"failure"`
		}
		if err := json.Unmarshal(ev1.Payload, &payload); err != nil {
			t.Fatalf("decode busy failure payload: %v", err)
		}
		if payload.Code != "CONTEXT_VIEW_FAILED" || !payload.Retryable || payload.Failure != nil {
			t.Fatalf("expected retryable CONTEXT_VIEW_FAILED without non-retryable failure block, got %+v raw=%s", payload, string(ev1.Payload))
		}

		// Unlock and retry: next operation must immediately adopt and complete.
		if err := blockerTx.Rollback(); err != nil {
			t.Fatalf("release blocker lock: %v", err)
		}
		cmd2 := makeCmd(ctxKey, "op-busy-after-exhausted-unlock", ref, "resume after sustained lock clears")
		if err := h.daemon.handleOperationStart(t.Context(), h.stream, cmd2); err != nil {
			t.Fatalf("handleOperationStart(unlocked): %v", err)
		}
		if ev2 := waitTerminalOperationEvent(t, h.stream, cmd2.OperationID); ev2.Type != protocol.EventOperationCompleted {
			t.Fatalf("expected operation.completed after unlock, got %s payload=%s", ev2.Type, string(ev2.Payload))
		}
	})
}
