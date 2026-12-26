package workspace

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestIsCodexDisposableLogDBFile(t *testing.T) {
	t.Parallel()
	valid := []string{
		"logs_1.sqlite",
		"logs_2.sqlite",
		"logs_2.sqlite-wal",
		"logs_2.sqlite-shm",
		"logs_2.sqlite-journal",
		"logs_12.sqlite",
	}
	for _, name := range valid {
		if !isCodexDisposableLogDBFile(name) {
			t.Errorf("isCodexDisposableLogDBFile(%q) = false, want true", name)
		}
	}
	rejected := []string{
		"state_5.sqlite",
		"state_5.sqlite-wal",
		"state_5.sqlite-shm",
		"thread_history_1.sqlite",
		"thread_history_1.sqlite-wal",
		"history.jsonl",
		"sessions",
		"auth.json",
		"config.toml",
		"logs.sqlite",
		"logs_.sqlite",
		"logs_v2.sqlite",
		"logs_2.sqlite.bak",
		"my_logs_2.sqlite",
		"../logs_2.sqlite",
		"logs_2.db",
	}
	for _, name := range rejected {
		if isCodexDisposableLogDBFile(name) {
			t.Errorf("isCodexDisposableLogDBFile(%q) = true, want false", name)
		}
	}
}

func writeTimedFile(t *testing.T, path string, data []byte, perm os.FileMode, mt time.Time) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, data, perm); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mt, mt); err != nil {
		t.Fatal(err)
	}
}

func makeRealisticCodexHome(t *testing.T, root, hexTag string, logsBytes, walBytes, stateBytes, historyBytes, rolloutBytes, diagBytes int, mt time.Time) string {
	t.Helper()
	dir := filepath.Join(root, "codex", strings.Repeat(hexTag, 64/len(hexTag)))
	if err := os.MkdirAll(filepath.Join(dir, "sessions", "2026", "12", "25"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeTimedFile(t, filepath.Join(dir, "auth.json"), []byte(`{"auth_mode":"chatgpt"}`), 0o600, mt)
	writeTimedFile(t, filepath.Join(dir, "config.toml"), []byte("model = \"gpt-5\"\n"), 0o600, mt)
	writeTimedFile(t, filepath.Join(dir, "state_5.sqlite"), bytes.Repeat([]byte("S"), stateBytes), 0o600, mt)
	writeTimedFile(t, filepath.Join(dir, "thread_history_1.sqlite"), bytes.Repeat([]byte("H"), historyBytes), 0o600, mt)
	writeTimedFile(t, filepath.Join(dir, "sessions", "2026", "12", "25", "rollout-1.jsonl"), bytes.Repeat([]byte("R"), rolloutBytes), 0o600, mt)
	if logsBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, "logs_2.sqlite"), bytes.Repeat([]byte("L"), logsBytes), 0o600, mt)
	}
	if walBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, "logs_2.sqlite-wal"), bytes.Repeat([]byte("W"), walBytes), 0o600, mt)
		writeTimedFile(t, filepath.Join(dir, "logs_2.sqlite-shm"), bytes.Repeat([]byte("M"), 512), 0o600, mt)
	}
	if diagBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, runtimeHomeDiagnosticsLogFile), bytes.Repeat([]byte("D"), diagBytes), 0o600, mt)
	}
	_ = os.Chtimes(filepath.Join(dir, "sessions"), mt, mt)
	_ = os.Chtimes(dir, mt, mt)
	return dir
}

func makeRealisticAntigravityHome(t *testing.T, root, hexTag string, convBytes, transcriptBytes, scratchBytes, acpLogBytes, diagBytes int, mt time.Time) string {
	t.Helper()
	dir := filepath.Join(root, "antigravity", strings.Repeat(hexTag, 64/len(hexTag)))
	appData := filepath.Join(dir, "gemini", "antigravity-cli")
	convDir := filepath.Join(appData, "conversations")
	brainConv := filepath.Join(appData, "brain", "conv-1")
	logsDir := filepath.Join(brainConv, ".system_generated", "logs")
	if err := os.MkdirAll(convDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(logsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeTimedFile(t, filepath.Join(appData, antigravityUnifiedOAuthTokenFile), []byte("tok"), 0o600, mt)
	writeTimedFile(t, filepath.Join(convDir, "conv-1.pb"), bytes.Repeat([]byte("C"), convBytes), 0o600, mt)
	writeTimedFile(t, filepath.Join(logsDir, "transcript.jsonl"), bytes.Repeat([]byte("T"), transcriptBytes), 0o600, mt)
	writeTimedFile(t, filepath.Join(logsDir, "transcript_full.jsonl"), []byte("{\"full\":true}\n"), 0o600, mt)
	writeTimedFile(t, filepath.Join(brainConv, "plan.md"), []byte("# Plan\n"), 0o600, mt)
	if scratchBytes > 0 {
		// Mirror real-world git pack (read-only 0444) + worktree copy under brain/<id>/scratch.
		packDir := filepath.Join(brainConv, "scratch", "repo", ".git", "objects", "pack")
		if err := os.MkdirAll(packDir, 0o700); err != nil {
			t.Fatal(err)
		}
		packFile := filepath.Join(packDir, "pack-deadbeef.pack")
		writeTimedFile(t, packFile, bytes.Repeat([]byte("P"), scratchBytes/2), 0o444, mt)
		writeTimedFile(t, filepath.Join(brainConv, "scratch", "worktree-copy.bin"), bytes.Repeat([]byte("X"), scratchBytes-scratchBytes/2), 0o600, mt)
	}
	if acpLogBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, antigravityACPLogFile), bytes.Repeat([]byte("A"), acpLogBytes), 0o600, mt)
	}
	if diagBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, runtimeHomeDiagnosticsLogFile), bytes.Repeat([]byte("D"), diagBytes), 0o600, mt)
	}
	for _, p := range []string{brainConv, filepath.Join(appData, "brain"), convDir, appData, filepath.Join(dir, "gemini"), dir} {
		_ = os.Chtimes(p, mt, mt)
	}
	return dir
}

