package corebridge

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/oldwinter/linger/mobile/internal/api"
)

// WorkspaceListDTO is returned by workspace.list.
type WorkspaceListDTO struct {
	Workspaces []api.WorkspaceSummary `json:"workspaces"`
	Demo       bool                   `json:"demo,omitempty"`
}

func (r *Runtime) dispatchWorkspaceAction(
	ctx context.Context,
	actionType string,
	payload json.RawMessage,
) (any, string, bool, error) {
	switch actionType {
	case "workspace.list":
		data, code, err := r.handleWorkspaceList(ctx)
		return data, code, true, err

	case "workspace.tree":
		data, code, err := r.handleWorkspaceTree(ctx, payload)
		return data, code, true, err

	case "workspace.file":
		data, code, err := r.handleWorkspaceFile(ctx, payload)
		return data, code, true, err

	case "workspace.git":
		data, code, err := r.handleWorkspaceGit(ctx, payload)
		return data, code, true, err

	default:
		return nil, "", false, nil
	}
}

func (r *Runtime) requireCompanionWorkspaceClient(ctx context.Context) (*api.Client, string, error) {
	cl := r.store.SessionFor(ctx).Client
	if cl == nil {
		return nil, "NOT_CONNECTED", errors.New("corebridge: not connected to a desktop host")
	}
	if cl.Mode() != api.AuthModeCompanion {
		return nil, "COMPANION_REQUIRED", errors.New("corebridge: workspace inspection requires a paired LingerX Desktop Companion host")
	}
	return cl, "", nil
}

func (r *Runtime) handleWorkspaceList(ctx context.Context) (any, string, error) {
	if r.hasDemo() {
		fixture := newDemoWorkspaceFixture(time.Now().UTC())
		return WorkspaceListDTO{
			Workspaces: nonNilSlice(fixture.workspaces),
			Demo:       true,
		}, "", nil
	}

	cl, code, err := r.requireCompanionWorkspaceClient(ctx)
	if err != nil {
		return nil, code, err
	}

	list, err := cl.ListCompanionWorkspaces(ctx)
	if err != nil {
		errCode, wrapped := classifyWorkspaceAPIError(err, true)
		return nil, errCode, wrapped
	}
	return WorkspaceListDTO{
		Workspaces: nonNilSlice(list),
	}, "", nil
}

func (r *Runtime) handleWorkspaceTree(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkspaceID string `json:"workspace_id"`
		Path        string `json:"path"`
		Query       string `json:"query"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wsID := strings.TrimSpace(p.WorkspaceID)
	if wsID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: workspace_id is required")
	}
	relPath := normalizeWorkspaceRelPath(p.Path)
	if hasWorkspacePathTraversal(p.Path) {
		return nil, "INVALID_PATH", errors.New("corebridge: path traversal segments are not permitted")
	}
	query := strings.TrimSpace(p.Query)

	if r.hasDemo() {
		fixture := newDemoWorkspaceFixture(time.Now().UTC())
		res, code, err := fixture.tree(wsID, relPath, query)
		if err != nil {
			return nil, code, err
		}
		res.Entries = nonNilSlice(res.Entries)
		return res, "", nil
	}

	cl, code, err := r.requireCompanionWorkspaceClient(ctx)
	if err != nil {
		return nil, code, err
	}

	res, err := cl.GetCompanionWorkspaceTree(ctx, wsID, relPath, query)
	if err != nil {
		errCode, wrapped := classifyWorkspaceAPIError(err, false)
		return nil, errCode, wrapped
	}
	res.Entries = nonNilSlice(res.Entries)
	return res, "", nil
}

func (r *Runtime) handleWorkspaceFile(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkspaceID string `json:"workspace_id"`
		Path        string `json:"path"`
		MaxBytes    int    `json:"max_bytes,omitempty"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wsID := strings.TrimSpace(p.WorkspaceID)
	rawPath := strings.TrimSpace(p.Path)
	if wsID == "" || rawPath == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: workspace_id and path are required")
	}
	if hasWorkspacePathTraversal(rawPath) {
		return nil, "INVALID_PATH", errors.New("corebridge: path traversal segments are not permitted")
	}
	relPath := normalizeWorkspaceRelPath(rawPath)
	if relPath == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: path is required")
	}
	maxBytes := p.MaxBytes
	if maxBytes < 0 {
		maxBytes = 0
	}

	if r.hasDemo() {
		fixture := newDemoWorkspaceFixture(time.Now().UTC())
		res, code, err := fixture.file(wsID, relPath, maxBytes)
		if err != nil {
			return nil, code, err
		}
		return res, "", nil
	}

	cl, code, err := r.requireCompanionWorkspaceClient(ctx)
	if err != nil {
		return nil, code, err
	}

	res, err := cl.GetCompanionWorkspaceFile(ctx, wsID, relPath, maxBytes)
	if err != nil {
		errCode, wrapped := classifyWorkspaceAPIError(err, false)
		return nil, errCode, wrapped
	}
	return res, "", nil
}

