package ux

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
)

func TestArchiveReadOnlyPastSessionsAndRedaction(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	workDir := t.TempDir()

	// Seed a real read-only Claude past session with secret payloads inside tool input and text.
	claudeDir := filepath.Join(home, ".claude", "projects", "-tmp-demo")
	if err := os.MkdirAll(claudeDir, 0700); err != nil {
		t.Fatalf("mkdir claude dir: %v", err)
	}
	secretToken := "sk-live-secret9876543210abcdef"
	sessionPath := filepath.Join(claudeDir, "sess-1111.jsonl")
	jsonl := strings.Join([]string{
		fmt.Sprintf(`{"type":"user","cwd":%q,"sessionId":"sess-1111","timestamp":"2026-12-25T10:00:00Z","message":{"role":"user","content":"Deploy with Bearer %s"}}`, workDir, secretToken),
		fmt.Sprintf(`{"type":"assistant","cwd":%q,"sessionId":"sess-1111","timestamp":"2026-12-25T10:00:05Z","message":{"role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"curl -H Authorization","password":"super-secret-password","api_token":"tok-999999999999"}},{"type":"text","text":"Finished deployment with token %s"}]}}`, workDir, secretToken),
	}, "\n") + "\n"
	if err := os.WriteFile(sessionPath, []byte(jsonl), 0600); err != nil {
		t.Fatalf("write claude session: %v", err)
	}

	// Plant a symlink inside .claude/projects that MUST be skipped cleanly (O_NOFOLLOW).
	if runtime.GOOS != "windows" {
		_ = os.Symlink(sessionPath, filepath.Join(claudeDir, "symlink-escape.jsonl"))
	}

	eng := transcript.NewEngine(transcript.EngineOptions{
		HomeDir:  home,
		StateDir: stateDir,
	})
	store := NewArchiveStore(ArchiveStoreOptions{
		StateDir:   stateDir,
		HomeDir:    home,
		Transcript: eng,
	})

	// Explicitly archive an internal tab.
	archived, err := store.Archive(ArchiveCreateInput{
		Address: "t1",
		Name:    "Build run",
		Title:   "Run tests with Bearer " + secretToken,
		Preview: "token=" + secretToken,
		Agent:   "claude",
		Cwd:     workDir,
	})
	if err != nil {
		t.Fatalf("Archive failed: %v", err)
	}
	if strings.Contains(archived.Title, secretToken) || strings.Contains(archived.Preview, secretToken) {
		t.Fatalf("expected archive metadata to redact secrets, got %+v", archived)
	}

	// List merges internal archive + read-only external past session (and skips symlink).
	items := store.List(context.Background())
	var pastID string
	pastCount := 0
	for _, it := range items {
		if it.Source == "past_session" {
			pastCount++
			pastID = it.ID
			if !it.ReadOnly {
				t.Fatalf("past session must be ReadOnly=true: %+v", it)
			}
			if strings.Contains(it.Preview, secretToken) || strings.Contains(it.Title, secretToken) {
				t.Fatalf("past session preview leaked secret: %+v", it)
			}
		}
	}
	if pastCount != 1 || pastID == "" {
		t.Fatalf("expected exactly 1 real past session (symlink skipped), got %d (items=%+v)", pastCount, items)
	}

	// Zero-terminal conversation preview MUST redact both text and nested tool.input fields.
	page, err := store.ReadConversation(context.Background(), pastID, nil, 60, "/herdr-core/image")
	if err != nil || !page.Supported || len(page.Items) == 0 {
		t.Fatalf("ReadConversation failed: err=%v page=%+v", err, page)
	}
	for _, item := range page.Items {
		if strings.Contains(item.Text, secretToken) {
			t.Fatalf("conversation preview leaked secret in text: %q", item.Text)
		}
		if item.Tool != nil && item.Tool.Input != nil {
			if pw, _ := item.Tool.Input["password"].(string); strings.Contains(pw, "super-secret-password") {
				t.Fatalf("conversation preview leaked tool password: %+v", item.Tool.Input)
			}
			if tok, _ := item.Tool.Input["api_token"].(string); strings.Contains(tok, "tok-999999999999") {
				t.Fatalf("conversation preview leaked tool api_token: %+v", item.Tool.Input)
			}
		}
	}

	// Owner Decision #3: DELETE on external past session MUST be rejected and NEVER touch disk file!
	if err := store.Delete(pastID); !errors.Is(err, ErrExternalSessionReadOnly) {
		t.Fatalf("expected ErrExternalSessionReadOnly deleting past session, got %v", err)
	}
	if _, err := os.Stat(sessionPath); err != nil {
		t.Fatalf("external past session file was deleted or modified: %v", err)
	}

	// DELETE on internal archive record succeeds cleanly.
	if err := store.Delete(archived.ID); err != nil {
		t.Fatalf("delete internal archive failed: %v", err)
	}
	if _, exists := store.Get(context.Background(), archived.ID); exists {
		t.Fatal("expected deleted internal archive record to be removed")
	}

	// ValidateReopenCwd safety checks.
	if _, err := ValidateReopenCwd(workDir); err != nil {
		t.Fatalf("expected valid workDir to pass: %v", err)
	}
	if _, err := ValidateReopenCwd("relative/path"); err == nil {
		t.Fatal("expected relative path to fail ValidateReopenCwd")
	}
	if _, err := ValidateReopenCwd(sessionPath); err == nil {
		t.Fatal("expected regular file path to fail ValidateReopenCwd")
	}
}