func TestPruneRuntimeHomesProductionScaleCodexAndAntigravity(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 23, 20, 0, 0, time.UTC)

	// Scale 1 KiB == 1 MiB so 128 Codex + 91 Antigravity homes run rapidly under -race.
	const unit = 1024
	const scaledMaxBytes int64 = 2048 * unit // Equivalent to 2 GiB cap

	buildFixture := func(t *testing.T) (root string, activeCodex, residentCodex, freshCodex, staleCodex, bloatedAgy, activeAgy, residentAgy, recentAgy string, cleanup func()) {
		t.Helper()
		root = filepath.Join(t.TempDir(), "runtime-homes")

		// 128 Codex homes matching the production distribution:
		// - 92 homes >24h (including 21 >72h, all <7d)
		// - 36 homes <=24h (including 2 <1h fresh, 1 active locked, 1 parked resident)
		// Total before trim: ~1,910 KiB (< 2,048 KiB cap, 128 <= 128 max-dirs).
		for i := range 128 {
			tag := fmt.Sprintf("%04x", i+1)
			var age time.Duration
			switch {
			case i < 2:
				age = 20 * time.Minute // fresh (< 1h trim grace)
			case i < 36:
				age = time.Duration(2+(i%20)) * time.Hour // 2h..21h
			case i < 107:
				age = time.Duration(26+(i%44)) * time.Hour // 26h..69h (>24h)
			default:
				age = time.Duration(74+(i%72)) * time.Hour // 74h..145h (>72h, <7d)
			}
			// Average ~15 KiB/home (~10 KiB logs_2.sqlite* + ~1 KiB diag + ~4 KiB resumable state).
			dir := makeRealisticCodexHome(t, root, tag, 8*unit, 2*unit, 1*unit, 2*unit, 1*unit, 1*unit, now.Add(-age))
			switch i {
			case 0:
				freshCodex = dir
			case 2:
				activeCodex = dir
			case 3:
				residentCodex = dir
			case 127:
				staleCodex = dir
			}
		}

		// 91 Antigravity homes matching the production distribution:
		// - #0: giant idle home (age=6.9h) with 1,100 KiB total (950 KiB in brain/*/scratch + 150 KiB conversations/transcript)
		// - #1: large conversation home (age=10h) with 280 KiB (conversations + transcript, no scratch)
		// - #2: active locked home (age=2h) with 40 KiB scratch
		// - #3: parked resident home (age=3h) with 40 KiB scratch
		// - #4..#87: 84 healthy homes (ages 1h..6d, ~10 KiB each + some stale acp.log)
		// - #88..#90: 3 expired homes (age=10d)
		// Total before trim: ~2,350 KiB (> 2,048 KiB cap!).
		bloatedAgy = makeRealisticAntigravityHome(t, root, "a001", 120*unit, 30*unit, 950*unit, 2*unit, 1*unit, now.Add(-414*time.Minute))
		recentAgy = makeRealisticAntigravityHome(t, root, "a002", 250*unit, 30*unit, 0, 2*unit, 1*unit, now.Add(-10*time.Hour))
		activeAgy = makeRealisticAntigravityHome(t, root, "a003", 10*unit, 5*unit, 40*unit, 2*unit, 1*unit, now.Add(-2*time.Hour))
		residentAgy = makeRealisticAntigravityHome(t, root, "a004", 10*unit, 5*unit, 40*unit, 2*unit, 1*unit, now.Add(-3*time.Hour))
		for i := 4; i < 88; i++ {
			tag := fmt.Sprintf("a%03x", i+1)
			age := time.Duration(2+(i*2)) * time.Hour // 10h..178h; cap < 7d for non-expired
			if age >= 6*24*time.Hour {
				age = 6 * 24 * time.Hour
			}
			makeRealisticAntigravityHome(t, root, tag, 6*unit, 2*unit, 0, 2*unit, 1*unit, now.Add(-age))
		}
		for i := 88; i < 91; i++ {
			tag := fmt.Sprintf("a%03x", i+1)
			makeRealisticAntigravityHome(t, root, tag, 6*unit, 2*unit, 0, 2*unit, 1*unit, now.Add(-10*24*time.Hour))
		}

		// Hold real active locks on activeCodex / activeAgy and resident locks on residentCodex / residentAgy.
		codexClaim, err := claimRuntimeHomePath(activeCodex)
		if err != nil {
			t.Fatalf("claim activeCodex: %v", err)
		}
		agyClaim, err := claimRuntimeHomePath(activeAgy)
		if err != nil {
			t.Fatalf("claim activeAgy: %v", err)
		}
		codexResRel, err := RetainRuntimeHomeResident(residentCodex)
		if err != nil {
			_ = codexClaim.Close()
			_ = agyClaim.Close()
			t.Fatalf("retain residentCodex: %v", err)
		}
		agyResRel, err := RetainRuntimeHomeResident(residentAgy)
		if err != nil {
			codexResRel()
			_ = codexClaim.Close()
			_ = agyClaim.Close()
			t.Fatalf("retain residentAgy: %v", err)
		}
		cleanup = func() {
			agyResRel()
			codexResRel()
			_ = agyClaim.Close()
			_ = codexClaim.Close()
		}
		return
	}

	// Baseline without bloat trimming reproduces the exact production failure:
	// Codex frees 0 bytes; Antigravity evicts healthy homes to stay under cap while keeping 950 KiB scratch bloat.
	rootBaseline, _, _, _, _, bloatedAgyBase, _, _, _, cleanupBase := buildFixture(t)
	defer cleanupBase()
	baselineOpts := DefaultRuntimeHomePruneOptions()
	baselineOpts.MaxBytesPerProvider = scaledMaxBytes
	baselineOpts.BloatTrimIdleAge = 0
	baselineOpts.Now = func() time.Time { return now }
	baseReport, err := PruneRuntimeHomes(rootBaseline, baselineOpts, nil)
	if err != nil {
		t.Fatal(err)
	}
	baseByProv := map[string]ProviderRuntimeHomeStats{}
	for _, p := range baseReport.Providers {
		baseByProv[p.Provider] = p
	}
	if baseByProv["codex"].FreedBytes != 0 || baseByProv["codex"].RemovedDirs != 0 {
		t.Fatalf("baseline codex should reproduce 0-reclaim bug: %+v", baseByProv["codex"])
	}
	if _, err := os.Stat(filepath.Join(bloatedAgyBase, "gemini", "antigravity-cli", "brain", "conv-1", "scratch")); err != nil {
		t.Fatalf("baseline antigravity unexpectedly removed scratch: %v", err)
	}

	// Fixed path with DefaultRuntimeHomePruneOptions() (BloatTrimIdleAge=1h):
	root, activeCodex, residentCodex, freshCodex, staleCodex, bloatedAgy, activeAgy, residentAgy, recentAgy, cleanup := buildFixture(t)
	defer cleanup()

	opts := DefaultRuntimeHomePruneOptions()
	opts.MaxBytesPerProvider = scaledMaxBytes
	opts.Now = func() time.Time { return now }

	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	byProv := map[string]ProviderRuntimeHomeStats{}
	for _, p := range report.Providers {
		byProv[p.Provider] = p
	}

	// 1. Codex: 124 idle homes >= 1h trimmed (128 total - 2 active/resident - 2 fresh <1h),
	//    0 resumable sessions evicted, >60% bytes reclaimed!
	codexStats := byProv["codex"]
	agyStats := byProv["antigravity"]
	t.Logf("baseline: codex(before=%d/%d after=%d/%d removed=%d freed=%d) agy(before=%d/%d after=%d/%d removed=%d freed=%d)",
		baseByProv["codex"].BeforeDirs, baseByProv["codex"].BeforeBytes, baseByProv["codex"].AfterDirs, baseByProv["codex"].AfterBytes, baseByProv["codex"].RemovedDirs, baseByProv["codex"].FreedBytes,
		baseByProv["antigravity"].BeforeDirs, baseByProv["antigravity"].BeforeBytes, baseByProv["antigravity"].AfterDirs, baseByProv["antigravity"].AfterBytes, baseByProv["antigravity"].RemovedDirs, baseByProv["antigravity"].FreedBytes)
	t.Logf("fixed:    codex(before=%d/%d after=%d/%d trimmed=%d/%d removed=%d freed=%d) agy(before=%d/%d after=%d/%d trimmed=%d/%d removed=%d freed=%d)",
		codexStats.BeforeDirs, codexStats.BeforeBytes, codexStats.AfterDirs, codexStats.AfterBytes, codexStats.TrimmedDirs, codexStats.TrimmedBytes, codexStats.RemovedDirs, codexStats.FreedBytes,
		agyStats.BeforeDirs, agyStats.BeforeBytes, agyStats.AfterDirs, agyStats.AfterBytes, agyStats.TrimmedDirs, agyStats.TrimmedBytes, agyStats.RemovedDirs, agyStats.FreedBytes)
	if codexStats.BeforeDirs != 128 || codexStats.AfterDirs != 128 || codexStats.RemovedDirs != 0 {
		t.Fatalf("codex dir counts = %+v, want before=128 after=128 removed=0", codexStats)
	}
	if codexStats.ActiveDirs != 2 {
		t.Fatalf("codex ActiveDirs = %d, want 2", codexStats.ActiveDirs)
	}
	if codexStats.TrimmedDirs != 124 || codexStats.TrimmedBytes == 0 || codexStats.FreedBytes != codexStats.TrimmedBytes {
		t.Fatalf("codex trim stats = %+v, want TrimmedDirs=124 and positive TrimmedBytes", codexStats)
	}
	if codexStats.AfterBytes >= codexStats.BeforeBytes/2 {
		t.Fatalf("expected Codex bytes to drop by >50%%: before=%d after=%d", codexStats.BeforeBytes, codexStats.AfterBytes)
	}
	// Verify resumable state preserved on staleCodex while logs_2.sqlite* and stale runner-diagnostics.log removed.
	for _, mustExist := range []string{
		filepath.Join(staleCodex, "sessions", "2026", "12", "25", "rollout-1.jsonl"),
		filepath.Join(staleCodex, "state_5.sqlite"),
		filepath.Join(staleCodex, "thread_history_1.sqlite"),
		filepath.Join(staleCodex, "auth.json"),
		filepath.Join(staleCodex, "config.toml"),
	} {
		if _, err := os.Stat(mustExist); err != nil {
			t.Fatalf("codex resumable file lost: %s (%v)", mustExist, err)
		}
	}
	for _, mustBeGone := range []string{
		filepath.Join(staleCodex, "logs_2.sqlite"),
		filepath.Join(staleCodex, "logs_2.sqlite-wal"),
		filepath.Join(staleCodex, "logs_2.sqlite-shm"),
		filepath.Join(staleCodex, runtimeHomeDiagnosticsLogFile),
	} {
		if _, err := os.Lstat(mustBeGone); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("expected disposable codex file %s to be removed, err=%v", mustBeGone, err)
		}
	}
	// Active, resident, and <1h fresh Codex homes must retain logs_2.sqlite intact.
	for label, dir := range map[string]string{"active": activeCodex, "resident": residentCodex, "fresh": freshCodex} {
		if _, err := os.Stat(filepath.Join(dir, "logs_2.sqlite")); err != nil {
			t.Fatalf("%s codex home had logs_2.sqlite trimmed unexpectedly: %v", label, err)
		}
	}

	// 2. Antigravity: bloated scratch removed, 3 expired (>7d) homes evicted,
	//    ALL 88 non-expired homes survive well below the 2048 KiB byte cap!
	if agyStats.BeforeDirs != 91 || agyStats.RemovedDirs != 3 || agyStats.AfterDirs != 88 {
		t.Fatalf("antigravity dir stats = %+v, want before=91 removed=3 after=88", agyStats)
	}
	if agyStats.AfterBytes > scaledMaxBytes {
		t.Fatalf("antigravity AfterBytes = %d exceeds cap %d", agyStats.AfterBytes, scaledMaxBytes)
	}
	if agyStats.TrimmedBytes < 950*unit {
		t.Fatalf("antigravity TrimmedBytes = %d, want >= %d", agyStats.TrimmedBytes, 950*unit)
	}
	// Bloated Antigravity home lost its scratch dir but kept 100% of conversation, transcript, artifacts, OAuth.
	if _, err := os.Lstat(filepath.Join(bloatedAgy, "gemini", "antigravity-cli", "brain", "conv-1", "scratch")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected bloated antigravity scratch dir removed, err=%v", err)
	}
	for _, mustExist := range []string{
		filepath.Join(bloatedAgy, "gemini", "antigravity-cli", "conversations", "conv-1.pb"),
		filepath.Join(bloatedAgy, "gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs", "transcript.jsonl"),
		filepath.Join(bloatedAgy, "gemini", "antigravity-cli", "brain", "conv-1", ".system_generated", "logs", "transcript_full.jsonl"),
		filepath.Join(bloatedAgy, "gemini", "antigravity-cli", "brain", "conv-1", "plan.md"),
		filepath.Join(bloatedAgy, "gemini", "antigravity-cli", antigravityUnifiedOAuthTokenFile),
		filepath.Join(recentAgy, "gemini", "antigravity-cli", "conversations", "conv-1.pb"),
		filepath.Join(activeAgy, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "worktree-copy.bin"),
		filepath.Join(residentAgy, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "worktree-copy.bin"),
	} {
		if _, err := os.Stat(mustExist); err != nil {
			t.Fatalf("protected antigravity file lost: %s (%v)", mustExist, err)
		}
	}
}

