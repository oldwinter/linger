package lingercontext

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func genPropSTID(t *rapid.T, label string) string {
	return rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,18}`).Draw(t, label)
}

func genPropSTMaybeID(t *rapid.T, label string) string {
	switch rapid.IntRange(0, 4).Draw(t, label+"_kind") {
	case 0, 1, 2:
		return genPropSTID(t, label)
	case 3:
		return rapid.SampledFrom([]string{"", ".", "..", ".hidden", "-dash", "a/b", `a\b`, "a b", "../escape", strings.Repeat("a", 65)}).Draw(t, label+"_bad")
	default:
		return rapid.String().Draw(t, label+"_arb")
	}
}

// Commit 4f3bcfebe: daemon-shared-task-scope-validation-and-sibling-isolation.
func TestPropertyValidateSharedTaskScope4f3bcfebe(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		if rapid.IntRange(0, 15).Draw(t, "nil_scope") == 0 {
			if err := validateSharedTaskScope(View{}); err != nil {
				t.Fatalf("nil SharedTaskScope rejected: %v", err)
			}
			return
		}

		version := rapid.SampledFrom([]int{1, 1, 1, 0, 2, -1}).Draw(t, "version")
		cmdTenant := genPropSTMaybeID(t, "cmd_tenant")
		scopeTenant := cmdTenant
		if rapid.IntRange(0, 4).Draw(t, "diff_tenant") == 0 {
			scopeTenant = genPropSTMaybeID(t, "scope_tenant")
		}
		cmdAgent := genPropSTMaybeID(t, "cmd_agent")
		scopeAgent := cmdAgent
		if rapid.Bool().Draw(t, "diff_agent") {
			// Specifically exercises cross-agent coordinator delegation for alter_ego
			// and rejects cross-agent scopes for meta.
			scopeAgent = genPropSTMaybeID(t, "scope_agent")
		}
		originRoom := genPropSTMaybeID(t, "origin_room")
		role := rapid.SampledFrom([]string{sharedTaskRoleMeta, sharedTaskRoleAlterEgo, sharedTaskRoleAlterEgo, "other", ""}).Draw(t, "role")
		taskID := ""
		if role == sharedTaskRoleAlterEgo || rapid.Bool().Draw(t, "set_task") {
			taskID = genPropSTMaybeID(t, "task_id")
		}

		var keyStr string
		switch rapid.IntRange(0, 4).Draw(t, "key_shape") {
		case 0, 1:
			// Valid meta key shape.
			raw, _ := json.Marshal([]string{"meta", cmdAgent, "room", originRoom})
			keyStr = string(raw)
		case 2, 3:
			// Valid alter_ego key shape.
			raw, _ := json.Marshal([]string{"alter_ego", cmdAgent, taskID})
			keyStr = string(raw)
		default:
			// Mismatched or invalid JSON execution context key.
			keyStr = rapid.SampledFrom([]string{
				"not-json",
				`["meta","wrong","room","r"]`,
				`["alter_ego","wrong","t"]`,
				`["alter_ego","a"]`,
				`{}`,
			}).Draw(t, "bad_key")
		}

		var mappings []Mapping
		if rapid.IntRange(0, 4).Draw(t, "with_mapping") == 0 {
			access := rapid.SampledFrom([]string{"read_only", "read_write"}).Draw(t, "access")
			target := rapid.SampledFrom([]string{"memory", "playground", "playground/sub", "."}).Draw(t, "target")
			mappings = []Mapping{{Kind: "memory", TargetPath: target, Access: access}}
		}

		view := View{
			TenantID:            cmdTenant,
			AgentID:             cmdAgent,
			ExecutionContextKey: keyStr,
			SharedTaskScope: &SharedTaskScope{
				Version:      version,
				TenantID:     scopeTenant,
				AgentID:      scopeAgent,
				OriginRoomID: originRoom,
				Role:         role,
				TaskID:       taskID,
			},
			Mappings: mappings,
		}

		// Independent specification oracle.
		var wantErr error
		scopeValid := version == 1 &&
			sharedTaskIDPattern.MatchString(scopeTenant) &&
			sharedTaskIDPattern.MatchString(scopeAgent) &&
			sharedTaskIDPattern.MatchString(originRoom) &&
			sharedTaskIDPattern.MatchString(cmdAgent) &&
			scopeTenant == cmdTenant

		var parsedKey []string
		if scopeValid && json.Unmarshal([]byte(keyStr), &parsedKey) == nil {
			switch role {
			case sharedTaskRoleMeta:
				scopeValid = scopeAgent == cmdAgent && taskID == "" &&
					len(parsedKey) == 4 && parsedKey[0] == "meta" && parsedKey[1] == cmdAgent && parsedKey[2] == "room" && parsedKey[3] == originRoom
			case sharedTaskRoleAlterEgo:
				// Cross-agent coordinator scope.AgentID is explicitly permitted for alter_ego.
				scopeValid = sharedTaskIDPattern.MatchString(taskID) &&
					len(parsedKey) == 3 && parsedKey[0] == "alter_ego" && parsedKey[1] == cmdAgent && parsedKey[2] == taskID
			default:
				scopeValid = false
			}
		} else {
			scopeValid = false
		}

		if !scopeValid {
			wantErr = ErrSharedTaskScope
		} else {
			for _, m := range mappings {
				cleaned := filepath.Clean(m.TargetPath)
				if m.Access == "read_only" && (pathWithin(sharedTaskPlayground, cleaned) || pathWithin(cleaned, sharedTaskPlayground)) {
					wantErr = ErrSharedTaskPathConflict
					break
				}
			}
		}

		gotErr := validateSharedTaskScope(view)
		if wantErr == nil {
			if gotErr != nil {
				t.Fatalf("validateSharedTaskScope(%+v) = %v, want nil", view, gotErr)
			}
		} else if !errors.Is(gotErr, wantErr) {
			t.Fatalf("validateSharedTaskScope(%+v) = %v, want %v", view, gotErr, wantErr)
		}
	})
}

// Commit 4f3bcfebe: daemon-shared-task-scope-validation-and-sibling-isolation.
func TestPropertyListSharedTaskNamesSorted4f3bcfebe(t *testing.T) {
	baseRoot := t.TempDir()
	rapid.Check(t, func(t *rapid.T) {
		dir, err := os.MkdirTemp(baseRoot, "tasks-*")
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = os.RemoveAll(dir) }()

		nValid := rapid.IntRange(0, 12).Draw(t, "n_valid")
		wantSet := make(map[string]bool)
		// Deduplicate case-insensitively so macOS APFS and Windows NTFS do not
		// fold two generated names (e.g. "O" and "o") into a single directory.
		seenLower := make(map[string]bool)
		for i := range nValid {
			name := genPropSTID(t, fmt.Sprintf("v_%d", i))
			lower := strings.ToLower(name)
			if seenLower[lower] {
				continue
			}
			seenLower[lower] = true
			if err := os.MkdirAll(filepath.Join(dir, name), 0o700); err != nil {
				t.Fatal(err)
			}
			wantSet[name] = true
		}

		// Add regular files with valid task IDs (must be skipped).
		nFiles := rapid.IntRange(0, 4).Draw(t, "n_files")
		for i := range nFiles {
			name := "file_" + genPropSTID(t, fmt.Sprintf("f_%d", i))
			lower := strings.ToLower(name)
			if seenLower[lower] {
				continue
			}
			seenLower[lower] = true
			if err := os.WriteFile(filepath.Join(dir, name), []byte("x"), 0o600); err != nil {
				t.Fatal(err)
			}
		}

		// Add directories with invalid names (must be skipped).
		for _, badDir := range []string{".hidden", "-leading-dash", "has.dot", strings.Repeat("z", 65)} {
			if rapid.Bool().Draw(t, "add_"+badDir[:4]) {
				_ = os.Mkdir(filepath.Join(dir, badDir), 0o700)
			}
		}

		// Add a directory link (symlink/junction) with a valid task name (must be skipped).
		if rapid.Bool().Draw(t, "add_link") {
			target := filepath.Join(baseRoot, "link-target")
			_ = os.MkdirAll(target, 0o700)
			linkName := "linked_task_1"
			if !seenLower[strings.ToLower(linkName)] {
				seenLower[strings.ToLower(linkName)] = true
				if err := createTestDirectoryLink(target, filepath.Join(dir, linkName)); err != nil {
					t.Fatal(err)
				}
			}
		}

		got, err := listSharedTaskNames(dir)
		if err != nil {
			t.Fatalf("listSharedTaskNames: %v", err)
		}
		if !slices.IsSorted(got) {
			t.Fatalf("listSharedTaskNames not sorted: %v", got)
		}
		want := make([]string, 0, len(wantSet))
		for name := range wantSet {
			want = append(want, name)
		}
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Fatalf("listSharedTaskNames = %v, want %v", got, want)
		}
	})
}

// Commit 4f3bcfebe: daemon-shared-task-scope-validation-and-sibling-isolation.
func TestPropertySharedTaskSiblingIsolationAndReuseRefresh4f3bcfebe(t *testing.T) {
	root := t.TempDir()
	dbPath := filepath.Join(root, "views.sqlite")
	viewsPath := filepath.Join(root, "views")
	tasksPath := filepath.Join(root, "tasks")

	store, err := OpenViewStore(dbPath, viewsPath, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = store.Close() }()
	store.logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	// Disable periodic polling so reuse refresh and sibling linking are proved synchronously.
	store.shared.poll = time.Hour
	storage := LocalSharedTaskStorage(tasksPath)
	if err := store.UseSharedTaskStorage(storage); err != nil {
		t.Fatal(err)
	}

	content := newTestContent(t)
	const (
		tenantA  = "tenant-a"
		tenantB  = "tenant-b"
		coordA   = "coord-a"
		coordB   = "coord-b"
		specExec = "specialist-1"
		roomA    = "room-a"
		roomB    = "room-b"
	)

	// Publish one coordinator Meta view for (tenantA, coordA, roomA) via Ensure.
	metaKey := fmt.Sprintf(`["meta","%s","room","%s"]`, coordA, roomA)
	metaScopeVal := &SharedTaskScope{
		Version:      1,
		TenantID:     tenantA,
		AgentID:      coordA,
		OriginRoomID: roomA,
		Role:         sharedTaskRoleMeta,
	}
	metaDigest := content.publish(t, metaKey, "rt-meta", nil, metaScopeVal, nil)
	metaReq := ViewRequest{
		TenantID:            tenantA,
		RunnerID:            "runner-1",
		AgentID:             coordA,
		WorkspaceGrantID:    "grant-1",
		ExecutionContextKey: metaKey,
		RuntimeInstanceID:   "rt-meta",
		ViewDigest:          metaDigest,
	}
	metaRec, err := store.Ensure(context.Background(), metaReq, ContentSource{ContentURL: content.url()})
	if err != nil {
		t.Fatalf("initial Meta Ensure: %v", err)
	}
	store.ForgetAgent(tenantA, coordA)

	// Apply 4 ready alter_ego sibling views representing every isolation axis:
	//   bucket 0: (tenantA, coordA, roomA) -- cross-specialist executed by specExec
	//   bucket 1: (tenantB, coordA, roomA) -- differs ONLY in TenantID
	//   bucket 2: (tenantA, coordB, roomA) -- differs ONLY in coordinator scope.AgentID
	//   bucket 3: (tenantA, coordA, roomB) -- differs ONLY in OriginRoomID
	type bucketInfo struct {
		label      string
		tenantID   string
		coordID    string
		roomID     string
		execAgent  string
		workspace  string
		contextKey string
	}
	buckets := []bucketInfo{
		{label: "primary_cross_specialist", tenantID: tenantA, coordID: coordA, roomID: roomA, execAgent: specExec},
		{label: "diff_tenant", tenantID: tenantB, coordID: coordA, roomID: roomA, execAgent: coordA},
		{label: "diff_coord_agent", tenantID: tenantA, coordID: coordB, roomID: roomA, execAgent: coordB},
		{label: "diff_origin_room", tenantID: tenantA, coordID: coordA, roomID: roomB, execAgent: coordA},
	}
	for i := range buckets {
		b := &buckets[i]
		seedTask := fmt.Sprintf("seed_%d", i)
		b.contextKey = fmt.Sprintf(`["alter_ego","%s","%s"]`, b.execAgent, seedTask)
		rec := applyScoped(t, store, scopedViewForAgent(
			fmt.Sprintf("seed-gen-%d", i),
			b.tenantID,
			b.execAgent,
			b.contextKey,
			&SharedTaskScope{
				Version:      1,
				TenantID:     b.tenantID,
				AgentID:      b.coordID,
				OriginRoomID: b.roomID,
				Role:         sharedTaskRoleAlterEgo,
				TaskID:       seedTask,
			},
		))
		b.workspace = rec.WorkspacePath
	}

	seq := 0
	rapid.Check(t, func(rt *rapid.T) {
		seq++
		bucketIdx := rapid.IntRange(0, len(buckets)-1).Draw(rt, "bucket")
		b := buckets[bucketIdx]
		taskID := fmt.Sprintf("t%d_%s", seq, rapid.StringMatching(`[a-z0-9_-]{1,10}`).Draw(rt, "tid"))
		payload := rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`).Draw(rt, "payload")

		scope := SharedTaskScope{
			Version:      1,
			TenantID:     b.tenantID,
			AgentID:      b.coordID,
			OriginRoomID: b.roomID,
			Role:         sharedTaskRoleAlterEgo,
			TaskID:       taskID,
		}
		roomComponents := storage.compactRoomComponents(scope)
		if err := storage.prepareRoom(storage.root, roomComponents, scope); err != nil {
			rt.Fatalf("storage.prepareRoom: %v", err)
		}
		taskDir := filepath.Join(sharedTaskRoomDir(storage.root, roomComponents), taskID)
		if err := os.WriteFile(filepath.Join(taskDir, "out.txt"), []byte(payload), 0o600); err != nil {
			rt.Fatalf("write task file: %v", err)
		}

		// Invoke linkIntoSiblingTasks as a newly arrived alter_ego task in bucket b.
		callerKey := fmt.Sprintf(`["alter_ego","%s","%s"]`, specExec, taskID)
		store.linkIntoSiblingTasks(callerKey, scope)

		// Verify strict isolation: ONLY the bucket matching (TenantID, AgentID, OriginRoomID) receives the link.
		for i, candidate := range buckets {
			linkPath := filepath.Join(candidate.workspace, sharedTaskPlayground, taskID)
			if i == bucketIdx {
				gotTarget, linkErr := os.Readlink(linkPath)
				if linkErr != nil || filepath.Clean(gotTarget) != filepath.Clean(taskDir) {
					rt.Fatalf("bucket %s missing link for %s: target=%q err=%v want=%q",
						candidate.label, taskID, gotTarget, linkErr, taskDir)
				}
				gotData, readErr := os.ReadFile(filepath.Join(linkPath, "out.txt"))
				if readErr != nil || string(gotData) != payload {
					rt.Fatalf("bucket %s read mismatch: %q err=%v", candidate.label, string(gotData), readErr)
				}
			} else {
				if _, statErr := os.Lstat(linkPath); !errors.Is(statErr, os.ErrNotExist) {
					rt.Fatalf("linkIntoSiblingTasks leaked %s from %s into %s (statErr=%v)",
						taskID, b.label, candidate.label, statErr)
				}
			}
		}

		// Cached Meta reuse via Ensure must synchronously refresh links via refreshSharedTaskOnReuse
		// ONLY for bucket 0 (tenantA, coordA, roomA) and NEVER link tasks from other buckets.
		// Stop only the Meta discovery loop (not ForgetAgent, which also evicts coordA's active alter_ego siblings).
		stopMetaLoop := func() {
			store.stopMetaDiscovery(func(k string, _ SharedTaskScope) bool { return k == metaKey })
		}
		stopMetaLoop()
		reusedMeta, ensureErr := store.Ensure(context.Background(), metaReq, ContentSource{ContentURL: content.url()})
		if ensureErr != nil {
			rt.Fatalf("cached Meta Ensure: %v", ensureErr)
		}
		if reusedMeta.WorkspacePath != metaRec.WorkspacePath {
			rt.Fatalf("reused Meta workspace changed: %q vs %q", reusedMeta.WorkspacePath, metaRec.WorkspacePath)
		}
		metaLink := filepath.Join(reusedMeta.WorkspacePath, sharedTaskPlayground, taskID)
		if bucketIdx == 0 {
			gotData, readErr := os.ReadFile(filepath.Join(metaLink, "out.txt"))
			if readErr != nil || string(gotData) != payload {
				rt.Fatalf("refreshSharedTaskOnReuse did not link %s into Meta: data=%q err=%v", taskID, string(gotData), readErr)
			}
		} else {
			if _, statErr := os.Lstat(metaLink); !errors.Is(statErr, os.ErrNotExist) {
				rt.Fatalf("Meta leaked task %s from %s (statErr=%v)", taskID, b.label, statErr)
			}
		}
		stopMetaLoop()
	})
}