func (r *Runtime) handleWorkspaceGit(ctx context.Context, payload json.RawMessage) (any, string, error) {
	var p struct {
		WorkspaceID string `json:"workspace_id"`
		DiffPath    string `json:"diff_path"`
		Staged      bool   `json:"staged"`
	}
	if err := decodePayload(payload, &p); err != nil {
		return nil, "INVALID_PAYLOAD", err
	}
	wsID := strings.TrimSpace(p.WorkspaceID)
	if wsID == "" {
		return nil, "INVALID_PAYLOAD", errors.New("corebridge: workspace_id is required")
	}
	if strings.TrimSpace(p.DiffPath) != "" && hasWorkspacePathTraversal(p.DiffPath) {
		return nil, "INVALID_PATH", errors.New("corebridge: path traversal segments are not permitted")
	}
	diffPath := normalizeWorkspaceRelPath(p.DiffPath)

	if r.hasDemo() {
		fixture := newDemoWorkspaceFixture(time.Now().UTC())
		res, code, err := fixture.git(wsID, diffPath, p.Staged)
		if err != nil {
			return nil, code, err
		}
		res.Files = nonNilSlice(res.Files)
		res.Commits = nonNilSlice(res.Commits)
		return res, "", nil
	}

	cl, code, err := r.requireCompanionWorkspaceClient(ctx)
	if err != nil {
		return nil, code, err
	}

	res, err := cl.GetCompanionWorkspaceGit(ctx, wsID, diffPath, p.Staged)
	if err != nil {
		errCode, wrapped := classifyWorkspaceAPIError(err, false)
		return nil, errCode, wrapped
	}
	res.Files = nonNilSlice(res.Files)
	res.Commits = nonNilSlice(res.Commits)
	return res, "", nil
}

func classifyWorkspaceAPIError(err error, checkUnavailable bool) (string, error) {
	var apiErr *api.APIError
	if errors.As(err, &apiErr) {
		if checkUnavailable && (apiErr.StatusCode == http.StatusNotFound ||
			apiErr.StatusCode == http.StatusMethodNotAllowed ||
			apiErr.StatusCode == http.StatusNotImplemented) {
			return "WORKSPACE_UNAVAILABLE", errors.New(api.PresentError(err))
		}
		if code := strings.ToUpper(strings.TrimSpace(apiErr.Code)); code != "" {
			return code, errors.New(api.PresentError(err))
		}
		switch apiErr.StatusCode {
		case http.StatusNotFound:
			return "NOT_FOUND", errors.New(api.PresentError(err))
		case http.StatusForbidden:
			return "FORBIDDEN", errors.New(api.PresentError(err))
		case http.StatusBadRequest:
			return "INVALID_PATH", errors.New(api.PresentError(err))
		}
		return classifyErrorCode(err), errors.New(api.PresentError(err))
	}
	return classifyErrorCode(err), err
}