func TestShadowCheckpointsZeroMainIndexTouchUndoAndBranch(t *testing.T) {
	repo := initTestGitRepo(t)
	stateDir := t.TempDir()

	mainIndexPath := filepath.Join(repo, ".git", "index")
	mainHeadPath := filepath.Join(repo, ".git", "HEAD")
	indexBefore, err := os.ReadFile(mainIndexPath)
	if err != nil {
		t.Fatalf("read main .git/index: %v", err)
	}
	headBefore, err := os.ReadFile(mainHeadPath)
	if err != nil {
		t.Fatalf("read main .git/HEAD: %v", err)
	}
	objBefore := mainGitObjectIDs(t, repo)

	// Write a >8 MiB file to verify hard bound skips it cleanly.
	bigFile := filepath.Join(repo, "huge.bin")
	if err := os.WriteFile(bigFile, make([]byte, MaxCheckpointFileBytes+1024), 0600); err != nil {
		t.Fatalf("write big file: %v", err)
	}

	coord := NewRewindCoordinator(stateDir, nil, nil)
	ctx := context.Background()

	// Create checkpoint 1 at initial state.
	cp1, err := coord.Checkpoints().CreateCheckpoint(ctx, repo, "t1", "msg-1", "initial", false)
	if err != nil {
		t.Fatalf("CreateCheckpoint 1: %v", err)
	}
	if cp1.SkippedLargeFiles != 1 {
		t.Fatalf("expected 1 skipped large file (>8 MiB), got %d", cp1.SkippedLargeFiles)
	}

	// Modify tracked file and add an untracked file.
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), []byte("line1\nline2-modified\nline3-added\n"), 0600); err != nil {
		t.Fatalf("modify app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "extra.txt"), []byte("new untracked file\n"), 0600); err != nil {
		t.Fatalf("write extra.txt: %v", err)
	}

	// Preview diff against msg-1.
	preview, err := coord.Preview(ctx, repo, "t1", "msg-1")
	if err != nil {
		t.Fatalf("Preview failed: %v", err)
	}
	if preview.AffectedFiles < 2 {
		t.Fatalf("expected >= 2 affected files in preview, got %+v", preview)
	}

	// Execute rewind (mode=both): MUST create mandatory undo "before" checkpoint prior to restoring.
	res, err := coord.Execute(ctx, RewindRequest{
		Address:   "t1",
		MessageID: "msg-1",
		Mode:      RewindModeBoth,
		RepoRoot:  repo,
	})
	if err != nil {
		t.Fatalf("Execute rewind failed: %v", err)
	}
	if res.UndoCheckpointID == "" || !res.CodeRestored || !res.ConversationCut {
		t.Fatalf("unexpected rewind result: %+v", res)
	}

	// Working tree must match msg-1 again (app.txt restored, extra.txt removed).
	gotApp, err := os.ReadFile(filepath.Join(repo, "app.txt"))
	if err != nil || string(gotApp) != "line1\n" {
		t.Fatalf("expected app.txt restored to line1, got %q (err=%v)", string(gotApp), err)
	}
	if _, err := os.Stat(filepath.Join(repo, "extra.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected extra.txt removed on rewind, stat err=%v", err)
	}

	// Verify undo checkpoint restores the exact pre-rewind state!
	if _, err := coord.Execute(ctx, RewindRequest{
		Address:   "t1",
		MessageID: res.UndoCheckpointID,
		Mode:      RewindModeCode,
		RepoRoot:  repo,
	}); err != nil {
		t.Fatalf("undo rewind failed: %v", err)
	}
	undoneApp, err := os.ReadFile(filepath.Join(repo, "app.txt"))
	if err != nil || !strings.Contains(string(undoneApp), "line2-modified") {
		t.Fatalf("expected undo checkpoint to restore modified content, got %q", string(undoneApp))
	}

	// ZERO writes to main repo .git/index, .git/HEAD, or .git/objects!
	indexAfter, _ := os.ReadFile(mainIndexPath)
	headAfter, _ := os.ReadFile(mainHeadPath)
	objAfter := mainGitObjectIDs(t, repo)
	if !bytes.Equal(indexBefore, indexAfter) {
		t.Fatal("shadow checkpoint mutated main repo .git/index")
	}
	if !bytes.Equal(headBefore, headAfter) {
		t.Fatal("shadow checkpoint mutated main repo .git/HEAD")
	}
	if objAfter != objBefore {
		t.Fatalf("shadow checkpoint changed main Git objects: before=%q after=%q", objBefore, objAfter)
	}

	// Non-destructive branch test (after vs before + secret redaction).
	items := []transcript.Item{
		{ID: "m1", Kind: transcript.KindUser, Text: "Start refactor with sk-live-secret9876543210abcdef"},
		{ID: "m2", Kind: transcript.KindAssistant, Text: "Refactored parser"},
		{ID: "m3", Kind: transcript.KindUser, Text: "Add benchmarks"},
	}
	planBefore, err := BuildBranchPlan(BranchRequest{
		Address:   "t1",
		MessageID: "m2",
		Mode:      BranchModeBefore,
		Cwd:       repo,
		Items:     items,
	}, time.Now())
	if err != nil || planBefore.SeedItemCount != 1 {
		t.Fatalf("expected SeedItemCount=1 for mode=before, got %+v err=%v", planBefore, err)
	}
	if strings.Contains(planBefore.ContextSummary, "sk-live-secret") {
		t.Fatalf("branch summary leaked secret: %q", planBefore.ContextSummary)
	}
	planAfter, err := BuildBranchPlan(BranchRequest{
		Address:   "t1",
		MessageID: "m2",
		Mode:      BranchModeAfter,
		Cwd:       repo,
		Items:     items,
	}, time.Now())
	if err != nil || planAfter.SeedItemCount != 2 {
		t.Fatalf("expected SeedItemCount=2 for mode=after, got %+v err=%v", planAfter, err)
	}
}