func TestPruneRuntimeHomesAntigravityOversizedACPLogAndLRUModTimePreserved(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

	fiveDaysAgo := now.Add(-5 * 24 * time.Hour)
	twoHoursAgo := now.Add(-2 * time.Hour)

	oldCodex := makeRealisticCodexHome(t, root, "c1", 8192, 4096, 2048, 2048, 2048, 1024, fiveDaysAgo)
	bigACPAgy := makeRealisticAntigravityHome(t, root, "a1", 2048, 1024, 0, int(DefaultRuntimeHomeMaxIdleLogBytes)+1024, 512, twoHoursAgo)
	smallACPAgy := makeRealisticAntigravityHome(t, root, "a2", 2048, 1024, 0, 1024, 512, twoHoursAgo)

	opts := DefaultRuntimeHomePruneOptions()
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalTrimmedDirs != 2 {
		t.Fatalf("TotalTrimmedDirs = %d, want 2 (oldCodex + bigACPAgy); report=%+v", report.TotalTrimmedDirs, report)
	}
	if _, err := os.Lstat(filepath.Join(bigACPAgy, antigravityACPLogFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("oversized acp.log should have been trimmed, err=%v", err)
	}
	// Recent small acp.log and runner-diagnostics.log (< 24h) must survive.
	if _, err := os.Stat(filepath.Join(smallACPAgy, antigravityACPLogFile)); err != nil {
		t.Fatalf("small recent acp.log was trimmed: %v", err)
	}
	if _, err := os.Stat(filepath.Join(smallACPAgy, runtimeHomeDiagnosticsLogFile)); err != nil {
		t.Fatalf("recent runner-diagnostics.log was trimmed: %v", err)
	}

	// Verify trimming oldCodex did NOT reset its lastUsed timestamp to now:
	// advancing clock by 3 more days (total 8d > 7d MaxIdleAge) must evict oldCodex.
	dirInfo, err := os.Lstat(oldCodex)
	if err != nil {
		t.Fatal(err)
	}
	gotLastUsed := runtimeHomeLastUsed(oldCodex, dirInfo)
	if now.Sub(gotLastUsed) < 4*24*time.Hour {
		t.Fatalf("trimming reset oldCodex lastUsed to %v (now=%v), want ~5d old", gotLastUsed, now)
	}
	laterOpts := DefaultRuntimeHomePruneOptions()
	laterOpts.MinKeepPerProvider = 0
	laterOpts.Now = func() time.Time { return now.Add(3 * 24 * time.Hour) }
	laterReport, err := PruneRuntimeHomes(root, laterOpts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if laterReport.TotalRemovedDirs != 1 {
		t.Fatalf("expected oldCodex to expire after 8d total idle age, got %+v", laterReport)
	}
	if _, err := os.Lstat(oldCodex); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("oldCodex should have expired, err=%v", err)
	}
}

func TestPruneRuntimeHomesTrimDryRunMatchesRealRun(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	age := 30 * time.Hour

	codexDir := makeRealisticCodexHome(t, root, "d1", 16384, 4096, 2048, 2048, 1024, 2048, now.Add(-age))
	agyDir := makeRealisticAntigravityHome(t, root, "d2", 4096, 1024, 32768, 2048, 1024, now.Add(-age))

	dryOpts := DefaultRuntimeHomePruneOptions()
	dryOpts.DryRun = true
	dryOpts.Now = func() time.Time { return now }
	dryReport, err := PruneRuntimeHomes(root, dryOpts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if dryReport.TotalTrimmedDirs != 2 || dryReport.TotalTrimmedBytes == 0 {
		t.Fatalf("dry report = %+v", dryReport)
	}
	// DryRun must not delete any files.
	for _, p := range []string{
		filepath.Join(codexDir, "logs_2.sqlite"),
		filepath.Join(agyDir, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "worktree-copy.bin"),
	} {
		if _, err := os.Stat(p); err != nil {
			t.Fatalf("DryRun modified %s: %v", p, err)
		}
	}

	realOpts := dryOpts
	realOpts.DryRun = false
	realReport, err := PruneRuntimeHomes(root, realOpts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if realReport.TotalTrimmedDirs != dryReport.TotalTrimmedDirs ||
		realReport.TotalTrimmedBytes != dryReport.TotalTrimmedBytes ||
		realReport.TotalFreedBytes != dryReport.TotalFreedBytes ||
		realReport.TotalAfterBytes != dryReport.TotalAfterBytes {
		t.Fatalf("dry vs real mismatch:\ndry=%+v\nreal=%+v", dryReport, realReport)
	}
}

func TestPruneRuntimeHomesTrimRejectsSymlinkEscape(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("symlink creation requires elevated privilege on Windows")
	}
	root := filepath.Join(t.TempDir(), "runtime-homes")
	outside := t.TempDir()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	old := now.Add(-48 * time.Hour)

	secretFile := filepath.Join(outside, "secret.txt")
	secretDir := filepath.Join(outside, "secret-dir")
	secretNested := filepath.Join(secretDir, "keep.bin")
	if err := os.MkdirAll(secretDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretFile, bytes.Repeat([]byte("Z"), 8192), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(secretNested, bytes.Repeat([]byte("Q"), 8192), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. Codex home with symlinked logs_2.sqlite and runner-diagnostics.log pointing outside.
	codexDir := makeRealisticCodexHome(t, root, "e1", 0, 0, 1024, 1024, 1024, 0, old)
	if err := os.Symlink(secretFile, filepath.Join(codexDir, "logs_2.sqlite")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, filepath.Join(codexDir, runtimeHomeDiagnosticsLogFile)); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(codexDir, old, old)

	// 2. Antigravity home where brain/conv-1/scratch itself is a symlink to outside secretDir.
	agyLinkScratch := makeRealisticAntigravityHome(t, root, "e2", 1024, 1024, 0, 0, 0, old)
	if err := os.Symlink(secretDir, filepath.Join(agyLinkScratch, "gemini", "antigravity-cli", "brain", "conv-1", "scratch")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, filepath.Join(agyLinkScratch, antigravityACPLogFile)); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(agyLinkScratch, old, old)

	// 3. Antigravity home with a real scratch dir containing a symlink pointing to outside secretDir.
	agyNestedLink := makeRealisticAntigravityHome(t, root, "e3", 1024, 1024, 2048, 0, 0, old)
	if err := os.Symlink(secretDir, filepath.Join(agyNestedLink, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "escape-dir")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(secretFile, filepath.Join(agyNestedLink, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "escape-file")); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(agyNestedLink, old, old)

	opts := DefaultRuntimeHomePruneOptions()
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Only agyNestedLink's real 2048 bytes inside scratch should be freed (never outside targets).
	if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 2048 {
		t.Fatalf("symlink escape report = %+v, want TrimmedDirs=1 TrimmedBytes=2048", report)
	}
	for _, p := range []string{secretFile, secretNested} {
		data, readErr := os.ReadFile(p)
		if readErr != nil || len(data) != 8192 {
			t.Fatalf("outside secret %s was damaged or removed: len=%d err=%v", p, len(data), readErr)
		}
	}
}

func TestPruneRuntimeHomesConcurrentTrimAndClaimRace(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	codexID := RuntimeHomeIdentity{
		TenantID: "tenant-trim-race", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: "scope-codex", ProviderType: "codex",
	}
	agyID := RuntimeHomeIdentity{
		TenantID: "tenant-trim-race", OwnerActorID: "owner-1", AgentID: "agent-1",
		ScopeID: "scope-agy", ProviderType: "antigravity",
	}

	var stop atomic.Bool
	var wg sync.WaitGroup
	for range 3 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for !stop.Load() {
				_, _ = PruneRuntimeHomes(root, RuntimeHomePruneOptions{
					MaxDirsPerProvider:  DefaultRuntimeHomeMaxDirsPerProvider,
					MaxBytesPerProvider: DefaultRuntimeHomeMaxBytesPerProvider,
					MaxIdleAge:          DefaultRuntimeHomeMaxIdleAge,
					RecentProtectAge:    DefaultRuntimeHomeRecentProtectAge,
					MinKeepPerProvider:  DefaultRuntimeHomeMinKeepPerProvider,
					BloatTrimIdleAge:    time.Nanosecond,
					Now:                 func() time.Time { return time.Now().Add(48 * time.Hour) },
				}, nil)
			}
		}()
	}

	for i := range 40 {
		codexHome, err := claimRuntimeHome(root, codexID)
		if err != nil {
			stop.Store(true)
			wg.Wait()
			t.Fatalf("iter %d: claim codex failed during concurrent trim: %v", i, err)
		}
		if err := os.MkdirAll(filepath.Join(codexHome.Path, "sessions"), 0o700); err != nil {
			_ = codexHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(codexHome.Path, "sessions", "rollout.jsonl"), []byte("keep"), 0o600); err != nil {
			_ = codexHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(codexHome.Path, "logs_2.sqlite"), bytes.Repeat([]byte("L"), 4096), 0o600); err != nil {
			_ = codexHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := codexHome.Close(); err != nil {
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}

		agyHome, err := claimRuntimeHome(root, agyID)
		if err != nil {
			stop.Store(true)
			wg.Wait()
			t.Fatalf("iter %d: claim antigravity failed during concurrent trim: %v", i, err)
		}
		convFile := filepath.Join(agyHome.Path, "gemini", "antigravity-cli", "conversations", "c1.pb")
		scratchFile := filepath.Join(agyHome.Path, "gemini", "antigravity-cli", "brain", "c1", "scratch", "tmp.bin")
		if err := os.MkdirAll(filepath.Dir(convFile), 0o700); err != nil {
			_ = agyHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Dir(scratchFile), 0o700); err != nil {
			_ = agyHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := os.WriteFile(convFile, []byte("conv"), 0o600); err != nil {
			_ = agyHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := os.WriteFile(scratchFile, bytes.Repeat([]byte("S"), 4096), 0o600); err != nil {
			_ = agyHome.Close()
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
		if err := agyHome.Close(); err != nil {
			stop.Store(true)
			wg.Wait()
			t.Fatal(err)
		}
	}

	stop.Store(true)
	wg.Wait()

	// Verify resumable files survived all concurrent trim sweeps intact.
	codexPath, _ := RuntimeHomePath(root, codexID)
	agyPath, _ := RuntimeHomePath(root, agyID)
	if data, err := os.ReadFile(filepath.Join(codexPath, "sessions", "rollout.jsonl")); err != nil || string(data) != "keep" {
		t.Fatalf("codex rollout damaged after concurrent trim: %q err=%v", data, err)
	}
	if data, err := os.ReadFile(filepath.Join(agyPath, "gemini", "antigravity-cli", "conversations", "c1.pb")); err != nil || string(data) != "conv" {
		t.Fatalf("antigravity conversation damaged after concurrent trim: %q err=%v", data, err)
	}
}

func TestIsLockFileHeldDoesNotResurrectDeletedLockFile(t *testing.T) {
	dir := t.TempDir()
	lockPath := filepath.Join(dir, runtimeHomeLockFile)
	if isLockFileHeld(lockPath) {
		t.Fatal("missing lock file reported as held")
	}
	if _, err := os.Lstat(lockPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("isLockFileHeld created missing lock file: err=%v", err)
	}
}

func actualRegularBytesOnDisk(t *testing.T, root string) int64 {
	t.Helper()
	var total int64
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if d.Type()&os.ModeSymlink != 0 {
			if d.IsDir() {
				return filepath.SkipDir
			}
			return nil
		}
		if d.Type().IsRegular() {
			info, err := d.Info()
			if err != nil {
				return err
			}
			total += info.Size()
		}
		return nil
	})
	if err != nil {
		t.Fatalf("actualRegularBytesOnDisk(%s): %v", root, err)
	}
	return total
}

func setTestTrimLockHook(t *testing.T, fn func(homePath string)) {
	t.Helper()
	runtimeHomeMu.Lock()
	testHookAfterTrimLockAcquired = fn
	runtimeHomeMu.Unlock()
	t.Cleanup(func() {
		runtimeHomeMu.Lock()
		testHookAfterTrimLockAcquired = nil
		runtimeHomeMu.Unlock()
	})
}

func setTestAfterTrimMutationsHook(t *testing.T, fn func(homePath string)) {
	t.Helper()
	runtimeHomeMu.Lock()
	testHookAfterTrimMutations = fn
	runtimeHomeMu.Unlock()
	t.Cleanup(func() {
		runtimeHomeMu.Lock()
		testHookAfterTrimMutations = nil
		runtimeHomeMu.Unlock()
	})
}

func setTestBeforeScratchUnlinkHook(t *testing.T, fn func(homePath, convName string)) {
	t.Helper()
	runtimeHomeMu.Lock()
	testHookBeforeScratchDirUnlink = fn
	runtimeHomeMu.Unlock()
	t.Cleanup(func() {
		runtimeHomeMu.Lock()
		testHookBeforeScratchDirUnlink = nil
		runtimeHomeMu.Unlock()
	})
}

func setTestAfterEvictDetachHook(t *testing.T, fn func(homePath, stagingPath string)) {
	t.Helper()
	runtimeHomeMu.Lock()
	testHookAfterEvictDetachBeforeR = fn
	runtimeHomeMu.Unlock()
	t.Cleanup(func() {
		runtimeHomeMu.Lock()
		testHookAfterEvictDetachBeforeR = nil
		runtimeHomeMu.Unlock()
	})
}

func TestPruneInterleavedClaimsPreserveFreshDatabases(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Now()

	// 128 recent homes (20m old, protected by RecentProtectAge) + 3 older homes
	// aged 40h (first), 45h (middle, with scratch), and 50h (last, with scratch).
	for i := range DefaultRuntimeHomeMaxDirsPerProvider {
		tag := fmt.Sprintf("1%03x", i+1)
		makeRealisticAntigravityHome(t, root, tag, 1024, 512, 0, 0, 0, now.Add(-20*time.Minute))
	}
	firstHome := makeRealisticAntigravityHome(t, root, "f001", 1024, 512, 2048, 0, 0, now.Add(-40*time.Hour))
	middleHome := makeRealisticAntigravityHome(t, root, "f002", 1024, 512, 4096, 0, 0, now.Add(-45*time.Hour))
	lastHome := makeRealisticAntigravityHome(t, root, "f003", 1024, 512, 4096, 0, 0, now.Add(-50*time.Hour))

	firstDB := filepath.Join(firstHome, "gemini", "antigravity-cli", "conversations", "c.db")
	lastDB := filepath.Join(lastHome, "gemini", "antigravity-cli", "conversations", "c.db")
	lastFreshScratch := filepath.Join(lastHome, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "fresh-100k.bin")

	var interleaved atomic.Bool
	var interleaveErr atomic.Value
	setTestTrimLockHook(t, func(homePath string) {
		if filepath.Clean(homePath) != filepath.Clean(middleHome) || !interleaved.CompareAndSwap(false, true) {
			return
		}
		// While middleHome holds its maintenance lock, claim firstHome (already
		// visited in Phase 1) and lastHome (not yet visited in Phase 1), write
		// brand-new conversation DBs in both and 100 KB fresh scratch in lastHome,
		// and close both claims before Phase 1 moves on.
		h1, err := claimRuntimeHomePathWithCreate(firstHome, true)
		if err != nil {
			interleaveErr.Store(fmt.Errorf("claim firstHome: %w", err))
			return
		}
		if err := os.WriteFile(firstDB, []byte("brand-new-first-db"), 0o600); err != nil {
			_ = h1.Close()
			interleaveErr.Store(err)
			return
		}
		_ = h1.Close()

		h3, err := claimRuntimeHomePathWithCreate(lastHome, true)
		if err != nil {
			interleaveErr.Store(fmt.Errorf("claim lastHome: %w", err))
			return
		}
		if err := os.WriteFile(lastDB, []byte("brand-new-last-db"), 0o600); err != nil {
			_ = h3.Close()
			interleaveErr.Store(err)
			return
		}
		if err := os.MkdirAll(filepath.Dir(lastFreshScratch), 0o700); err != nil {
			_ = h3.Close()
			interleaveErr.Store(err)
			return
		}
		if err := os.WriteFile(lastFreshScratch, bytes.Repeat([]byte("F"), 100*1024), 0o600); err != nil {
			_ = h3.Close()
			interleaveErr.Store(err)
			return
		}
		_ = h3.Close()
	})

	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"antigravity"}
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !interleaved.Load() {
		t.Fatal("interleave hook did not run on middleHome")
	}
	if v := interleaveErr.Load(); v != nil {
		t.Fatalf("interleave failed: %v", v)
	}

	// Both newly used homes and their new DBs plus lastHome's fresh scratch MUST survive.
	if data, err := os.ReadFile(firstDB); err != nil || string(data) != "brand-new-first-db" {
		t.Fatalf("firstHome new DB lost: data=%q err=%v", data, err)
	}
	if data, err := os.ReadFile(lastDB); err != nil || string(data) != "brand-new-last-db" {
		t.Fatalf("lastHome new DB lost: data=%q err=%v", data, err)
	}
	if data, err := os.ReadFile(lastFreshScratch); err != nil || len(data) != 100*1024 {
		t.Fatalf("lastHome fresh scratch lost: len=%d err=%v", len(data), err)
	}
	// Only untouched middleHome (129th+ stale home) should have been evicted.
	if _, err := os.Lstat(middleHome); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected untouched middleHome to be evicted, err=%v", err)
	}
	if report.TotalRemovedDirs != 1 {
		t.Fatalf("TotalRemovedDirs = %d, want 1 (middleHome only); report=%+v", report.TotalRemovedDirs, report)
	}
	if diskBytes := actualRegularBytesOnDisk(t, root); report.TotalAfterBytes != diskBytes {
		t.Fatalf("TotalAfterBytes = %d, want actual disk bytes %d", report.TotalAfterBytes, diskBytes)
	}
}

func TestPruneInterleavedFreshScratchNotDeletedBeforeMinIdleAge(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Now()

	firstHome := makeRealisticAntigravityHome(t, root, "2001", 2048, 512, 16*1024, 0, 0, now.Add(-2*time.Hour))
	secondHome := makeRealisticAntigravityHome(t, root, "2002", 2048, 512, 4*1024, 0, 0, now.Add(-3*time.Hour))
	freshScratch := filepath.Join(secondHome, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "new-100k.bin")

	var interleaved atomic.Bool
	setTestTrimLockHook(t, func(homePath string) {
		if filepath.Clean(homePath) != filepath.Clean(firstHome) || !interleaved.CompareAndSwap(false, true) {
			return
		}
		h, err := claimRuntimeHomePathWithCreate(secondHome, true)
		if err != nil {
			return
		}
		_ = os.MkdirAll(filepath.Dir(freshScratch), 0o700)
		_ = os.WriteFile(freshScratch, bytes.Repeat([]byte("N"), 100*1024), 0o600)
		_ = h.Close()
	})

	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"antigravity"}
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !interleaved.Load() {
		t.Fatal("interleave hook did not run")
	}
	if data, err := os.ReadFile(freshScratch); err != nil || len(data) != 100*1024 {
		t.Fatalf("fresh scratch (< 1h idle) was deleted: len=%d err=%v", len(data), err)
	}
	if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 16*1024 || report.TotalFreedBytes != 16*1024 {
		t.Fatalf("unexpected trim accounting: %+v", report)
	}
	if diskBytes := actualRegularBytesOnDisk(t, root); report.TotalAfterBytes != diskBytes {
		t.Fatalf("TotalAfterBytes = %d, want actual disk bytes %d (including fresh 100 KiB scratch)", report.TotalAfterBytes, diskBytes)
	}
}

func TestPruneTrimPreservesEffectiveAgeWhenDeletingSoleNewestDisposableLog(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	nineDaysAgo := now.Add(-9 * 24 * time.Hour)
	twoHoursAgo := now.Add(-2 * time.Hour)
	twentySixHoursAgo := now.Add(-26 * time.Hour)

	// Antigravity home: dir & DB are 9d old, ONLY oversized acp.log is 2h old.
	agyHome := makeRealisticAntigravityHome(t, root, "3001", 4096, 1024, 0, 0, 0, nineDaysAgo)
	writeTimedFile(t, filepath.Join(agyHome, antigravityACPLogFile), bytes.Repeat([]byte("A"), int(DefaultRuntimeHomeMaxIdleLogBytes)+4096), 0o600, twoHoursAgo)
	_ = os.Chtimes(agyHome, nineDaysAgo, nineDaysAgo)

	// Codex home: dir & state DB are 9d old, ONLY runner-diagnostics.log is 26h old.
	codexHome := makeRealisticCodexHome(t, root, "3002", 0, 0, 4096, 2048, 1024, 0, nineDaysAgo)
	writeTimedFile(t, filepath.Join(codexHome, runtimeHomeDiagnosticsLogFile), bytes.Repeat([]byte("D"), 4096), 0o600, twentySixHoursAgo)
	_ = os.Chtimes(codexHome, nineDaysAgo, nineDaysAgo)

	preAgyInfo, err := os.Lstat(agyHome)
	if err != nil {
		t.Fatal(err)
	}
	preAgyUsed := runtimeHomeLastUsed(agyHome, preAgyInfo)
	preCodexInfo, err := os.Lstat(codexHome)
	if err != nil {
		t.Fatal(err)
	}
	preCodexUsed := runtimeHomeLastUsed(codexHome, preCodexInfo)

	opts := DefaultRuntimeHomePruneOptions()
	opts.MinKeepPerProvider = 0
	opts.Now = func() time.Time { return now }
	firstReport, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if firstReport.TotalTrimmedDirs != 2 || firstReport.TotalRemovedDirs != 0 {
		t.Fatalf("first sweep = %+v, want TrimmedDirs=2 RemovedDirs=0", firstReport)
	}

	// Effective lastUsed must NOT roll backward after deleting the sole newest log.
	postAgyInfo, err := os.Lstat(agyHome)
	if err != nil {
		t.Fatal(err)
	}
	postAgyUsed := runtimeHomeLastUsed(agyHome, postAgyInfo)
	if !postAgyUsed.Equal(preAgyUsed) {
		t.Fatalf("antigravity lastUsed rolled back: before=%v after=%v", preAgyUsed, postAgyUsed)
	}
	postCodexInfo, err := os.Lstat(codexHome)
	if err != nil {
		t.Fatal(err)
	}
	postCodexUsed := runtimeHomeLastUsed(codexHome, postCodexInfo)
	if !postCodexUsed.Equal(preCodexUsed) {
		t.Fatalf("codex lastUsed rolled back: before=%v after=%v", preCodexUsed, postCodexUsed)
	}

	// Advancing clock +1h and running a second default sweep MUST preserve both homes and their DBs.
	opts.Now = func() time.Time { return now.Add(time.Hour) }
	secondReport, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if secondReport.TotalRemovedDirs != 0 {
		t.Fatalf("second sweep evicted homes after log trim: %+v", secondReport)
	}
	if _, err := os.Stat(filepath.Join(agyHome, "gemini", "antigravity-cli", "conversations", "conv-1.pb")); err != nil {
		t.Fatalf("antigravity DB lost on second sweep: %v", err)
	}
	if _, err := os.Stat(filepath.Join(codexHome, "state_5.sqlite")); err != nil {
		t.Fatalf("codex state DB lost on second sweep: %v", err)
	}
}

func TestPruneScratchTrimDoesNotChmodHardLinkedLeafOrRetainedParent(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX permission bits and hard-link chmod semantics are Unix-specific")
	}
	root := filepath.Join(t.TempDir(), "runtime-homes")
	outside := t.TempDir()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	old := now.Add(-3 * time.Hour)

	// 1. External 0444 file hard-linked into a 0555 scratch/pack directory.
	externalPack := filepath.Join(outside, "pack-source.pack")
	if err := os.WriteFile(externalPack, bytes.Repeat([]byte("P"), 4096), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(externalPack, 0o444); err != nil {
		t.Fatal(err)
	}

	agyHardlink := makeRealisticAntigravityHome(t, root, "4001", 1024, 512, 0, 0, 0, old)
	convHardlink := filepath.Join(agyHardlink, "gemini", "antigravity-cli", "brain", "conv-1")
	packDir := filepath.Join(convHardlink, "scratch", "pack")
	if err := os.MkdirAll(packDir, 0o700); err != nil {
		t.Fatal(err)
	}
	linkedPack := filepath.Join(packDir, "pack-hardlink.pack")
	if err := os.Link(externalPack, linkedPack); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(filepath.Join(convHardlink, "scratch"), old, old)
	_ = os.Chtimes(convHardlink, old, old)
	_ = os.Chtimes(agyHardlink, old, old)
	if err := os.Chmod(packDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(packDir, 0o700) })

	// 2. Read-only 0555 retained parent brain/conv-1 containing disposable scratch.
	agyReadOnlyParent := makeRealisticAntigravityHome(t, root, "4002", 1024, 512, 2048, 0, 0, old)
	convDir := filepath.Join(agyReadOnlyParent, "gemini", "antigravity-cli", "brain", "conv-1")
	if err := os.Chmod(convDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(convDir, 0o700) })

	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"antigravity"}
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalTrimmedDirs != 2 || report.TotalTrimmedBytes != 4096+2048 {
		t.Fatalf("unexpected report: %+v", report)
	}

	// Hard-linked leaf inside scratch is gone, and external source file mode stays strictly 0444.
	if _, err := os.Lstat(filepath.Join(agyHardlink, "gemini", "antigravity-cli", "brain", "conv-1", "scratch")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("scratch with hardlink was not removed: err=%v", err)
	}
	extInfo, err := os.Stat(externalPack)
	if err != nil {
		t.Fatal(err)
	}
	if extInfo.Mode().Perm() != 0o444 {
		t.Fatalf("external hard-linked file mode mutated to %04o, want 0444", extInfo.Mode().Perm())
	}

	// Retained read-only parent brain/conv-1 had scratch removed AND kept mode 0555.
	if _, err := os.Lstat(filepath.Join(convDir, "scratch")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("scratch under 0555 parent was not removed: err=%v", err)
	}
	parentInfo, err := os.Stat(convDir)
	if err != nil {
		t.Fatal(err)
	}
	if parentInfo.Mode().Perm() != 0o555 {
		t.Fatalf("retained parent brain/conv-1 mode mutated to %04o, want 0555", parentInfo.Mode().Perm())
	}
}