func hasWorkspacePathTraversal(raw string) bool {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	if s == "" {
		return false
	}
	if strings.HasPrefix(s, "/") {
		return true
	}
	for _, seg := range strings.Split(s, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func normalizeWorkspaceRelPath(raw string) string {
	s := strings.TrimSpace(strings.ReplaceAll(raw, "\\", "/"))
	s = strings.Trim(s, "/")
	if s == "" || s == "." {
		return ""
	}
	parts := strings.Split(s, "/")
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		if part == "" || part == "." {
			continue
		}
		out = append(out, part)
	}
	return strings.Join(out, "/")
}

func workspaceParentPath(rel string) string {
	idx := strings.LastIndex(rel, "/")
	if idx <= 0 {
		return ""
	}
	return rel[:idx]
}

// --- Self-contained Demo Mode workspace fixture (zero edits to demo.go) ---

type demoWorkspaceGitFixture struct {
	summary      api.WorkspaceGitResponse
	workingDiffs map[string]string
	stagedDiffs  map[string]string
	fullWorking  string
	fullStaged   string
}

type demoWorkspaceFixture struct {
	workspaces []api.WorkspaceSummary
	trees      map[string]map[string][]api.WorkspaceTreeEntry // wsID -> dirPath -> immediate entries
	files      map[string]map[string]api.WorkspaceFileResponse
	restricted map[string]map[string]bool
	gitByWS    map[string]demoWorkspaceGitFixture
}

func newDemoWorkspaceFixture(now time.Time) *demoWorkspaceFixture {
	ts := now.Truncate(time.Minute).Format(time.RFC3339)

	readmeLinger := strings.Join([]string{
		"# Linger Workspace Explorer",
		"",
		"Confined read-only access to paired Desktop repositories from LingerX Mobile.",
		"",
		"## Highlights",
		"",
		"- **Files browser**: navigate nested folders, filter by filename, and inspect source code with line numbers.",
		"- **Markdown preview**: toggle formatted Markdown vs raw source for `.md` files.",
		"- **Git inspector**: inspect staged and unstaged changes, colorized unified diffs, and recent commits.",
		"- **Secret guard**: `.env` and credential files stay blocked by Companion Gateway.",
		"",
		"```bash",
		"go test -tags corebridge -race ./corebridge/...",
		"```",
		"",
	}, "\n")

	archDoc := strings.Join([]string{
		"# Hybrid v2 Mobile Architecture",
		"",
		"LingerX Mobile separates the shared Go core (`mobile/corebridge`) from native Jetpack Compose surfaces.",
		"",
		"## Data Flow",
		"",
		"1. Compose screens dispatch typed JSON actions through `CoreBridge.dispatch`.",
		"2. `workspace_actions.go` proxies requests to Companion Gateway `/companion/v1/workspaces`.",
		"3. Read-only boundaries enforce path confinement and sensitive-file redaction on Desktop.",
		"",
		"> Always verify diffs before approving runtime commands.",
		"",
	}, "\n")

	workspaceActionsSample := strings.Join([]string{
		"package corebridge",
		"",
		"import (",
		"\t\"context\"",
		"\t\"encoding/json\"",
		"\t\"strings\"",
		")",
		"",
		"// DispatchWorkspace routes confined desktop file and git inspection actions.",
		"func (r *Runtime) DispatchWorkspace(ctx context.Context, action string, raw json.RawMessage) (any, error) {",
		"\tswitch strings.TrimSpace(action) {",
		"\tcase \"workspace.list\":",
		"\t\treturn r.handleWorkspaceList(ctx)",
		"\tcase \"workspace.tree\":",
		"\t\treturn r.handleWorkspaceTree(ctx, raw)",
		"\tcase \"workspace.file\":",
		"\t\treturn r.handleWorkspaceFile(ctx, raw)",
		"\tcase \"workspace.git\":",
		"\t\treturn r.handleWorkspaceGit(ctx, raw)",
		"\tdefault:",
		"\t\treturn nil, ErrUnknownAction",
		"\t}",
		"}",
		"",
	}, "\n")

	workspaceScreenSample := strings.Join([]string{
		"package dev.oldwinter.lingerx.ui.screens",
		"",
		"import androidx.compose.runtime.Composable",
		"import dev.oldwinter.lingerx.ui.theme.TownTheme",
		"",
		"@Composable",
		"fun WorkspaceHeaderTitle(branch: String, dirtyCount: Int) {",
		"    val colors = TownTheme.colors",
		"    val statusLabel = if (dirtyCount == 0) \"Clean\" else \"$dirtyCount changed\"",
		"    // Renders compact branch summary with Town Paper tokens.",
		"}",
		"",
	}, "\n")

	makefileSample := strings.Join([]string{
		".PHONY: test-core build-android",
		"",
		"test-core:",
		"\tgo test -tags corebridge -race -count=1 ./corebridge/...",
		"",
		"build-android:",
		"\tbash scripts/build-android-core.sh arm64-v8a",
		"",
	}, "\n")

	goModSample := strings.Join([]string{
		"module github.com/oldwinter/linger/mobile",
		"",
		"go 1.24",
		"",
		"require (",
		"\tgithub.com/grandcat/zeroconf v1.0.0",
		")",
		"",
	}, "\n")

	buildTraceSample := strings.Join([]string{
		"[00:00.012] build-android-core: target ABI arm64-v8a (16 KB ELF alignment)",
		"[00:01.480] compiling ./cmd/liblingercore with -tags corebridge",
		"[00:03.910] verifying DT_SONAME=liblingercore.so and PT_LOAD p_align=65536",
		"[00:04.225] gradle :app:testDebugUnitTest -- 142 tests passed",
		"[00:08.604] gradle :app:assembleDebug -- APK verified",
		"... (truncated at 256 KB preview limit)",
	}, "\n")

	designReadme := strings.Join([]string{
		"# Town Design Kit",
		"",
		"Shared warm-paper color tokens and typography rules for Desktop and Mobile.",
		"",
		"- Canvas Flush: `#FDFDFC` (Light) / `#141412` (Dark)",
		"- Code Plate: `#1B1B18` (Light) / `#11110F` (Dark)",
		"",
	}, "\n")

	tokensJSON := strings.Join([]string{
		"{",
		"  \"palette\": \"town-paper\",",
		"  \"light\": {",
		"    \"canvasFlush\": \"#FDFDFC\",",
		"    \"ink\": \"#1A1A16\",",
		"    \"diffAdd\": \"#75BE55\",",
		"    \"diffDel\": \"#F06542\"",
		"  },",
		"  \"dark\": {",
		"    \"canvasFlush\": \"#141412\",",
		"    \"ink\": \"#E8E7E2\"",
		"  }",
		"}",
		"",
	}, "\n")

	notesOverview := strings.Join([]string{
		"# Release Field Notes",
		"",
		"Plain directory without Git metadata to demonstrate Files-only browsing.",
		"",
		"- Check offline cache size before cutting beta builds.",
		"- Verify zh-rCN string parity with `check-hybrid-v2.sh`.",
		"",
	}, "\n")

	checklistTxt := "1. Run corebridge race tests\n2. Rebuild arm64-v8a native library\n3. Verify 16 KB ELF alignment in APK\n"

	diffActionsWorking := strings.Join([]string{
		"diff --git a/mobile/corebridge/workspace_actions.go b/mobile/corebridge/workspace_actions.go",
		"index 41c92a0..8d7f3e1 100644",
		"--- a/mobile/corebridge/workspace_actions.go",
		"+++ b/mobile/corebridge/workspace_actions.go",
		"@@ -10,6 +10,10 @@ func (r *Runtime) DispatchWorkspace(ctx context.Context, action string, raw json",
		" \tswitch strings.TrimSpace(action) {",
		" \tcase \"workspace.list\":",
		" \t\treturn r.handleWorkspaceList(ctx)",
		"-\tcase \"workspace.status\":",
		"-\t\treturn nil, ErrDeprecated",
		"+\tcase \"workspace.tree\":",
		"+\t\treturn r.handleWorkspaceTree(ctx, raw)",
		"+\tcase \"workspace.file\":",
		"+\t\treturn r.handleWorkspaceFile(ctx, raw)",
		" \tcase \"workspace.git\":",
		" \t\treturn r.handleWorkspaceGit(ctx, raw)",
		" \tdefault:",
	}, "\n") + "\n"

	diffUntrackedWorking := strings.Join([]string{
		"diff --git a/mobile/scripts/workspace-notes.md b/mobile/scripts/workspace-notes.md",
		"new file mode 100644",
		"index 0000000..c5e12aa",
		"--- /dev/null",
		"+++ b/mobile/scripts/workspace-notes.md",
		"@@ -0,0 +1,4 @@",
		"+# Workspace Notes",
		"+",
		"+- Breadcrumb stack preserves search query while moving upward.",
		"+- Markdown files default to rendered preview with one-tap raw source toggle.",
	}, "\n") + "\n"

	diffScreenStaged := strings.Join([]string{
		"diff --git a/mobile/android/WorkspaceScreen.kt b/mobile/android/WorkspaceScreen.kt",
		"new file mode 100644",
		"index 0000000..99be41a",
		"--- /dev/null",
		"+++ b/mobile/android/WorkspaceScreen.kt",
		"@@ -0,0 +1,8 @@",
		"+@Composable",
		"+fun WorkspaceHeaderTitle(branch: String, dirtyCount: Int) {",
		"+    val colors = TownTheme.colors",
		"+    val statusLabel = if (dirtyCount == 0) \"Clean\" else \"$dirtyCount changed\"",
		"+    // Renders compact branch summary with Town Paper tokens.",
		"+}",
	}, "\n") + "\n"

	diffArchStaged := strings.Join([]string{
		"diff --git a/docs/mobile-arch.md b/docs/architecture.md",
		"similarity index 82%",
		"rename from docs/mobile-arch.md",
		"rename to docs/architecture.md",
		"--- a/docs/mobile-arch.md",
		"+++ b/docs/architecture.md",
		"@@ -1,5 +1,6 @@",
		"-# Mobile Architecture Draft",
		"+# Hybrid v2 Mobile Architecture",
		" ",
		" LingerX Mobile separates the shared Go core (`mobile/corebridge`) from native Jetpack Compose surfaces.",
		"+Read-only boundaries enforce path confinement and sensitive-file redaction on Desktop.",
	}, "\n") + "\n"

	diffRemovedStaged := strings.Join([]string{
		"diff --git a/mobile/legacy-workspace.txt b/mobile/legacy-workspace.txt",
		"deleted file mode 100644",
		"index 7b1e0a9..0000000",
		"--- a/mobile/legacy-workspace.txt",
		"+++ /dev/null",
		"@@ -1,2 +0,0 @@",
		"-Superseded by Hybrid v2 WorkspaceScreen.kt",
		"-Remove after Wave 4 parity verification.",
	}, "\n") + "\n"

	return &demoWorkspaceFixture{
		workspaces: []api.WorkspaceSummary{
			{
				ID:          "ws_demo_linger",
				Name:        "linger",
				RootName:    "linger",
				DisplayPath: "~/code/linger",
				Source:      "herdr",
				IsGit:       true,
				Branch:      "feat/hybrid-v2-workspace",
				HeadSHA:     "7f4c9a2e",
				HeadSubject: "feat(mobile): add companion workspace files and git inspector",
				DirtyCount:  5,
				Ahead:       2,
				Behind:      1,
			},
			{
				ID:          "ws_demo_design_kit",
				Name:        "design-kit",
				RootName:    "design-kit",
				DisplayPath: "~/code/design-kit",
				Source:      "configured",
				IsGit:       true,
				Branch:      "main",
				HeadSHA:     "3d8a1c0b",
				HeadSubject: "docs: sync Town Paper typography and diff tokens",
				DirtyCount:  0,
				Ahead:       0,
				Behind:      0,
			},
			{
				ID:          "ws_demo_notes",
				Name:        "field-notes",
				RootName:    "field-notes",
				DisplayPath: "~/Documents/field-notes",
				Source:      "configured",
				IsGit:       false,
			},
		},
		trees: map[string]map[string][]api.WorkspaceTreeEntry{
			"ws_demo_linger": {
				"": {
					{Name: "docs", Path: "docs", Kind: "dir", ModifiedAt: ts},
					{Name: "mobile", Path: "mobile", Kind: "dir", ModifiedAt: ts},
					{Name: "README.md", Path: "README.md", Kind: "file", SizeBytes: int64(len(readmeLinger)), ModifiedAt: ts},
					{Name: "go.mod", Path: "go.mod", Kind: "file", SizeBytes: int64(len(goModSample)), ModifiedAt: ts},
					{Name: ".env", Path: ".env", Kind: "file", SizeBytes: 128, ModifiedAt: ts, Restricted: true},
				},
				"docs": {
					{Name: "architecture.md", Path: "docs/architecture.md", Kind: "file", SizeBytes: int64(len(archDoc)), ModifiedAt: ts},
					{Name: "preview-diagram.png", Path: "docs/preview-diagram.png", Kind: "file", SizeBytes: 48210, ModifiedAt: ts},
				},
				"mobile": {
					{Name: "android", Path: "mobile/android", Kind: "dir", ModifiedAt: ts},
					{Name: "corebridge", Path: "mobile/corebridge", Kind: "dir", ModifiedAt: ts},
					{Name: "Makefile", Path: "mobile/Makefile", Kind: "file", SizeBytes: int64(len(makefileSample)), ModifiedAt: ts},
					{Name: "build-trace.log", Path: "mobile/build-trace.log", Kind: "file", SizeBytes: 312400, ModifiedAt: ts},
				},
				"mobile/corebridge": {
					{Name: "workspace_actions.go", Path: "mobile/corebridge/workspace_actions.go", Kind: "file", SizeBytes: int64(len(workspaceActionsSample)), ModifiedAt: ts},
				},
				"mobile/android": {
					{Name: "WorkspaceScreen.kt", Path: "mobile/android/WorkspaceScreen.kt", Kind: "file", SizeBytes: int64(len(workspaceScreenSample)), ModifiedAt: ts},
				},
			},
			"ws_demo_design_kit": {
				"": {
					{Name: "README.md", Path: "README.md", Kind: "file", SizeBytes: int64(len(designReadme)), ModifiedAt: ts},
					{Name: "tokens.json", Path: "tokens.json", Kind: "file", SizeBytes: int64(len(tokensJSON)), ModifiedAt: ts},
				},
			},
			"ws_demo_notes": {
				"": {
					{Name: "overview.md", Path: "overview.md", Kind: "file", SizeBytes: int64(len(notesOverview)), ModifiedAt: ts},
					{Name: "checklist.txt", Path: "checklist.txt", Kind: "file", SizeBytes: int64(len(checklistTxt)), ModifiedAt: ts},
				},
			},
		},
		files: map[string]map[string]api.WorkspaceFileResponse{
			"ws_demo_linger": {
				"README.md": {
					WorkspaceID: "ws_demo_linger",
					Path:        "README.md",
					Name:        "README.md",
					SizeBytes:   int64(len(readmeLinger)),
					LineCount:   countLines(readmeLinger),
					Language:    "markdown",
					Content:     readmeLinger,
				},
				"go.mod": {
					WorkspaceID: "ws_demo_linger",
					Path:        "go.mod",
					Name:        "go.mod",
					SizeBytes:   int64(len(goModSample)),
					LineCount:   countLines(goModSample),
					Language:    "go",
					Content:     goModSample,
				},
				"docs/architecture.md": {
					WorkspaceID: "ws_demo_linger",
					Path:        "docs/architecture.md",
					Name:        "architecture.md",
					SizeBytes:   int64(len(archDoc)),
					LineCount:   countLines(archDoc),
					Language:    "markdown",
					Content:     archDoc,
				},
				"docs/preview-diagram.png": {
					WorkspaceID: "ws_demo_linger",
					Path:        "docs/preview-diagram.png",
					Name:        "preview-diagram.png",
					SizeBytes:   48210,
					LineCount:   0,
					Language:    "",
					IsBinary:    true,
				},
				"mobile/Makefile": {
					WorkspaceID: "ws_demo_linger",
					Path:        "mobile/Makefile",
					Name:        "Makefile",
					SizeBytes:   int64(len(makefileSample)),
					LineCount:   countLines(makefileSample),
					Language:    "makefile",
					Content:     makefileSample,
				},
				"mobile/build-trace.log": {
					WorkspaceID: "ws_demo_linger",
					Path:        "mobile/build-trace.log",
					Name:        "build-trace.log",
					SizeBytes:   312400,
					LineCount:   countLines(buildTraceSample),
					Language:    "log",
					Truncated:   true,
					Content:     buildTraceSample,
				},
				"mobile/corebridge/workspace_actions.go": {
					WorkspaceID: "ws_demo_linger",
					Path:        "mobile/corebridge/workspace_actions.go",
					Name:        "workspace_actions.go",
					SizeBytes:   int64(len(workspaceActionsSample)),
					LineCount:   countLines(workspaceActionsSample),
					Language:    "go",
					Content:     workspaceActionsSample,
				},
				"mobile/android/WorkspaceScreen.kt": {
					WorkspaceID: "ws_demo_linger",
					Path:        "mobile/android/WorkspaceScreen.kt",
					Name:        "WorkspaceScreen.kt",
					SizeBytes:   int64(len(workspaceScreenSample)),
					LineCount:   countLines(workspaceScreenSample),
					Language:    "kotlin",
					Content:     workspaceScreenSample,
				},
			},
			"ws_demo_design_kit": {
				"README.md": {
					WorkspaceID: "ws_demo_design_kit",
					Path:        "README.md",
					Name:        "README.md",
					SizeBytes:   int64(len(designReadme)),
					LineCount:   countLines(designReadme),
					Language:    "markdown",
					Content:     designReadme,
				},
				"tokens.json": {
					WorkspaceID: "ws_demo_design_kit",
					Path:        "tokens.json",
					Name:        "tokens.json",
					SizeBytes:   int64(len(tokensJSON)),
					LineCount:   countLines(tokensJSON),
					Language:    "json",
					Content:     tokensJSON,
				},
			},
			"ws_demo_notes": {
				"overview.md": {
					WorkspaceID: "ws_demo_notes",
					Path:        "overview.md",
					Name:        "overview.md",
					SizeBytes:   int64(len(notesOverview)),
					LineCount:   countLines(notesOverview),
					Language:    "markdown",
					Content:     notesOverview,
				},
				"checklist.txt": {
					WorkspaceID: "ws_demo_notes",
					Path:        "checklist.txt",
					Name:        "checklist.txt",
					SizeBytes:   int64(len(checklistTxt)),
					LineCount:   countLines(checklistTxt),
					Language:    "text",
					Content:     checklistTxt,
				},
			},
		},
		restricted: map[string]map[string]bool{
			"ws_demo_linger": {
				".env": true,
			},
		},
		gitByWS: map[string]demoWorkspaceGitFixture{
			"ws_demo_linger": {
				summary: api.WorkspaceGitResponse{
					WorkspaceID: "ws_demo_linger",
					IsGit:       true,
					Branch:      "feat/hybrid-v2-workspace",
					HeadSHA:     "7f4c9a2e",
					HeadSubject: "feat(mobile): add companion workspace files and git inspector",
					Ahead:       2,
					Behind:      1,
					DirtyCount:  5,
					Files: []api.WorkspaceGitFileChange{
						{
							Path:           "mobile/corebridge/workspace_actions.go",
							IndexStatus:    ".",
							WorktreeStatus: "M",
							Staged:         false,
							Untracked:      false,
							Additions:      intPtr(4),
							Deletions:      intPtr(2),
						},
						{
							Path:           "mobile/scripts/workspace-notes.md",
							IndexStatus:    "?",
							WorktreeStatus: "?",
							Staged:         false,
							Untracked:      true,
							Additions:      intPtr(4),
							Deletions:      intPtr(0),
						},
						{
							Path:           "mobile/android/WorkspaceScreen.kt",
							IndexStatus:    "A",
							WorktreeStatus: ".",
							Staged:         true,
							Untracked:      false,
							Additions:      intPtr(8),
							Deletions:      intPtr(0),
						},
						{
							Path:           "docs/architecture.md",
							OrigPath:       "docs/mobile-arch.md",
							IndexStatus:    "R",
							WorktreeStatus: ".",
							Staged:         true,
							Untracked:      false,
							Additions:      intPtr(2),
							Deletions:      intPtr(1),
						},
						{
							Path:           "mobile/legacy-workspace.txt",
							IndexStatus:    "D",
							WorktreeStatus: ".",
							Staged:         true,
							Untracked:      false,
							Additions:      intPtr(0),
							Deletions:      intPtr(2),
						},
					},
					Commits: []api.WorkspaceGitCommit{
						{
							SHA:         "7f4c9a2e109b4c8d3f2201aa91042c7e5b6a0011",
							ShortSHA:    "7f4c9a2e",
							Subject:     "feat(mobile): add companion workspace files and git inspector",
							Author:      "Alex Rivera",
							CommittedAt: now.Add(-18 * time.Minute).Format(time.RFC3339),
						},
						{
							SHA:         "4b1e8d3c9920ab41e821c56d90ef3412ab890022",
							ShortSHA:    "4b1e8d3c",
							Subject:     "feat(mobile): port Wave 3 Work tab depth and Pocket Notes",
							Author:      "Scout Ops",
							CommittedAt: now.Add(-3 * time.Hour).Format(time.RFC3339),
						},
						{
							SHA:         "9e2d4f6a1180bc77de432198fa7654bc09120033",
							ShortSHA:    "9e2d4f6a",
							Subject:     "fix(companion): enforce confined path boundaries on workspace reads",
							Author:      "Alex Rivera",
							CommittedAt: now.Add(-26 * time.Hour).Format(time.RFC3339),
						},
						{
							SHA:         "2a8c5e71cc4490de1234abcd5678ef9012340044",
							ShortSHA:    "2a8c5e71",
							Subject:     "docs: refresh Hybrid v2 migration backlog for Wave 4",
							Author:      "Notes Clerk",
							CommittedAt: now.Add(-5 * 24 * time.Hour).Format(time.RFC3339),
						},
					},
				},
				workingDiffs: map[string]string{
					"mobile/corebridge/workspace_actions.go": diffActionsWorking,
					"mobile/scripts/workspace-notes.md":      diffUntrackedWorking,
				},
				stagedDiffs: map[string]string{
					"mobile/android/WorkspaceScreen.kt": diffScreenStaged,
					"docs/architecture.md":              diffArchStaged,
					"mobile/legacy-workspace.txt":       diffRemovedStaged,
				},
				fullWorking: diffActionsWorking + "\n" + diffUntrackedWorking,
				fullStaged:  diffScreenStaged + "\n" + diffArchStaged + "\n" + diffRemovedStaged,
			},
			"ws_demo_design_kit": {
				summary: api.WorkspaceGitResponse{
					WorkspaceID: "ws_demo_design_kit",
					IsGit:       true,
					Branch:      "main",
					HeadSHA:     "3d8a1c0b",
					HeadSubject: "docs: sync Town Paper typography and diff tokens",
					Ahead:       0,
					Behind:      0,
					DirtyCount:  0,
					Files:       []api.WorkspaceGitFileChange{},
					Commits: []api.WorkspaceGitCommit{
						{
							SHA:         "3d8a1c0b7741ee20aa11bb22cc33dd44ee550001",
							ShortSHA:    "3d8a1c0b",
							Subject:     "docs: sync Town Paper typography and diff tokens",
							Author:      "Design Critic",
							CommittedAt: now.Add(-4 * time.Hour).Format(time.RFC3339),
						},
						{
							SHA:         "887766554433221100ffeeddccbbaa9988770002",
							ShortSHA:    "88776655",
							Subject:     "chore: verify Android dark palette contrast ratios",
							Author:      "Alex Rivera",
							CommittedAt: now.Add(-72 * time.Hour).Format(time.RFC3339),
						},
					},
				},
				workingDiffs: map[string]string{},
				stagedDiffs:  map[string]string{},
			},
			"ws_demo_notes": {
				summary: api.WorkspaceGitResponse{
					WorkspaceID: "ws_demo_notes",
					IsGit:       false,
					Files:       []api.WorkspaceGitFileChange{},
					Commits:     []api.WorkspaceGitCommit{},
				},
				workingDiffs: map[string]string{},
				stagedDiffs:  map[string]string{},
			},
		},
	}
}

func (f *demoWorkspaceFixture) tree(wsID, relPath, query string) (api.WorkspaceTreeResponse, string, error) {
	wsTrees, ok := f.trees[wsID]
	if !ok {
		return api.WorkspaceTreeResponse{}, "NOT_FOUND", fmt.Errorf("corebridge: workspace %q not found", wsID)
	}
	entries, ok := wsTrees[relPath]
	if !ok {
		return api.WorkspaceTreeResponse{}, "NOT_FOUND", fmt.Errorf("corebridge: directory %q not found", relPath)
	}
	q := strings.ToLower(strings.TrimSpace(query))
	var out []api.WorkspaceTreeEntry
	if q == "" {
		out = append([]api.WorkspaceTreeEntry(nil), entries...)
	} else {
		prefix := ""
		if relPath != "" {
			prefix = relPath + "/"
		}
		seen := make(map[string]bool)
		for dirPath, dirEntries := range wsTrees {
			if relPath != "" && dirPath != relPath && !strings.HasPrefix(dirPath, prefix) {
				continue
			}
			for _, e := range dirEntries {
				if seen[e.Path] {
					continue
				}
				if strings.Contains(strings.ToLower(e.Name), q) || strings.Contains(strings.ToLower(e.Path), q) {
					seen[e.Path] = true
					out = append(out, e)
				}
			}
		}
		sort.Slice(out, func(i, j int) bool {
			if out[i].Kind != out[j].Kind {
				return out[i].Kind == "dir"
			}
			return out[i].Path < out[j].Path
		})
	}
	return api.WorkspaceTreeResponse{
		WorkspaceID:  wsID,
		Path:         relPath,
		ParentPath:   workspaceParentPath(relPath),
		Entries:      out,
		TotalEntries: len(out),
		Truncated:    false,
	}, "", nil
}

func (f *demoWorkspaceFixture) file(wsID, relPath string, maxBytes int) (api.WorkspaceFileResponse, string, error) {
	if _, ok := f.trees[wsID]; !ok {
		return api.WorkspaceFileResponse{}, "NOT_FOUND", fmt.Errorf("corebridge: workspace %q not found", wsID)
	}
	if f.restricted[wsID][relPath] {
		return api.WorkspaceFileResponse{}, "SENSITIVE_FILE_BLOCKED", errors.New("sensitive credential files cannot be read over companion gateway")
	}
	fileRes, ok := f.files[wsID][relPath]
	if !ok {
		return api.WorkspaceFileResponse{}, "NOT_FOUND", fmt.Errorf("corebridge: file %q not found", relPath)
	}
	if maxBytes > 0 && !fileRes.IsBinary && len(fileRes.Content) > maxBytes {
		fileRes.Content = fileRes.Content[:maxBytes]
		fileRes.LineCount = countLines(fileRes.Content)
		fileRes.Truncated = true
	}
	return fileRes, "", nil
}

func (f *demoWorkspaceFixture) git(wsID, diffPath string, staged bool) (api.WorkspaceGitResponse, string, error) {
	wsGit, ok := f.gitByWS[wsID]
	if !ok {
		return api.WorkspaceGitResponse{}, "NOT_FOUND", fmt.Errorf("corebridge: workspace %q not found", wsID)
	}
	if diffPath != "" && f.restricted[wsID][diffPath] {
		return api.WorkspaceGitResponse{}, "SENSITIVE_FILE_BLOCKED", errors.New("sensitive credential files cannot be diffed over companion gateway")
	}
	out := wsGit.summary
	out.DiffPath = diffPath
	out.Staged = staged
	if out.IsGit {
		switch {
		case diffPath != "" && staged:
			out.Diff = wsGit.stagedDiffs[diffPath]
		case diffPath != "" && !staged:
			out.Diff = wsGit.workingDiffs[diffPath]
		case staged:
			out.Diff = wsGit.fullStaged
		default:
			out.Diff = wsGit.fullWorking
		}
	}
	return out, "", nil
}

func countLines(s string) int {
	if s == "" {
		return 0
	}
	trimmed := strings.TrimSuffix(s, "\n")
	if trimmed == "" {
		return 1
	}
	return strings.Count(trimmed, "\n") + 1
}