func TestReliableSubmitAndPromptVerification(t *testing.T) {
	if got := ComposerDraft("> Ask anything..."); got != "" {
		t.Fatalf("expected placeholder to be ignored, got %q", got)
	}
	if got := ComposerDraft("\u276f stale unfinished draft"); got != "stale unfinished draft" {
		t.Fatalf("expected real draft extracted, got %q", got)
	}
	if !ShouldTypeCharByChar("/compact") || ShouldTypeCharByChar("normal prompt") {
		t.Fatal("ShouldTypeCharByChar mismatch")
	}

	var sentKeys [][]string
	reads := 0
	res, err := EnsureSubmitted(context.Background(), "/compact", SubmitObserver{
		ReadScreen: func(_ context.Context) (string, uint64, error) {
			reads++
			switch reads {
			case 1:
				return "\u276f old draft", 1, nil
			case 2:
				// Still stuck after attempt 1 -> triggers retry Enter.
				return "\u276f /compact", 1, nil
			default:
				// Turn advanced on attempt 2 -> confirmed landed.
				return "\u276f Ask anything...", 2, nil
			}
		},
		SendKeys: func(_ context.Context, keys []string) error {
			cp := append([]string(nil), keys...)
			sentKeys = append(sentKeys, cp)
			return nil
		},
		Sleep: func(_ context.Context, _ time.Duration) error { return nil },
	}, SubmitOptions{
		ObserveDelay:    10 * time.Millisecond,
		MaxRetries:      3,
		ClearStaleDraft: true,
	})
	if err != nil || !res.Submitted || !res.ClearedDraft || !res.UsedCharByChar || res.Attempts != 2 {
		t.Fatalf("unexpected submit result: %+v err=%v", res, err)
	}
	if len(sentKeys) < 3 || sentKeys[0][0] != "ctrl+u" {
		t.Fatalf("expected ctrl+u draft clear + char-by-char keys + retry enter, got %+v", sentKeys)
	}

	// Structured prompt parser + omp approval + IsSameAsk double-check.
	ompScreen := "OMP approval required\nTool: bash(git status)\nDo you want to allow this action?\n\u276f 1. Allow once\n  2. Deny\n"
	p1 := ParsePrompt(ompScreen)
	if p1 == nil || p1.Kind != "approval" || p1.Source != "omp" || len(p1.Options) != 2 {
		t.Fatalf("unexpected parsed omp prompt: %+v", p1)
	}
	p2 := ParsePrompt(ompScreen)
	if !IsSameAsk(p1, p2) {
		t.Fatal("expected identical prompts to pass IsSameAsk")
	}
	changed := ParsePrompt("OMP approval required\nTool: bash(rm -rf /tmp/x)\nDo you want to allow this action?\n\u276f 1. Allow once\n  2. Deny\n")
	if IsSameAsk(p1, changed) {
		t.Fatal("expected different tool prompt to fail IsSameAsk")
	}
}