func TestPruneTrimSecondLockBusyLeavesNoStrayLockOrAgeReset(t *testing.T) {
	t.Parallel()
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	twoDaysAgo := now.Add(-48 * time.Hour)

	codexHome := makeRealisticCodexHome(t, root, "5001", 8192, 0, 2048, 1024, 1024, 1024, twoDaysAgo)
	// Hold .resident_lock via a real OS lock without creating .runtime_lock.
	resLockPath := filepath.Join(codexHome, runtimeHomeResidentLockFile)
	resLock, err := acquireVerifiedHomeLock(codexHome, runtimeHomeResidentLockFile)
	if err != nil {
		t.Fatal(err)
	}
	defer ReleaseRuntimeHomeLock(resLock)
	_ = os.Chtimes(resLockPath, twoDaysAgo, twoDaysAgo)
	_ = os.Chtimes(codexHome, twoDaysAgo, twoDaysAgo)

	// Directly exercise acquireMaintenanceHomeLocks when step 1 (.runtime_lock)
	// creates a new lock and step 2 (.resident_lock) is busy.
	locks, active, err := acquireMaintenanceHomeLocks(codexHome)
	if err != nil || !active || locks != nil {
		t.Fatalf("acquireMaintenanceHomeLocks = (locks=%v, active=%v, err=%v), want (nil, true, nil)", locks, active, err)
	}

	// No stray .runtime_lock may remain, and effective age must stay 48h.
	if _, err := os.Lstat(filepath.Join(codexHome, runtimeHomeLockFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("stray .runtime_lock left behind after busy .resident_lock: err=%v", err)
	}
	dirInfo, err := os.Lstat(codexHome)
	if err != nil {
		t.Fatal(err)
	}
	gotUsed := runtimeHomeLastUsed(codexHome, dirInfo)
	if now.Sub(gotUsed) < 47*time.Hour {
		t.Fatalf("busy second lock reset home age: lastUsed=%v now=%v", gotUsed, now)
	}
}

func TestPruneTrimDoesNotOverwriteUntouchedAncestors(t *testing.T) {
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Now()
	threeDaysAgo := now.Add(-72 * time.Hour)

	agyHome := makeRealisticAntigravityHome(t, root, "5002", 2048, 1024, 8192, 0, 0, threeDaysAgo)
	geminiDir := filepath.Join(agyHome, "gemini")
	appDataDir := filepath.Join(geminiDir, "antigravity-cli")
	brainDir := filepath.Join(appDataDir, "brain")

	var touched atomic.Bool
	freshTime := now.Truncate(time.Second)
	setTestTrimLockHook(t, func(homePath string) {
		if filepath.Clean(homePath) != filepath.Clean(agyHome) || !touched.CompareAndSwap(false, true) {
			return
		}
		// Simulate a concurrent writer updating untouched ancestor directories
		// (gemini / antigravity-cli) while brain/conv-1/scratch is being trimmed.
		_ = os.Chtimes(geminiDir, freshTime, freshTime)
		_ = os.Chtimes(appDataDir, freshTime, freshTime)
	})

	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"antigravity"}
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !touched.Load() {
		t.Fatal("hook did not run")
	}
	if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 8192 {
		t.Fatalf("expected scratch to be trimmed, got %+v", report)
	}
	for _, p := range []string{geminiDir, appDataDir} {
		info, err := os.Stat(p)
		if err != nil {
			t.Fatal(err)
		}
		if info.ModTime().Before(freshTime.Add(-time.Second)) {
			t.Fatalf("untouched ancestor %s mtime overwritten: got %v, want >= %v", p, info.ModTime(), freshTime)
		}
	}
	// brainDir itself was untouched by scratch removal and stays at its original mtime.
	brainInfo, err := os.Stat(brainDir)
	if err != nil {
		t.Fatal(err)
	}
	if brainInfo.ModTime().After(threeDaysAgo.Add(time.Minute)) {
		t.Fatalf("untouched brain dir mtime unexpectedly bumped: %v", brainInfo.ModTime())
	}
}

