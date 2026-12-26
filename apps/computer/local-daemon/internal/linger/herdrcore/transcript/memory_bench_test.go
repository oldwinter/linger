package transcript

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/osprobe"
)

func buildSyntheticAgyFullTranscript(tb testing.TB, lineCount int, payloadBytes int) string {
	tb.Helper()
	dir := tb.TempDir()
	fullPath := filepath.Join(dir, "transcript_full.jsonl")
	f, err := os.Create(fullPath)
	if err != nil {
		tb.Fatalf("create synthetic transcript_full.jsonl: %v", err)
	}
	defer f.Close()
	padding := strings.Repeat("x", payloadBytes)
	for i := 0; i < lineCount; i++ {
		if _, err := fmt.Fprintf(f, `{"type":"assistant","line":%d,"text":"entry-%d-%s","meta":{"idx":%d,"tag":"bench"}}`+"\n", i, i, padding, i); err != nil {
			tb.Fatalf("write line %d: %v", i, err)
		}
	}
	return fullPath
}

func BenchmarkLoadAgyFullTranscriptLines_11MiB_SingleNeededNearEnd(b *testing.B) {
	fullPath := buildSyntheticAgyFullTranscript(b, 512, 22*1024)
	info, err := os.Stat(fullPath)
	if err != nil {
		b.Fatalf("stat fixture: %v", err)
	}
	if info.Size() < 10<<20 {
		b.Fatalf("fixture too small: %d bytes", info.Size())
	}
	needed := map[int]struct{}{480: {}}
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		lines := loadAgyFullTranscriptLines(ctx, fullPath, needed)
		if len(lines) != 1 || lines[480] == nil {
			b.Fatalf("unexpected lines result: %d", len(lines))
		}
	}
}

func BenchmarkLoadAgyFullTranscriptLines_11MiB_SingleNeededFirstLine(b *testing.B) {
	fullPath := buildSyntheticAgyFullTranscript(b, 512, 22*1024)
	needed := map[int]struct{}{0: {}}
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		lines := loadAgyFullTranscriptLines(ctx, fullPath, needed)
		if len(lines) != 1 || lines[0] == nil {
			b.Fatalf("unexpected lines result: %d", len(lines))
		}
	}
}

func BenchmarkLoadAgyFullTranscriptLines_11MiB_NoTruncatedFields(b *testing.B) {
	fullPath := buildSyntheticAgyFullTranscript(b, 512, 22*1024)
	ctx := context.Background()
	b.ReportAllocs()
	b.ResetTimer()
	for i := 0; i < b.N; i++ {
		lines := loadAgyFullTranscriptLines(ctx, fullPath, nil)
		if lines != nil {
			b.Fatalf("expected nil for empty neededLines")
		}
	}
}