func TestSearchLRU256RedactionMutesSchedulersModelsAndRecap(t *testing.T) {
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 25, 14, 0, 0, 0, time.UTC)
	clock := func() time.Time { return now }

	// 1. ChatTextIndex LRU 256 single-entry eviction + NFD accent folding + 90-char snippet + redaction.
	idx := NewChatTextIndex(MaxIndexedSessions, clock)
	for i := 0; i < 260; i++ {
		idx.Upsert(IndexedSession{
			SessionKey: fmt.Sprintf("pane-%d", i),
			Address:    fmt.Sprintf("t%d", i),
			Title:      fmt.Sprintf("Session %d", i),
			Docs: []SearchDocument{
				{
					MessageID: "m1",
					RawText:   fmt.Sprintf("Inspect Caf\u00e9 deployment %d with token sk-live-secret9876543210abcdef in long context padding %s", i, strings.Repeat("word ", 25)),
				},
			},
		})
	}
	if idx.Len() != 256 {
		t.Fatalf("expected LRU len=256, got %d", idx.Len())
	}
	if idx.Has("pane-0") || !idx.Has("pane-259") {
		t.Fatal("expected single-entry LRU eviction to evict pane-0 and retain pane-259")
	}
	hits := idx.Search("cafe deployment 259", 10)
	if len(hits) != 1 || hits[0].Address != "t259" {
		t.Fatalf("expected NFD accent-folded search hit for t259, got %+v", hits)
	}
	if len([]rune(hits[0].Snippet)) > SnippetMaxRunes {
		t.Fatalf("snippet exceeded %d runes: len=%d", SnippetMaxRunes, len([]rune(hits[0].Snippet)))
	}
	if strings.Contains(hits[0].Snippet, "sk-live-secret") {
		t.Fatalf("search snippet leaked secret: %q", hits[0].Snippet)
	}

	// 2. Mutes & Pins atomic persistence.
	mp := NewMutesPinsStore(stateDir, clock)
	if _, err := mp.SetMute(MutesUpdateRequest{Address: "t1", Muted: true}); err != nil {
		t.Fatalf("SetMute: %v", err)
	}
	if _, err := mp.SetMute(MutesUpdateRequest{Workspace: "ws-quiet", Muted: true}); err != nil {
		t.Fatalf("SetMute workspace: %v", err)
	}
	if _, err := mp.SetPin(PinsUpdateRequest{Address: "t2", Pinned: true}); err != nil {
		t.Fatalf("SetPin: %v", err)
	}
	if !mp.IsMuted("t1", "") || !mp.IsMuted("t9", "ws-quiet") || !mp.IsPinned("t2") {
		t.Fatal("unexpected mute/pin state")
	}

	// 3. SchedulerStore: 3s blocked recheck (never answers approval prompt) + quota auto-resume (reset_at + 30s & 60s anti-bounce).
	sched := NewSchedulerStore(stateDir, clock)
	ss, err := sched.PutScheduledSend("", "t1", "run tests", now)
	if err != nil {
		t.Fatalf("PutScheduledSend: %v", err)
	}
	dispatchedCount := 0
	termState := herdrcore.StatusBlocked
	sched.TickScheduledSends(context.Background(), func(_ context.Context, _ string) (string, bool) {
		return termState, true
	}, func(_ context.Context, _, _ string) error {
		dispatchedCount++
		return nil
	})
	if dispatchedCount != 0 {
		t.Fatal("scheduled send MUST NEVER dispatch while terminal is blocked")
	}
	list := sched.ListScheduledSends("t1")
	if len(list) != 1 || list[0].Status != "deferred_blocked" {
		t.Fatalf("expected deferred_blocked after blocked tick, got %+v", list)
	}
	// 2 seconds later: still inside 3s recheck window.
	now = now.Add(2 * time.Second)
	termState = herdrcore.StatusIdle
	sched.TickScheduledSends(context.Background(), func(_ context.Context, _ string) (string, bool) {
		return termState, true
	}, func(_ context.Context, _, _ string) error {
		dispatchedCount++
		return nil
	})
	if dispatchedCount != 0 {
		t.Fatal("expected 3s recheck interval before next dispatch attempt")
	}
	// +1s (3s total): now idle -> dispatches cleanly.
	now = now.Add(1 * time.Second)
	sched.TickScheduledSends(context.Background(), func(_ context.Context, _ string) (string, bool) {
		return termState, true
	}, func(_ context.Context, _, _ string) error {
		dispatchedCount++
		return nil
	})
	if dispatchedCount != 1 || ss.ID == "" {
		t.Fatalf("expected scheduled send to dispatch once idle after 3s, count=%d", dispatchedCount)
	}

	// Quota auto-resume: reset_at + 30s + 60s anti-bounce guard.
	resetAt := now.Add(1 * time.Minute)
	resEntry, err := sched.ScheduleResume("t3", "continue", resetAt.Format(time.RFC3339), "5h", 0)
	if err != nil {
		t.Fatalf("ScheduleResume: %v", err)
	}
	if resEntry.ResumeAt != resetAt.Add(30*time.Second).Format(time.RFC3339) {
		t.Fatalf("expected resume_at = reset_at + 30s, got %s", resEntry.ResumeAt)
	}
	resumedCount := 0
	now = resetAt.Add(20 * time.Second)
	sched.TickScheduledResumes(context.Background(), func(_ context.Context, _, _ string) error {
		resumedCount++
		return nil
	})
	if resumedCount != 0 {
		t.Fatal("expected resume not to fire before reset_at + 30s")
	}
	now = resetAt.Add(31 * time.Second)
	sched.TickScheduledResumes(context.Background(), func(_ context.Context, _, _ string) error {
		resumedCount++
		return nil
	})
	if resumedCount != 1 {
		t.Fatalf("expected resume to fire once after reset_at + 30s, got %d", resumedCount)
	}
	// Re-scheduling immediately within 60s anti-bounce must NOT bounce immediately.
	_, _ = sched.ScheduleResume("t3", "continue", now.Add(-1*time.Minute).Format(time.RFC3339), "5h", 0)
	sched.TickScheduledResumes(context.Background(), func(_ context.Context, _, _ string) error {
		resumedCount++
		return nil
	})
	if resumedCount != 1 {
		t.Fatalf("expected 60s anti-bounce guard to suppress immediate second resume, got %d", resumedCount)
	}

	// 4. Models SWR + PermissionMode.
	fetchCount := 0
	catalog := NewModelCatalog(clock, func(agent, _ string) []ModelOption {
		fetchCount++
		return defaultAgentModels(agent, "")
	})
	m1 := catalog.List("claude", "", true)
	m2 := catalog.List("claude", "", true)
	if m1.Cached || !m2.Cached || fetchCount != 1 || len(m1.Models) == 0 {
		t.Fatalf("unexpected model catalog SWR behavior: m1=%+v m2=%+v fetches=%d", m1, m2, fetchCount)
	}
	permStore := NewPermissionModeStore(stateDir, clock)
	if _, err := permStore.Set("t1", PermissionModeAuto); err != nil {
		t.Fatalf("Set permission mode: %v", err)
	}
	if mode, ok := permStore.Get("t1"); !ok || mode != PermissionModeAuto {
		t.Fatalf("expected PermissionModeAuto, got %q ok=%v", mode, ok)
	}

	// 5. Recap, singleflight Replies & Grounded Turn Naming.
	var builderCalls atomic.Int32
	gate := make(chan struct{})
	rr := NewRecapRepliesService(clock, func(_ context.Context, _ RepliesInput) []string {
		builderCalls.Add(1)
		<-gate
		return []string{"Ship it with sk-live-secret9876543210abcdef", "Run tests"}
	})
	recapShort := rr.BuildRecap(RecapInput{Address: "t1", AwaySeconds: 60})
	if recapShort.Eligible {
		t.Fatal("expected away < 5m to be ineligible for automatic recap")
	}
	recapLong := rr.BuildRecap(RecapInput{
		Address:     "t1",
		StatusState: "blocked",
		StatusMsg:   "Approve with Bearer sk-live-secret9876543210abcdef",
		AwaySeconds: 600,
	})
	if !recapLong.Eligible || strings.Contains(recapLong.Summary, "sk-live-secret") {
		t.Fatalf("unexpected recapLong: %+v", recapLong)
	}

	var wg sync.WaitGroup
	results := make([]RepliesResult, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			results[slot] = rr.SuggestReplies(context.Background(), RepliesInput{Address: "t1", Turn: 7})
		}(i)
	}
	time.Sleep(25 * time.Millisecond)
	close(gate)
	wg.Wait()
	if builderCalls.Load() != 1 {
		t.Fatalf("expected singleflight dedup (1 builder call), got %d", builderCalls.Load())
	}
	for _, r := range results {
		for _, text := range r.Replies {
			if strings.Contains(text, "sk-live-secret") {
				t.Fatalf("quick reply leaked secret: %q", text)
			}
		}
	}

	name := GroundTurnName([]string{"Fix shadow checkpoint diff preview", "ok", "\u7ee7\u7eed", "yes"}, "fallback")
	if !strings.Contains(name, "Fix shadow checkpoint diff preview") {
		t.Fatalf("expected filler messages filtered, got %q", name)
	}
	if IsNameGrounded("Quantum blockchain toaster", "Fix shadow checkpoint diff preview") {
		t.Fatal("expected ungrounded hallucinated title to fail grounding check")
	}
}