func makeDSHHome(t *testing.T, root, hexTag string, stateBytes, patchBytes, diagBytes int, mt time.Time) string {
	t.Helper()
	dir := filepath.Join(root, "dsh", strings.Repeat(hexTag, 64/len(hexTag)))
	if err := os.MkdirAll(filepath.Join(dir, "dsh"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeTimedFile(t, filepath.Join(dir, "dsh", "state.json"), bytes.Repeat([]byte("S"), stateBytes), 0o600, mt)
	if patchBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, "dsh", DSHOverlayPatchFileName), bytes.Repeat([]byte("P"), patchBytes), 0o600, mt)
	}
	if diagBytes > 0 {
		writeTimedFile(t, filepath.Join(dir, runtimeHomeDiagnosticsLogFile), bytes.Repeat([]byte("D"), diagBytes), 0o600, mt)
	}
	_ = os.Chtimes(filepath.Join(dir, "dsh"), mt, mt)
	_ = os.Chtimes(dir, mt, mt)
	return dir
}

func TestPruneDSHDryRunLiveParityDiagnosticsHonorBloatAgeAndMinKeepExpired(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

	t.Run("dry_run_and_live_agree_on_budget_and_eviction", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		// Home has 4 B state + 5 B patch = 9 B. MaxBytesPerProvider = 5 B:
		// after trimming the 5 B patch, 4 B <= 5 B so the home must NOT be evicted.
		makeDSHHome(t, root, "6001", 4, 5, 0, now.Add(-2*time.Hour))

		opts := RuntimeHomePruneOptions{
			Providers:           []string{"dsh"},
			MaxBytesPerProvider: 5,
			MinKeepPerProvider:  0,
			DryRun:              true,
			Now:                 func() time.Time { return now },
		}
		dryReport, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if dryReport.TotalTrimmedDirs != 1 || dryReport.TotalTrimmedBytes != 5 || dryReport.TotalRemovedDirs != 0 || dryReport.TotalAfterDirs != 1 || dryReport.TotalAfterBytes != 4 {
			t.Fatalf("dry DSH report = %+v, want TrimmedDirs=1 TrimmedBytes=5 RemovedDirs=0 AfterDirs=1 AfterBytes=4", dryReport)
		}

		opts.DryRun = false
		liveReport, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if liveReport.TotalTrimmedDirs != dryReport.TotalTrimmedDirs ||
			liveReport.TotalTrimmedBytes != dryReport.TotalTrimmedBytes ||
			liveReport.TotalRemovedDirs != dryReport.TotalRemovedDirs ||
			liveReport.TotalAfterDirs != dryReport.TotalAfterDirs ||
			liveReport.TotalAfterBytes != dryReport.TotalAfterBytes {
			t.Fatalf("DSH dry/live diverged:\ndry=%+v\nlive=%+v", dryReport, liveReport)
		}
	})

	t.Run("diagnostics_respect_bloat_trim_idle_age_on_dsh", func(t *testing.T) {
		for _, tc := range []struct {
			name     string
			trimAge  time.Duration
			wantDiag bool
		}{
			{name: "disabled_zero", trimAge: 0, wantDiag: true},
			{name: "longer_than_idle_72h", trimAge: 72 * time.Hour, wantDiag: true},
		} {
			t.Run(tc.name, func(t *testing.T) {
				root := filepath.Join(t.TempDir(), "runtime-homes")
				home := makeDSHHome(t, root, "6002", 16, 8, 64, now.Add(-48*time.Hour))
				report, err := PruneRuntimeHomes(root, RuntimeHomePruneOptions{
					Providers:        []string{"dsh"},
					BloatTrimIdleAge: tc.trimAge,
					RecentProtectAge: 24 * time.Hour,
					Now:              func() time.Time { return now },
				}, nil)
				if err != nil {
					t.Fatal(err)
				}
				if report.TotalTrimmedBytes != 8 {
					t.Fatalf("trimmed = %d, want 8 (patch only)", report.TotalTrimmedBytes)
				}
				if _, err := os.Lstat(filepath.Join(home, "dsh", DSHOverlayPatchFileName)); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("expected legacy DSH patch removed, err=%v", err)
				}
				if _, err := os.Stat(filepath.Join(home, runtimeHomeDiagnosticsLogFile)); (err == nil) != tc.wantDiag {
					t.Fatalf("runner-diagnostics.log exists=%v, want %v", err == nil, tc.wantDiag)
				}
			})
		}
	})

	t.Run("expired_min_keep_dsh_homes_clean_crash_patch_in_dry_and_live", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		homes := make([]string, 5)
		for i := range 5 {
			homes[i] = makeDSHHome(t, root, fmt.Sprintf("61%02x", i+1), 32, 10, 0, now.Add(-time.Duration(9+i)*24*time.Hour))
		}
		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"dsh"}
		opts.DryRun = true
		opts.Now = func() time.Time { return now }
		dry, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if dry.TotalTrimmedDirs != 4 || dry.TotalTrimmedBytes != 40 || dry.TotalRemovedDirs != 1 || dry.TotalAfterDirs != 4 {
			t.Fatalf("dry MinKeep expired DSH = %+v, want TrimmedDirs=4 TrimmedBytes=40 RemovedDirs=1 AfterDirs=4", dry)
		}

		opts.DryRun = false
		live, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if live.TotalTrimmedDirs != dry.TotalTrimmedDirs || live.TotalTrimmedBytes != dry.TotalTrimmedBytes ||
			live.TotalRemovedDirs != dry.TotalRemovedDirs || live.TotalAfterDirs != dry.TotalAfterDirs {
			t.Fatalf("live vs dry mismatch: dry=%+v live=%+v", dry, live)
		}
		for i := range 4 {
			if _, err := os.Lstat(filepath.Join(homes[i], "dsh", DSHOverlayPatchFileName)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("retained expired DSH home %d kept stale patch: err=%v", i, err)
			}
		}
		if _, err := os.Lstat(homes[4]); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("5th expired DSH home should have been evicted: err=%v", err)
		}
	})
}