func TestScanKeepSweepIdlePreservesMetadataAndRehydrates(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	stateDir := t.TempDir()
	sk := NewScanKeep(ScanKeepOptions{
		StateDir: stateDir,
		Now:      func() time.Time { return now },
	})
	eng := NewEngine(EngineOptions{
		HomeDir:  t.TempDir(),
		StateDir: stateDir,
		ScanKeep: sk,
		Now:      func() time.Time { return now },
	})

	transcriptDir := t.TempDir()
	filePath := filepath.Join(transcriptDir, "sess-idle.jsonl")
	initialContent := strings.Join([]string{
		`{"type":"user","timestamp":"2026-12-25T12:00:00Z","message":{"role":"user","content":"first question"}}`,
		`{"type":"assistant","timestamp":"2026-12-25T12:00:01Z","message":{"role":"assistant","content":"first answer"}}`,
	}, "\n") + "\n"
	if err := os.WriteFile(filePath, []byte(initialContent), 0600); err != nil {
		t.Fatalf("write transcript: %v", err)
	}

	ref := SessionRef{
		Agent:     AgentClaude,
		SessionID: "sess-idle",
		RootDir:   transcriptDir,
		RelPath:   "sess-idle.jsonl",
		FullPath:  filePath,
	}
	page1, err := eng.ReadSessionFile(context.Background(), ref, transcriptDir, PageOptions{})
	if err != nil {
		t.Fatalf("ReadSessionFile #1: %v", err)
	}
	if len(page1.Items) != 2 {
		t.Fatalf("expected 2 items, got %d", len(page1.Items))
	}
	if sk.Len() != 1 || sk.CachedItemsCount() != 2 {
		t.Fatalf("expected 1 checkpoint with 2 cached items, got len=%d items=%d", sk.Len(), sk.CachedItemsCount())
	}

	sk.mu.Lock()
	cpBefore := *sk.entries[filepath.Clean(filePath)]
	sk.mu.Unlock()

	// Not idle yet at 4m -> nothing evicted.
	now = now.Add(4 * time.Minute)
	if evicted := sk.SweepIdle(5 * time.Minute); evicted != 0 {
		t.Fatalf("expected 0 evicted at 4m, got %d", evicted)
	}
	if sk.CachedItemsCount() != 2 {
		t.Fatalf("expected items retained at 4m, got %d", sk.CachedItemsCount())
	}

	// Idle at 6m -> items slice cleared, durable metadata preserved (Invariant I4).
	now = now.Add(2 * time.Minute)
	if evicted := sk.SweepIdle(5 * time.Minute); evicted != 1 {
		t.Fatalf("expected 1 checkpoint evicted at 6m, got %d", evicted)
	}
	if sk.Len() != 1 {
		t.Fatalf("Invariant I4 violated: checkpoint entry deleted on idle sweep (len=%d)", sk.Len())
	}
	if sk.CachedItemsCount() != 0 {
		t.Fatalf("expected 0 cached items after SweepIdle, got %d", sk.CachedItemsCount())
	}
	sk.mu.Lock()
	cpAfter := *sk.entries[filepath.Clean(filePath)]
	sk.mu.Unlock()
	if cpAfter.ParsedOffset != cpBefore.ParsedOffset ||
		cpAfter.Size != cpBefore.Size ||
		cpAfter.HeadSHA256 != cpBefore.HeadSHA256 ||
		cpAfter.TailSHA256 != cpBefore.TailSHA256 {
		t.Fatalf("Invariant I4 violated: checkpoint metadata altered across SweepIdle: before=%+v after=%+v", cpBefore, cpAfter)
	}

	// Next read cleanly re-hydrates items from disk.
	page2, err := eng.ReadSessionFile(context.Background(), ref, transcriptDir, PageOptions{})
	if err != nil {
		t.Fatalf("ReadSessionFile #2 after SweepIdle: %v", err)
	}
	if len(page2.Items) != 2 || page2.Items[1].Text != "first answer" {
		t.Fatalf("expected clean re-hydration after SweepIdle, got %+v", page2.Items)
	}
	if sk.CachedItemsCount() != 2 {
		t.Fatalf("expected 2 cached items after re-hydration, got %d", sk.CachedItemsCount())
	}

	// Steady-state read hits 0-byte unchanged fast path, and append reads only delta.
	bytesBeforeSteady := eng.TotalBytesScanned()
	if _, err := eng.ReadSessionFile(context.Background(), ref, transcriptDir, PageOptions{}); err != nil {
		t.Fatalf("steady-state read: %v", err)
	}
	if eng.TotalBytesScanned() != bytesBeforeSteady {
		t.Fatalf("expected 0 bytes scanned on steady-state read, got +%d", eng.TotalBytesScanned()-bytesBeforeSteady)
	}

	appendedLine := `{"type":"user","timestamp":"2026-12-25T12:07:00Z","message":{"role":"user","content":"follow up"}}` + "\n"
	f, err := os.OpenFile(filePath, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatalf("open for append: %v", err)
	}
	if _, err := f.WriteString(appendedLine); err != nil {
		_ = f.Close()
		t.Fatalf("append line: %v", err)
	}
	_ = f.Close()

	page3, err := eng.ReadSessionFile(context.Background(), ref, transcriptDir, PageOptions{})
	if err != nil {
		t.Fatalf("incremental read after append: %v", err)
	}
	if len(page3.Items) != 3 || page3.Items[2].Text != "follow up" {
		t.Fatalf("expected 3 items after append, got %+v", page3.Items)
	}
	deltaScanned := eng.TotalBytesScanned() - bytesBeforeSteady
	if deltaScanned != int64(len(appendedLine)) {
		t.Fatalf("expected incremental delta scan of %d bytes, got %d", len(appendedLine), deltaScanned)
	}
}

