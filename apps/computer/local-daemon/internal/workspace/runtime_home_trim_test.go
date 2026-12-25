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