func TestRuntimeHomeLastUsedRejectsSymlinksAndDetectsInPlaceUpdates(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	threeDaysAgo := now.Add(-72 * time.Hour)
	fiveMinAgo := now.Add(-5 * time.Minute)

	// 1. In-place .db and .md writes with old parent directory mtimes must be detected as fresh.
	root := filepath.Join(t.TempDir(), "runtime-homes")
	agyHome := makeRealisticAntigravityHome(t, root, "7001", 2048, 1024, 0, 0, 0, threeDaysAgo)
	dbPath := filepath.Join(agyHome, "gemini", "antigravity-cli", "conversations", "conv-1.pb")
	writeTimedFile(t, dbPath, bytes.Repeat([]byte("U"), 2048), 0o600, fiveMinAgo)
	// Keep parent directory mtime old to mirror in-place SQLite/file writes.
	_ = os.Chtimes(filepath.Dir(dbPath), threeDaysAgo, threeDaysAgo)
	_ = os.Chtimes(agyHome, threeDaysAgo, threeDaysAgo)

	dirInfo, err := os.Lstat(agyHome)
	if err != nil {
		t.Fatal(err)
	}
	if got := runtimeHomeLastUsed(agyHome, dirInfo); !got.Equal(fiveMinAgo) {
		t.Fatalf("in-place conversation DB write missed: lastUsed=%v, want %v", got, fiveMinAgo)
	}

	agyMDHome := makeRealisticAntigravityHome(t, root, "7002", 2048, 1024, 0, 0, 0, threeDaysAgo)
	mdPath := filepath.Join(agyMDHome, "gemini", "antigravity-cli", "brain", "conv-1", "plan.md")
	writeTimedFile(t, mdPath, []byte("# updated plan"), 0o600, fiveMinAgo)
	_ = os.Chtimes(filepath.Dir(mdPath), threeDaysAgo, threeDaysAgo)
	_ = os.Chtimes(agyMDHome, threeDaysAgo, threeDaysAgo)
	mdInfo, err := os.Lstat(agyMDHome)
	if err != nil {
		t.Fatal(err)
	}
	if got := runtimeHomeLastUsed(agyMDHome, mdInfo); !got.Equal(fiveMinAgo) {
		t.Fatalf("in-place brain plan.md write missed: lastUsed=%v, want %v", got, fiveMinAgo)
	}

	// 2. Disposable scratch/logs_2 writes must NOT mask real idle age.
	codexBloatOnly := makeRealisticCodexHome(t, root, "7003", 4096, 0, 1024, 1024, 1024, 0, threeDaysAgo)
	_ = os.Chtimes(filepath.Join(codexBloatOnly, "logs_2.sqlite"), fiveMinAgo, fiveMinAgo)
	_ = os.Chtimes(codexBloatOnly, threeDaysAgo, threeDaysAgo)
	bloatInfo, err := os.Lstat(codexBloatOnly)
	if err != nil {
		t.Fatal(err)
	}
	if got := runtimeHomeLastUsed(codexBloatOnly, bloatInfo); !got.Equal(threeDaysAgo) {
		t.Fatalf("disposable logs_2.sqlite mtime masked real idle age: got=%v, want %v", got, threeDaysAgo)
	}

	if runtime.GOOS == "windows" {
		return
	}

	// 3. Symlinked intermediate `gemini` dir and symlinked `runner-diagnostics.log` must be ignored.
	outside := t.TempDir()
	freshOutsideDir := filepath.Join(outside, "fresh-gemini")
	if err := os.MkdirAll(filepath.Join(freshOutsideDir, "antigravity-cli", "conversations"), 0o700); err != nil {
		t.Fatal(err)
	}
	writeTimedFile(t, filepath.Join(freshOutsideDir, "antigravity-cli", antigravityOAuthTokenFile), []byte("tok"), 0o600, fiveMinAgo)
	freshOutsideFile := filepath.Join(outside, "fresh.log")
	writeTimedFile(t, freshOutsideFile, []byte("fresh"), 0o600, fiveMinAgo)

	symlinkGeminiHome := filepath.Join(root, "antigravity", strings.Repeat("7004", 16))
	if err := os.MkdirAll(symlinkGeminiHome, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(freshOutsideDir, filepath.Join(symlinkGeminiHome, "gemini")); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(symlinkGeminiHome, threeDaysAgo, threeDaysAgo)
	sgInfo, err := os.Lstat(symlinkGeminiHome)
	if err != nil {
		t.Fatal(err)
	}
	if got := runtimeHomeLastUsed(symlinkGeminiHome, sgInfo); !got.Equal(threeDaysAgo) {
		t.Fatalf("symlinked gemini directory masked idle age: got=%v, want %v", got, threeDaysAgo)
	}

	codexSymlinkDiag := makeRealisticCodexHome(t, root, "7005", 8192, 0, 1024, 1024, 1024, 0, threeDaysAgo)
	if err := os.Symlink(freshOutsideFile, filepath.Join(codexSymlinkDiag, runtimeHomeDiagnosticsLogFile)); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(codexSymlinkDiag, threeDaysAgo, threeDaysAgo)
	cdInfo, err := os.Lstat(codexSymlinkDiag)
	if err != nil {
		t.Fatal(err)
	}
	if got := runtimeHomeLastUsed(codexSymlinkDiag, cdInfo); !got.Equal(threeDaysAgo) {
		t.Fatalf("symlinked runner-diagnostics.log masked idle age: got=%v, want %v", got, threeDaysAgo)
	}

	// Confirm Codex logs_2.sqlite is still trimmed despite symlinked runner-diagnostics.log.
	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"codex"}
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalTrimmedDirs != 2 || report.TotalTrimmedBytes != 4096+8192 {
		t.Fatalf("codex trim with symlinked diag = %+v, want TrimmedDirs=2 TrimmedBytes=12288", report)
	}
	if _, err := os.Stat(freshOutsideFile); err != nil {
		t.Fatalf("outside symlink target was touched: %v", err)
	}
}

func TestPruneUnsearchable0444ScratchDirCleanedAndCounted(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("0444 unsearchable directory semantics are Unix-specific")
	}
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	old := now.Add(-3 * time.Hour)

	t.Run("nested_0444_subdir_inside_scratch", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		agyHome := makeRealisticAntigravityHome(t, root, "8001", 1024, 512, 0, 0, 0, old)
		convDir := filepath.Join(agyHome, "gemini", "antigravity-cli", "brain", "conv-1")
		sealedSub := filepath.Join(convDir, "scratch", "sealed")
		if err := os.MkdirAll(sealedSub, 0o700); err != nil {
			t.Fatal(err)
		}
		writeTimedFile(t, filepath.Join(sealedSub, "pack.idx"), []byte("12345678901"), 0o444, old)
		_ = os.Chtimes(sealedSub, old, old)
		_ = os.Chtimes(filepath.Join(convDir, "scratch"), old, old)
		_ = os.Chtimes(convDir, old, old)
		_ = os.Chtimes(agyHome, old, old)
		if err := os.Chmod(sealedSub, 0o444); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(sealedSub, 0o700) })

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.Now = func() time.Time { return now }
		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 11 || report.TotalFreedBytes != 11 {
			t.Fatalf("unsearchable 0444 subdir report = %+v, want TrimmedDirs=1 TrimmedBytes=11 FreedBytes=11", report)
		}
		if _, err := os.Lstat(filepath.Join(convDir, "scratch")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unsearchable 0444 scratch dir was not removed: err=%v", err)
		}
	})

	t.Run("scratch_root_itself_0444", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		agyHome := makeRealisticAntigravityHome(t, root, "8002", 1024, 512, 0, 0, 0, old)
		convDir := filepath.Join(agyHome, "gemini", "antigravity-cli", "brain", "conv-1")
		scratchDir := filepath.Join(convDir, "scratch")
		if err := os.MkdirAll(scratchDir, 0o700); err != nil {
			t.Fatal(err)
		}
		writeTimedFile(t, filepath.Join(scratchDir, "blob.bin"), []byte("abcdefghijk"), 0o444, old)
		_ = os.Chtimes(scratchDir, old, old)
		_ = os.Chtimes(convDir, old, old)
		_ = os.Chtimes(agyHome, old, old)
		if err := os.Chmod(scratchDir, 0o444); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(scratchDir, 0o700) })

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.Now = func() time.Time { return now }
		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 11 || report.TotalFreedBytes != 11 {
			t.Fatalf("unsearchable 0444 scratch root report = %+v, want TrimmedDirs=1 TrimmedBytes=11 FreedBytes=11", report)
		}
		if _, err := os.Lstat(scratchDir); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("0444 scratch root was not removed: err=%v", err)
		}
	})
}