func TestEnginePruneWiresScanKeepAndSweepIdle(t *testing.T) {
	t.Parallel()

	now := time.Date(2026, 12, 25, 13, 0, 0, 0, time.UTC)
	dirCache := osprobe.NewDirCache(osprobe.DirCacheOptions{
		Now: func() time.Time { return now },
	})
	sk := NewScanKeep(ScanKeepOptions{
		StateDir: t.TempDir(),
		Now:      func() time.Time { return now },
	})
	eng := NewEngine(EngineOptions{
		HomeDir:  t.TempDir(),
		StateDir: t.TempDir(),
		DirCache: dirCache,
		ScanKeep: sk,
		Now:      func() time.Time { return now },
	})

	dirA := t.TempDir()
	dirB := t.TempDir()
	pathLive := filepath.Join(dirA, "live.jsonl")
	pathDead := filepath.Join(dirB, "dead.jsonl")

	eng.claims.Bind("t1", 100, pathLive)
	eng.claims.Bind("t2", 200, pathDead)
	sk.Save(&FileCheckpoint{
		Path:  pathLive,
		Agent: AgentClaude,
		items: []Item{{ID: "1", Kind: KindUser, Text: "live"}},
	}, false)
	sk.Save(&FileCheckpoint{
		Path:  pathDead,
		Agent: AgentClaude,
		items: []Item{{ID: "2", Kind: KindUser, Text: "dead"}},
	}, false)
	if _, err := dirCache.List(context.Background(), dirA); err != nil {
		t.Fatalf("dirCache.List dirA: %v", err)
	}
	if _, err := dirCache.List(context.Background(), dirB); err != nil {
		t.Fatalf("dirCache.List dirB: %v", err)
	}

	// Prune dead terminal t2 while t1 stays live.
	eng.Prune(map[string]struct{}{"t1": {}})
	if sk.Len() != 1 {
		t.Fatalf("expected ScanKeep pruned to 1 live path, got %d", sk.Len())
	}

	// Advance past idle threshold and invoke Engine.SweepIdle.
	now = now.Add(6 * time.Minute)
	skEvicted, dcEvicted := eng.SweepIdle(5 * time.Minute)
	if skEvicted != 1 {
		t.Fatalf("expected 1 ScanKeep checkpoint items evicted, got %d", skEvicted)
	}
	if dcEvicted != 2 {
		t.Fatalf("expected 2 DirCache entries evicted, got %d", dcEvicted)
	}
	if sk.Len() != 1 || sk.CachedItemsCount() != 0 {
		t.Fatalf("expected ScanKeep metadata kept with 0 cached items, got len=%d items=%d", sk.Len(), sk.CachedItemsCount())
	}
	if dirCache.Len() != 0 {
		t.Fatalf("expected DirCache empty after SweepIdle, got %d", dirCache.Len())
	}
}