// TestInvariantI5LandedZeroGitObjectWrites proves Invariant I5 (PM-481/PM-408):
// Landed detection across merged, squashed, and conflicting branches MUST write
// strictly 0 new objects into .git/objects.
func TestInvariantI5LandedZeroGitObjectWrites(t *testing.T) {
	repo := initTestGitRepo(t)
	stateDir := t.TempDir()

	// Branch 1: merged directly into main.
	runGit(t, repo, "checkout", "-b", "feat/merged")
	mustWriteFile(t, filepath.Join(repo, "merged.txt"), "merged content\n")
	runGit(t, repo, "add", "merged.txt")
	runGit(t, repo, "commit", "-m", "feat: merged file")
	runGit(t, repo, "checkout", "main")
	runGit(t, repo, "merge", "--no-ff", "feat/merged", "-m", "merge feat/merged")

	// Branch 2: squash-landed onto main (distinct commit OID, identical resulting change).
	runGit(t, repo, "checkout", "-b", "feat/squashed")
	mustWriteFile(t, filepath.Join(repo, "squashed.txt"), "squash line 1\nsquash line 2\n")
	runGit(t, repo, "add", "squashed.txt")
	runGit(t, repo, "commit", "-m", "wip 1")
	mustWriteFile(t, filepath.Join(repo, "squashed.txt"), "squash line 1\nsquash line 2\nsquash line 3\n")
	runGit(t, repo, "add", "squashed.txt")
	runGit(t, repo, "commit", "-m", "wip 2")
	runGit(t, repo, "checkout", "main")
	runGit(t, repo, "merge", "--squash", "feat/squashed")
	runGit(t, repo, "commit", "-m", "feat: squashed commit")

	// Branch 3: conflicting / diverged branch on app.txt.
	runGit(t, repo, "checkout", "-b", "feat/conflict")
	mustWriteFile(t, filepath.Join(repo, "app.txt"), "branch-conflict-version\n")
	runGit(t, repo, "add", "app.txt")
	runGit(t, repo, "commit", "-m", "feat: conflict branch")
	runGit(t, repo, "checkout", "main")
	mustWriteFile(t, filepath.Join(repo, "app.txt"), "main-conflict-version\n")
	runGit(t, repo, "add", "app.txt")
	runGit(t, repo, "commit", "-m", "main: divergent edit")

	// Also pack refs so direct packed-refs resolution is exercised!
	runGit(t, repo, "pack-refs", "--all")

	objBefore := mainGitObjectIDs(t, repo)

	detector := NewLandedDetector(stateDir, nil)
	ctx := context.Background()

	rMerged, err := detector.Check(ctx, repo, "feat/merged", "main")
	if err != nil || !rMerged.Landed || rMerged.Status != "merged" {
		t.Fatalf("expected feat/merged landed=true status=merged, got %+v err=%v", rMerged, err)
	}

	rSquashed, err := detector.Check(ctx, repo, "feat/squashed", "main")
	if err != nil || !rSquashed.Landed || rSquashed.Status != "squashed" {
		t.Fatalf("expected feat/squashed landed=true status=squashed, got %+v err=%v", rSquashed, err)
	}

	rConflict, err := detector.Check(ctx, repo, "feat/conflict", "main")
	if err != nil || rConflict.Landed || rConflict.Status != "diverged" || len(rConflict.ConflictFiles) == 0 {
		t.Fatalf("expected feat/conflict landed=false status=diverged with conflict_files, got %+v err=%v", rConflict, err)
	}

	objAfter := mainGitObjectIDs(t, repo)
	if objAfter != objBefore {
		t.Fatalf("Invariant I5 violated: Landed detection changed main Git objects: before=%q after=%q", objBefore, objAfter)
	}

	// Verify atomic 0600 cache hit on reload.
	cacheFile := filepath.Join(stateDir, "landed-commits.json")
	if runtime.GOOS != "windows" {
		info, err := os.Stat(cacheFile)
		if err != nil {
			t.Fatalf("expected landed-commits.json to exist: %v", err)
		}
		if info.Mode().Perm() != 0600 {
			t.Fatalf("expected 0600 permissions on landed-commits.json, got %o", info.Mode().Perm())
		}
	}
	reloaded := NewLandedDetector(stateDir, nil)
	rCached, err := reloaded.Check(ctx, repo, "feat/conflict", "main")
	if err != nil || !rCached.Cached || rCached.Status != "diverged" {
		t.Fatalf("expected cached conflict result on reload, got %+v err=%v", rCached, err)
	}
}