func makeMinimalAntigravityHome(t *testing.T, root, hexTag string, dbBytes, scratchBytes int, mt time.Time) string {
	t.Helper()
	dir := filepath.Join(root, "antigravity", strings.Repeat(hexTag, 64/len(hexTag)))
	convDir := filepath.Join(dir, "gemini", "antigravity-cli", "conversations")
	brainConv := filepath.Join(dir, "gemini", "antigravity-cli", "brain", "conv-1")
	if err := os.MkdirAll(convDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(brainConv, 0o700); err != nil {
		t.Fatal(err)
	}
	if dbBytes > 0 {
		writeTimedFile(t, filepath.Join(convDir, "c.db"), bytes.Repeat([]byte("D"), dbBytes), 0o600, mt)
	}
	if scratchBytes > 0 {
		writeTimedFile(t, filepath.Join(brainConv, "scratch", "tmp.bin"), bytes.Repeat([]byte("S"), scratchBytes), 0o600, mt)
	}
	for _, p := range []string{
		filepath.Join(brainConv, "scratch"),
		brainConv,
		filepath.Join(dir, "gemini", "antigravity-cli", "brain"),
		convDir,
		filepath.Join(dir, "gemini", "antigravity-cli"),
		filepath.Join(dir, "gemini"),
		dir,
	} {
		_ = os.Chtimes(p, mt, mt)
	}
	return dir
}

func TestPruneOverlappingSweepsPreserveHealthySessionsAndAccounting(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)

	t.Run("overlap_during_phase1_trim", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		// 5 homes: 3 fresh (10+10+12 = 32 B) + 40h (18 B DB + 512 B scratch) + 50h (18 B DB + 2 MiB scratch).
		// Remaining total after both trims == 32 + 18 + 18 == 68 B (<< 2 MiB cap).
		const bigScratch = 2 << 20
		makeMinimalAntigravityHome(t, root, "9001", 10, 0, now.Add(-10*time.Minute))
		makeMinimalAntigravityHome(t, root, "9002", 10, 0, now.Add(-15*time.Minute))
		makeMinimalAntigravityHome(t, root, "9003", 12, 0, now.Add(-20*time.Minute))
		home40h := makeMinimalAntigravityHome(t, root, "9004", 18, 512, now.Add(-40*time.Hour))
		home50h := makeMinimalAntigravityHome(t, root, "9005", 18, bigScratch, now.Add(-50*time.Hour))

		baseOpts := DefaultRuntimeHomePruneOptions()
		baseOpts.Providers = []string{"antigravity"}
		baseOpts.MaxBytesPerProvider = bigScratch
		baseOpts.MinKeepPerProvider = 4
		baseOpts.Now = func() time.Time { return now }

		var sweepBReport RuntimeHomePruneReport
		var sweepBErr error
		var ranSweepB atomic.Bool
		setTestTrimLockHook(t, func(homePath string) {
			if filepath.Clean(homePath) != filepath.Clean(home40h) || !ranSweepB.CompareAndSwap(false, true) {
				return
			}
			// Sweep B runs while Sweep A holds home40h's locks: Sweep B skips
			// locked home40h and trims the 2 MiB scratch from home50h.
			sweepBReport, sweepBErr = PruneRuntimeHomes(root, baseOpts, nil)
		})

		sweepAReport, err := PruneRuntimeHomes(root, baseOpts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if !ranSweepB.Load() || sweepBErr != nil {
			t.Fatalf("Sweep B failed: ran=%v err=%v", ranSweepB.Load(), sweepBErr)
		}
		if sweepBReport.TotalTrimmedBytes != bigScratch || sweepBReport.TotalFreedBytes != bigScratch || sweepBReport.TotalRemovedDirs != 0 {
			t.Fatalf("Sweep B report = %+v, want TrimmedBytes=%d FreedBytes=%d RemovedDirs=0", sweepBReport, bigScratch, bigScratch)
		}

		// Sweep A must preserve ALL 5 homes & both DBs, credit ONLY its own 512 B,
		// and report exact remaining disk bytes == 68 B.
		if sweepAReport.TotalAfterDirs != 5 || sweepAReport.TotalRemovedDirs != 0 {
			t.Fatalf("Sweep A evicted healthy homes: %+v", sweepAReport)
		}
		if sweepAReport.TotalTrimmedBytes != 512 || sweepAReport.TotalFreedBytes != 512 {
			t.Fatalf("Sweep A double-credited or miscounted freed bytes: %+v (want 512)", sweepAReport)
		}
		diskBytes := actualRegularBytesOnDisk(t, root)
		if diskBytes != 68 || sweepAReport.TotalAfterBytes != 68 {
			t.Fatalf("final bytes mismatch: disk=%d report.AfterBytes=%d, want 68", diskBytes, sweepAReport.TotalAfterBytes)
		}
		for _, db := range []string{
			filepath.Join(home40h, "gemini", "antigravity-cli", "conversations", "c.db"),
			filepath.Join(home50h, "gemini", "antigravity-cli", "conversations", "c.db"),
		} {
			if data, readErr := os.ReadFile(db); readErr != nil || len(data) != 18 {
				t.Fatalf("conversation DB damaged: %s len=%d err=%v", db, len(data), readErr)
			}
		}
	})

	t.Run("overlap_between_phase1_and_phase2_aborts_byte_eviction", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		// Sweep A has BloatTrimIdleAge=0 (no Phase 1 trim), sees home50h over cap,
		// and enters Phase 2; BeforeRemove simulates Sweep B trimming home50h's
		// 2 MiB scratch before commit, bringing kept+home50h down to 68 B <= cap.
		const bigScratch = 2 << 20
		makeMinimalAntigravityHome(t, root, "9101", 10, 0, now.Add(-10*time.Minute))
		makeMinimalAntigravityHome(t, root, "9102", 10, 0, now.Add(-15*time.Minute))
		makeMinimalAntigravityHome(t, root, "9103", 12, 0, now.Add(-20*time.Minute))
		makeMinimalAntigravityHome(t, root, "9104", 18, 0, now.Add(-40*time.Hour))
		home50h := makeMinimalAntigravityHome(t, root, "9105", 18, bigScratch, now.Add(-50*time.Hour))

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.MaxBytesPerProvider = bigScratch
		opts.MinKeepPerProvider = 4
		opts.BloatTrimIdleAge = 0
		opts.Now = func() time.Time { return now }
		opts.BeforeRemove = func(provider, homePath string) error {
			if filepath.Clean(homePath) == filepath.Clean(home50h) {
				// Simulate concurrent trim removing the 2 MiB scratch file.
				_ = os.RemoveAll(filepath.Join(home50h, "gemini", "antigravity-cli", "brain", "conv-1", "scratch"))
				_ = os.Chtimes(filepath.Join(home50h, "gemini", "antigravity-cli", "brain", "conv-1"), now.Add(-50*time.Hour), now.Add(-50*time.Hour))
			}
			return nil
		}

		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalRemovedDirs != 0 || report.TotalAfterDirs != 5 || report.TotalFreedBytes != 0 {
			t.Fatalf("Phase 2 should abort byte-cap eviction after size shrunk: %+v", report)
		}
		diskBytes := actualRegularBytesOnDisk(t, root)
		if diskBytes != 68 || report.TotalAfterBytes != 68 {
			t.Fatalf("final bytes mismatch: disk=%d report.AfterBytes=%d, want 68", diskBytes, report.TotalAfterBytes)
		}
	})
}

func TestPruneEvictBeforeRemoveReplacementAndInPlaceUpdatePreserved(t *testing.T) {
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	expired := now.Add(-10 * 24 * time.Hour)

	t.Run("directory_replaced_during_before_remove_is_preserved", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("renaming a directory with open handles inside is Unix-specific")
		}
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeMinimalAntigravityHome(t, root, "9201", 32, 0, expired)
		movedAside := filepath.Join(t.TempDir(), "old-home")

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.MinKeepPerProvider = 0
		opts.Now = func() time.Time { return now }
		opts.BeforeRemove = func(provider, homePath string) error {
			// Replace live path with a brand-new directory and fresh DB.
			if err := os.Rename(homePath, movedAside); err != nil {
				return err
			}
			freshDB := filepath.Join(homePath, "gemini", "antigravity-cli", "conversations", "c.db")
			if err := os.MkdirAll(filepath.Dir(freshDB), 0o700); err != nil {
				return err
			}
			return os.WriteFile(freshDB, []byte("replacement-fresh-db"), 0o600)
		}

		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalRemovedDirs != 0 {
			t.Fatalf("replacement directory was evicted: %+v", report)
		}
		data, err := os.ReadFile(filepath.Join(home, "gemini", "antigravity-cli", "conversations", "c.db"))
		if err != nil || string(data) != "replacement-fresh-db" {
			t.Fatalf("replacement DB lost: data=%q err=%v", data, err)
		}
	})

	t.Run("in_place_db_update_during_before_remove_aborts_eviction", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeMinimalAntigravityHome(t, root, "9202", 32, 0, expired)
		dbPath := filepath.Join(home, "gemini", "antigravity-cli", "conversations", "c.db")

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.MinKeepPerProvider = 0
		opts.Now = func() time.Time { return now }
		opts.BeforeRemove = func(provider, homePath string) error {
			writeTimedFile(t, dbPath, []byte("in-place-updated-db-payload"), 0o600, now.Add(-time.Minute))
			_ = os.Chtimes(filepath.Dir(dbPath), expired, expired)
			return nil
		}

		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalRemovedDirs != 0 {
			t.Fatalf("updated home was evicted: %+v", report)
		}
		data, err := os.ReadFile(dbPath)
		if err != nil || string(data) != "in-place-updated-db-payload" {
			t.Fatalf("updated DB lost: data=%q err=%v", data, err)
		}
		if diskBytes := actualRegularBytesOnDisk(t, root); report.TotalAfterBytes != diskBytes {
			t.Fatalf("TotalAfterBytes = %d, want diskBytes %d", report.TotalAfterBytes, diskBytes)
		}
	})

	t.Run("unix_mismatched_detached_staging_inode_not_deleted", func(t *testing.T) {
		if runtime.GOOS == "windows" {
			t.Skip("Unix rename staging check")
		}
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeMinimalAntigravityHome(t, root, "9203", 32, 0, expired)
		decoyAside := filepath.Join(t.TempDir(), "real-detached")

		setTestAfterEvictDetachHook(t, func(homePath, stagingPath string) {
			// Swap stagingPath with a different directory inode before delete.
			if err := os.Rename(stagingPath, decoyAside); err != nil {
				return
			}
			_ = os.MkdirAll(filepath.Join(stagingPath, "keep"), 0o700)
			_ = os.WriteFile(filepath.Join(stagingPath, "keep", "precious.txt"), []byte("must-survive"), 0o600)
		})

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.MinKeepPerProvider = 0
		opts.Now = func() time.Time { return now }
		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalRemovedDirs != 0 {
			t.Fatalf("mismatched staging inode should abort removal: %+v", report)
		}
		data, err := os.ReadFile(filepath.Join(home, "keep", "precious.txt"))
		if err != nil || string(data) != "must-survive" {
			t.Fatalf("mismatched directory was deleted instead of restored/preserved: data=%q err=%v", data, err)
		}
	})
}