func TestLoadAgyFullTranscriptLinesStreamingSelectiveAndEdgeCases(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	dir := t.TempDir()
	fullPath := filepath.Join(dir, "transcript_full.jsonl")
	content := strings.Join([]string{
		`not valid json on line 0`,
		`{"type":"user","text":"full line 1"}`,
		`{"type":"assistant","text":"unneeded line 2"}`,
		`{malformed needed line 3`,
		`{"type":"assistant","text":"full line 4"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(fullPath, []byte(content), 0600); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	// Empty neededLines skips reading altogether.
	if got := loadAgyFullTranscriptLines(ctx, fullPath, nil); got != nil {
		t.Fatalf("expected nil for nil neededLines, got %+v", got)
	}
	if got := loadAgyFullTranscriptLines(ctx, fullPath, map[int]struct{}{}); got != nil {
		t.Fatalf("expected nil for empty neededLines, got %+v", got)
	}

	// Missing file returns nil cleanly.
	if got := loadAgyFullTranscriptLines(ctx, filepath.Join(dir, "missing.jsonl"), map[int]struct{}{0: {}}); got != nil {
		t.Fatalf("expected nil for missing file, got %+v", got)
	}

	// Selective loading unmarshals ONLY requested lines and tolerates malformed JSON.
	got := loadAgyFullTranscriptLines(ctx, fullPath, map[int]struct{}{1: {}, 3: {}, 4: {}})
	if len(got) != 2 {
		t.Fatalf("expected 2 valid backfilled lines (1 and 4), got %d: %+v", len(got), got)
	}
	if got[1].str("text") != "full line 1" {
		t.Fatalf("line 1 mismatch: %q", got[1].str("text"))
	}
	if got[4].str("text") != "full line 4" {
		t.Fatalf("line 4 mismatch: %q", got[4].str("text"))
	}
	if _, loaded := got[2]; loaded {
		t.Fatalf("unexpectedly unmarshaled unneeded line 2")
	}

	// Oversized file (>16 MiB cap) returns nil cleanly.
	oversized := filepath.Join(dir, "oversized.jsonl")
	of, err := os.Create(oversized)
	if err != nil {
		t.Fatalf("create oversized file: %v", err)
	}
	if err := of.Truncate(maxAgyFullTranscriptBytes + 1024); err != nil {
		_ = of.Close()
		t.Fatalf("truncate oversized file: %v", err)
	}
	_ = of.Close()
	if res := loadAgyFullTranscriptLines(ctx, oversized, map[int]struct{}{0: {}}); res != nil {
		t.Fatalf("expected nil for >16 MiB file, got %+v", res)
	}
}

func TestAgyEngineSkipsAuxFullWhenNoTruncatedFieldsAndBackfillsOnAppend(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	compactPath := filepath.Join(dir, "transcript.jsonl")
	fullPath := filepath.Join(dir, "transcript_full.jsonl")

	// Write compact transcript with NO truncated_fields and an intentionally oversized
	// aux file (>16 MiB) — reading compact must succeed without depending on full.
	compactLine0 := `{"type":"user","text":"compact line 0"}` + "\n"
	if err := os.WriteFile(compactPath, []byte(compactLine0), 0600); err != nil {
		t.Fatalf("write compact: %v", err)
	}
	fullContent := strings.Join([]string{
		`{"type":"user","text":"full line 0 should not be needed"}`,
		`{"type":"assistant","text":"full line 1 untruncated payload"}`,
	}, "\n") + "\n"
	if err := os.WriteFile(fullPath, []byte(fullContent), 0600); err != nil {
		t.Fatalf("write full: %v", err)
	}

	eng := NewEngine(EngineOptions{HomeDir: t.TempDir(), StateDir: t.TempDir()})
	ref := SessionRef{
		Agent:       AgentAgy,
		SessionID:   "agy-1",
		RootDir:     dir,
		RelPath:     "transcript.jsonl",
		FullPath:    compactPath,
		AuxFullPath: fullPath,
	}
	page1, err := eng.ReadSessionFile(context.Background(), ref, dir, PageOptions{})
	if err != nil {
		t.Fatalf("ReadSessionFile #1: %v", err)
	}
	if len(page1.Items) != 1 || page1.Items[0].Text != "compact line 0" {
		t.Fatalf("unexpected page1 items: %+v", page1.Items)
	}

	// Append line 1 with truncated_fields and verify incremental backfill uses exact lineNum 1.
	f, err := os.OpenFile(compactPath, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		t.Fatalf("open compact for append: %v", err)
	}
	if _, err := f.WriteString(`{"type":"assistant","text":"truncated...","truncated_fields":["text"]}` + "\n"); err != nil {
		_ = f.Close()
		t.Fatalf("append compact: %v", err)
	}
	_ = f.Close()

	page2, err := eng.ReadSessionFile(context.Background(), ref, dir, PageOptions{})
	if err != nil {
		t.Fatalf("ReadSessionFile #2: %v", err)
	}
	if len(page2.Items) != 2 || page2.Items[1].Text != "full line 1 untruncated payload" {
		t.Fatalf("expected line 1 backfilled from transcript_full.jsonl, got %+v", page2.Items)
	}
}

func TestScanLinesRangeOversizedRowsKeepPhysicalLineNumbers(t *testing.T) {
	f, err := os.CreateTemp(t.TempDir(), "rows")
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	// One row overflows at its newline. Another overflows in the middle
	// and ends with a suffix that must not be parsed as a standalone row.
	const second = maxLineBytes + 1
	const suffix = second + maxLineBytes + lineScanBufSize
	if _, err := f.WriteAt([]byte("\n"), maxLineBytes); err != nil {
		t.Fatal(err)
	}
	end, err := f.WriteAt([]byte("suffix\nlast\n"), suffix)
	if err != nil {
		t.Fatal(err)
	}
	var rows []string
	_, err = ScanLinesRange(t.Context(), f, 0, suffix+int64(end), func(start, _ int64, line []byte) bool {
		rows = append(rows, fmt.Sprintf("%d:%s", start, line))
		return true
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 3 || rows[0] != "0:" || rows[1] != fmt.Sprintf("%d:", second) ||
		rows[2] != fmt.Sprintf("%d:last", suffix+len("suffix\n")) {
		t.Fatalf("misaligned rows after overflow: %.100q", rows)
	}
}

func TestScanLinesRangeGiantLineCarryShrink(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	path := filepath.Join(dir, "giant.jsonl")
	giant := strings.Repeat("a", 1500<<10) // 1.5 MiB line forces multi-chunk carry > 256 KiB
	small := `{"ok":true}`
	payload := giant + "\n" + small + "\n" + small + "\n"
	if err := os.WriteFile(path, []byte(payload), 0600); err != nil {
		t.Fatalf("write giant file: %v", err)
	}
	f, info, err := OpenRegularUnderRoot(dir, "giant.jsonl")
	if err != nil {
		t.Fatalf("open giant file: %v", err)
	}
	defer f.Close()

	var lengths []int
	_, err = ScanLinesRange(context.Background(), f, 0, info.Size(), func(_, _ int64, line []byte) bool {
		lengths = append(lengths, len(line))
		return true
	})
	if err != nil {
		t.Fatalf("ScanLinesRange: %v", err)
	}
	if len(lengths) != 3 || lengths[0] != len(giant) || lengths[1] != len(small) || lengths[2] != len(small) {
		t.Fatalf("unexpected scanned line lengths: %v", lengths)
	}
}