func TestArchiveReopenCommandInjectionAdversarial(t *testing.T) {
	home := t.TempDir()
	stateDir := t.TempDir()
	workDir := t.TempDir()
	store := NewArchiveStore(ArchiveStoreOptions{
		StateDir: stateDir,
		HomeDir:  home,
	})

	payloads := []string{
		"x;touch /tmp/pwn",
		"$(id)",
		"`id`",
		"sess-1\nwhoami",
		"sess-1\rwhoami",
		"../escape",
		"a'b;id",
		"with space",
	}
	for _, payload := range payloads {
		if IsValidSafeSessionID(payload) {
			t.Fatalf("IsValidSafeSessionID accepted malicious payload %q", payload)
		}
		if argv, ok := BuildResumeArgv("claude", payload); ok || len(argv) != 0 {
			t.Fatalf("BuildResumeArgv accepted malicious payload %q: %v", payload, argv)
		}
		if _, err := store.Archive(ArchiveCreateInput{
			Address:   "t1",
			Agent:     "claude",
			SessionID: payload,
			Cwd:       workDir,
		}); !errors.Is(err, ErrUnsafeResumeSpec) {
			t.Fatalf("Archive expected ErrUnsafeResumeSpec for session_id %q, got %v", payload, err)
		}
		if _, err := store.Archive(ArchiveCreateInput{
			Address:   "t1",
			Agent:     "claude",
			ResumeCmd: "claude --resume " + payload,
			Cwd:       workDir,
		}); !errors.Is(err, ErrUnsafeResumeSpec) {
			t.Fatalf("Archive expected ErrUnsafeResumeSpec for resume_cmd %q, got %v", payload, err)
		}
		if _, err := ResolveReopenArgv(ArchiveEntry{
			Agent:     "claude",
			SessionID: payload,
		}); !errors.Is(err, ErrUnsafeResumeSpec) {
			t.Fatalf("ResolveReopenArgv expected ErrUnsafeResumeSpec for %q, got %v", payload, err)
		}
	}

	// Valid session ID produces exact argv and POSIX single-quoted command string.
	validID := "sess_2026-01:abc/def@host"
	if !IsValidSafeSessionID(validID) {
		t.Fatalf("expected %q to be accepted as safe session ID", validID)
	}
	argv, err := ResolveReopenArgv(ArchiveEntry{Agent: "claude", SessionID: validID})
	if err != nil || len(argv) != 3 || argv[0] != "claude" || argv[1] != "--resume" || argv[2] != validID {
		t.Fatalf("unexpected ResolveReopenArgv result: argv=%v err=%v", argv, err)
	}
	formatted := FormatSafeResumeCommand(argv)
	if formatted != "claude --resume 'sess_2026-01:abc/def@host'" {
		t.Fatalf("unexpected FormatSafeResumeCommand: %q", formatted)
	}

	// Discovered past session with injected sessionId MUST strip unsafe sessionId & resumeCmd.
	claudeDir := filepath.Join(home, ".claude", "projects", "-tmp-inject")
	if err := os.MkdirAll(claudeDir, 0700); err != nil {
		t.Fatal(err)
	}
	badJSONL := fmt.Sprintf(`{"type":"user","cwd":%q,"sessionId":"x;touch /tmp/pwn","timestamp":"2026-12-25T10:00:00Z","message":{"role":"user","content":"hello"}}`, workDir) + "\n"
	if err := os.WriteFile(filepath.Join(claudeDir, "evil.jsonl"), []byte(badJSONL), 0600); err != nil {
		t.Fatal(err)
	}
	entries := store.List(context.Background())
	found := false
	for _, entry := range entries {
		if entry.Source == "past_session" {
			found = true
			if entry.SessionID != "" || entry.ResumeCmd != "" {
				t.Fatalf("expected unsafe discovered sessionId/resumeCmd to be cleared, got %+v", entry)
			}
		}
	}
	if !found {
		t.Fatal("expected discovered past session entry")
	}
}

func initTestGitRepo(t *testing.T) string {
	t.Helper()
	repo := t.TempDir()
	runGit(t, repo, "init", "-b", "main")
	runGit(t, repo, "config", "user.name", "Test User")
	runGit(t, repo, "config", "user.email", "test@example.com")
	mustWriteFile(t, filepath.Join(repo, "app.txt"), "line1\n")
	runGit(t, repo, "add", "app.txt")
	runGit(t, repo, "commit", "-m", "initial commit")
	return repo
}

func runGit(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %s failed: %v: %s", strings.Join(args, " "), err, string(out))
	}
}

func mustWriteFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
}

// Git enumerates sorted object IDs, including unreachable objects, independent
// of transient maintenance locks and how loose objects are packed.
func mainGitObjectIDs(t *testing.T, repo string) string {
	t.Helper()
	cmd := exec.Command("git", "cat-file", "--batch-all-objects", "--batch-check=%(objectname)")
	cmd.Dir = repo
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("list main Git objects: %v", err)
	}
	if len(out) == 0 {
		t.Fatal("expected objects in the committed test repository")
	}
	return string(out)
}