func TestPruneExpiredHomeHardlinkModePreserved(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX hard-link permission preservation is Unix-specific")
	}
	root := filepath.Join(t.TempDir(), "runtime-homes")
	outside := t.TempDir()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	nineDaysAgo := now.Add(-9 * 24 * time.Hour)

	externalPack := filepath.Join(outside, "git-pack.pack")
	if err := os.WriteFile(externalPack, bytes.Repeat([]byte("G"), 4096), 0o444); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(externalPack, 0o444); err != nil {
		t.Fatal(err)
	}

	expiredHome := makeMinimalAntigravityHome(t, root, "9301", 64, 0, nineDaysAgo)
	packDir := filepath.Join(expiredHome, "gemini", "antigravity-cli", "brain", "conv-1", "scratch", "pack")
	if err := os.MkdirAll(packDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(externalPack, filepath.Join(packDir, "pack-hardlink.pack")); err != nil {
		t.Fatal(err)
	}
	_ = os.Chtimes(filepath.Join(expiredHome, "gemini", "antigravity-cli", "brain", "conv-1", "scratch"), nineDaysAgo, nineDaysAgo)
	_ = os.Chtimes(filepath.Join(expiredHome, "gemini", "antigravity-cli", "brain", "conv-1"), nineDaysAgo, nineDaysAgo)
	_ = os.Chtimes(expiredHome, nineDaysAgo, nineDaysAgo)
	if err := os.Chmod(packDir, 0o555); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(packDir, 0o700) })

	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"antigravity"}
	opts.MinKeepPerProvider = 0
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalRemovedDirs != 1 || report.TotalAfterDirs != 0 {
		t.Fatalf("expected expired home evicted: %+v", report)
	}
	if _, err := os.Lstat(expiredHome); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expiredHome still exists: err=%v", err)
	}
	extInfo, err := os.Stat(externalPack)
	if err != nil {
		t.Fatal(err)
	}
	if extInfo.Mode().Perm() != 0o444 {
		t.Fatalf("external hard-linked file mode mutated to %04o during whole-home eviction, want 0444", extInfo.Mode().Perm())
	}
}

func TestPruneTrimPreservesConcurrentExternalDirectTouches(t *testing.T) {
	now := time.Now()
	threeDaysAgo := now.Add(-72 * time.Hour)
	twentySixHoursAgo := now.Add(-26 * time.Hour)

	t.Run("external_home_touch_without_preexisting_locks", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeRealisticAntigravityHome(t, root, "9401", 1024, 512, 4096, 0, 0, threeDaysAgo)
		externalTime := now.Add(5 * time.Second).Truncate(time.Second)

		setTestAfterTrimMutationsHook(t, func(homePath string) {
			if filepath.Clean(homePath) == filepath.Clean(home) {
				_ = os.Chtimes(home, externalTime, externalTime)
			}
		})

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.Now = func() time.Time { return now }
		if _, err := PruneRuntimeHomes(root, opts, nil); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(home)
		if err != nil {
			t.Fatal(err)
		}
		if info.ModTime().Before(now.Add(-2 * time.Second)) {
			t.Fatalf("external home touch backdated to %v, want recent (>= %v)", info.ModTime(), now.Add(-2*time.Second))
		}
	})

	t.Run("external_home_touch_with_preexisting_locks_and_26h_diag_log", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeRealisticCodexHome(t, root, "9402", 4096, 0, 1024, 1024, 1024, 0, threeDaysAgo)
		writeTimedFile(t, filepath.Join(home, runtimeHomeDiagnosticsLogFile), bytes.Repeat([]byte("D"), 2048), 0o600, twentySixHoursAgo)
		writeTimedFile(t, filepath.Join(home, runtimeHomeLockFile), nil, 0o600, threeDaysAgo)
		writeTimedFile(t, filepath.Join(home, runtimeHomeResidentLockFile), nil, 0o600, threeDaysAgo)
		_ = os.Chtimes(home, threeDaysAgo, threeDaysAgo)
		externalTime := now.Add(5 * time.Second).Truncate(time.Second)

		setTestAfterTrimMutationsHook(t, func(homePath string) {
			if filepath.Clean(homePath) == filepath.Clean(home) {
				_ = os.Chtimes(home, externalTime, externalTime)
			}
		})

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"codex"}
		opts.Now = func() time.Time { return now }
		if _, err := PruneRuntimeHomes(root, opts, nil); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(home)
		if err != nil {
			t.Fatal(err)
		}
		if info.ModTime().Before(externalTime.Add(-time.Second)) {
			t.Fatalf("external home touch with 26h diag log backdated to %v, want >= %v", info.ModTime(), externalTime)
		}
	})

	t.Run("external_brain_conv_touch_during_scratch_trim", func(t *testing.T) {
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeRealisticAntigravityHome(t, root, "9403", 1024, 512, 4096, 0, 0, threeDaysAgo)
		convDir := filepath.Join(home, "gemini", "antigravity-cli", "brain", "conv-1")
		externalTime := now.Add(5 * time.Second).Truncate(time.Second)

		setTestBeforeScratchUnlinkHook(t, func(homePath, convName string) {
			if filepath.Clean(homePath) == filepath.Clean(home) && convName == "conv-1" {
				_ = os.Chtimes(convDir, externalTime, externalTime)
			}
		})

		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.Now = func() time.Time { return now }
		if _, err := PruneRuntimeHomes(root, opts, nil); err != nil {
			t.Fatal(err)
		}
		info, err := os.Stat(convDir)
		if err != nil {
			t.Fatal(err)
		}
		if info.ModTime().Before(now.Add(-2 * time.Second)) {
			t.Fatalf("external brain/conv-1 touch backdated to %v, want recent (>= %v)", info.ModTime(), now.Add(-2*time.Second))
		}
	})
}

func TestPruneUnsearchable0444ScratchBytesReconciledAgainstByteCap(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("0444 unsearchable directory semantics are Unix-specific")
	}
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	old := now.Add(-3 * time.Hour)

	build43ByteTree := func(t *testing.T) (string, string) {
		t.Helper()
		root := filepath.Join(t.TempDir(), "runtime-homes")
		home := makeMinimalAntigravityHome(t, root, "9501", 32, 0, old)
		convDir := filepath.Join(home, "gemini", "antigravity-cli", "brain", "conv-1")
		sealedSub := filepath.Join(convDir, "scratch", "sealed")
		if err := os.MkdirAll(sealedSub, 0o700); err != nil {
			t.Fatal(err)
		}
		writeTimedFile(t, filepath.Join(sealedSub, "pack.idx"), []byte("12345678901"), 0o444, old)
		_ = os.Chtimes(sealedSub, old, old)
		_ = os.Chtimes(filepath.Join(convDir, "scratch"), old, old)
		_ = os.Chtimes(convDir, old, old)
		_ = os.Chtimes(home, old, old)
		if err := os.Chmod(sealedSub, 0o444); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(sealedSub, 0o700) })
		return root, home
	}

	t.Run("retained_reports_exact_32_remaining_not_21", func(t *testing.T) {
		root, _ := build43ByteTree(t)
		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.MaxBytesPerProvider = 50
		opts.MinKeepPerProvider = 0
		opts.Now = func() time.Time { return now }
		report, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 11 || report.TotalFreedBytes != 11 {
			t.Fatalf("unexpected trim stats: %+v", report)
		}
		if report.TotalAfterBytes != 32 || actualRegularBytesOnDisk(t, root) != 32 {
			t.Fatalf("AfterBytes = %d disk=%d, want exact 32 (not 21)", report.TotalAfterBytes, actualRegularBytesOnDisk(t, root))
		}
	})

	t.Run("28_byte_cap_evicts_32_byte_remainder_matching_dry_run", func(t *testing.T) {
		root, home := build43ByteTree(t)
		opts := DefaultRuntimeHomePruneOptions()
		opts.Providers = []string{"antigravity"}
		opts.MaxBytesPerProvider = 28
		opts.MinKeepPerProvider = 0
		opts.DryRun = true
		opts.Now = func() time.Time { return now }
		dry, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if dry.TotalRemovedDirs != 1 || dry.TotalAfterDirs != 0 {
			t.Fatalf("dry run at 28 B cap = %+v, want RemovedDirs=1 AfterDirs=0", dry)
		}

		opts.DryRun = false
		live, err := PruneRuntimeHomes(root, opts, nil)
		if err != nil {
			t.Fatal(err)
		}
		if live.TotalRemovedDirs != 1 || live.TotalAfterDirs != 0 || live.TotalAfterBytes != 0 {
			t.Fatalf("live at 28 B cap = %+v, want RemovedDirs=1 AfterDirs=0 AfterBytes=0", live)
		}
		if _, err := os.Lstat(home); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("home exceeding 28 B cap should have been evicted: err=%v", err)
		}
	})
}

func TestPruneRetainedParentPreservesStickyMode01555(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX sticky bit is Unix-specific")
	}
	root := filepath.Join(t.TempDir(), "runtime-homes")
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	old := now.Add(-3 * time.Hour)

	home := makeRealisticAntigravityHome(t, root, "9601", 1024, 512, 2048, 0, 0, old)
	convDir := filepath.Join(home, "gemini", "antigravity-cli", "brain", "conv-1")
	wantMode := os.ModeSticky | 0o555
	if err := os.Chmod(convDir, wantMode); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Chmod(convDir, 0o700) })

	opts := DefaultRuntimeHomePruneOptions()
	opts.Providers = []string{"antigravity"}
	opts.Now = func() time.Time { return now }
	report, err := PruneRuntimeHomes(root, opts, nil)
	if err != nil {
		t.Fatal(err)
	}
	if report.TotalTrimmedDirs != 1 || report.TotalTrimmedBytes != 2048 {
		t.Fatalf("unexpected report: %+v", report)
	}
	if _, err := os.Lstat(filepath.Join(convDir, "scratch")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("scratch under sticky 01555 parent was not removed: err=%v", err)
	}
	info, err := os.Stat(convDir)
	if err != nil {
		t.Fatal(err)
	}
	gotMode := info.Mode() & unixChmodModeMask
	if gotMode != wantMode {
		t.Fatalf("sticky parent mode = %v (%#o), want %v (%#o)", gotMode, gotMode, wantMode, wantMode)
	}
}

func TestPruneRuntimeHomesKeepsUnreadableSessionHistory(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("requires POSIX directory permissions")
	}
	now := time.Now()
	for _, stage := range []string{"preview", "execute", "before-remove"} {
		t.Run(stage, func(t *testing.T) {
			root := filepath.Join(t.TempDir(), "runtime-homes")
			home := makeRealisticCodexHome(t, root, "ca01", 4096, 0, 32, 32, 32, 0, now.Add(-10*24*time.Hour))
			dir := filepath.Join(home, "sessions", "2026")
			rollout := filepath.Join(dir, "12", "25", "rollout-1.jsonl")
			hide := func() {
				writeTimedFile(t, rollout, []byte("fresh session"), 0o600, now)
				if err := os.Chmod(dir, 0); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(dir, 0o700) })
				if _, err := os.ReadDir(dir); !errors.Is(err, os.ErrPermission) {
					t.Skip("test user can read restricted directories")
				}
			}
			opts := DefaultRuntimeHomePruneOptions()
			opts.MinKeepPerProvider = 0
			opts.DryRun = stage == "preview"
			if stage == "before-remove" {
				opts.BeforeRemove = func(_, _ string) error { hide(); return nil }
			} else {
				hide()
			}
			report, err := PruneRuntimeHomes(root, opts, nil)
			if err != nil {
				t.Fatal(err)
			}
			if report.TotalRemovedDirs != 0 || report.TotalAfterDirs != 1 || report.TotalFreedBytes != 0 {
				t.Errorf("incomplete session scan allowed removal: %+v", report)
			}
			if err := os.Chmod(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			if data, err := os.ReadFile(rollout); err != nil || string(data) != "fresh session" {
				t.Fatalf("lost session: %q, %v", data, err)
			}
		})
	}
}
