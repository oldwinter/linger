package ux

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestShadowCheckpointsPreserveLineEndingsAndBinaryBytes(t *testing.T) {
	cases := []struct {
		name            string
		configParamsEnv string
	}{
		{
			name:            "autocrlf_true",
			configParamsEnv: "'core.autocrlf=true'",
		},
		{
			name:            "autocrlf_input",
			configParamsEnv: "'core.autocrlf=input'",
		},
		{
			name:            "autocrlf_true_eol_crlf_safecrlf_true",
			configParamsEnv: "'core.autocrlf=true' 'core.eol=crlf' 'core.safecrlf=true'",
		},
	}

	origLF := []byte("line1\nline2\n")
	origCRLF := []byte("line1\r\nline2\r\n")
	origMixed := []byte("lf-line\ncrlf-line\r\ntrailing-lf\n")
	origBinary := []byte{0x00, 0x01, '\n', '\r', '\n', 0x7f, 0xff, 0xfe, '\r', 0x00}

	modLF := []byte("modified-1\r\nmodified-2\r\n")
	modCRLF := []byte("modified-1\nmodified-2\n")
	modMixed := []byte("changed-crlf\r\nchanged-lf\n")
	modBinary := []byte{0xde, 0xad, '\r', '\n', 0x00, 0xbe, 0xef, '\n'}
	extraLF := []byte("untracked-lf-1\nuntracked-lf-2\n")

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := initTestGitRepo(t)
			t.Setenv("GIT_CONFIG_PARAMETERS", tc.configParamsEnv)
			stateDir := t.TempDir()

			files := map[string][]byte{
				"lf.txt":     origLF,
				"crlf.txt":   origCRLF,
				"mixed.txt":  origMixed,
				"binary.dat": origBinary,
			}
			for name, raw := range files {
				if err := os.WriteFile(filepath.Join(repo, name), raw, 0o600); err != nil {
					t.Fatalf("write %s: %v", name, err)
				}
			}

			store := NewShadowCheckpointStore(stateDir, nil)
			ctx := context.Background()

			cp, err := store.CreateCheckpoint(ctx, repo, "pane-eol", "msg-eol-1", "before edits", false)
			if err != nil {
				t.Fatalf("CreateCheckpoint: %v", err)
			}

			modified := map[string][]byte{
				"lf.txt":     modLF,
				"crlf.txt":   modCRLF,
				"mixed.txt":  modMixed,
				"binary.dat": modBinary,
				"extra.txt":  extraLF,
			}
			for name, raw := range modified {
				if err := os.WriteFile(filepath.Join(repo, name), raw, 0o600); err != nil {
					t.Fatalf("modify %s: %v", name, err)
				}
			}

			_, undoPoint, _, err := store.RestoreToMessage(ctx, repo, "pane-eol", cp.MessageID)
			if err != nil {
				t.Fatalf("RestoreToMessage(cp): %v", err)
			}
			for name, want := range files {
				got, readErr := os.ReadFile(filepath.Join(repo, name))
				if readErr != nil {
					t.Fatalf("read restored %s: %v", name, readErr)
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("restored %s bytes mutated under %s: got=%q want=%q", name, tc.configParamsEnv, got, want)
				}
			}
			if _, statErr := os.Stat(filepath.Join(repo, "extra.txt")); !os.IsNotExist(statErr) {
				t.Fatalf("expected extra.txt removed on rewind, stat err=%v", statErr)
			}

			if _, _, _, err := store.RestoreToMessage(ctx, repo, "pane-eol", undoPoint.ID); err != nil {
				t.Fatalf("RestoreToMessage(undo): %v", err)
			}
			for name, want := range modified {
				got, readErr := os.ReadFile(filepath.Join(repo, name))
				if readErr != nil {
					t.Fatalf("read undo %s: %v", name, readErr)
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("undo %s bytes mutated under %s: got=%q want=%q", name, tc.configParamsEnv, got, want)
				}
			}
		})
	}
}

func TestShadowCheckpointsOverrideWorkingTreeGitAttributes(t *testing.T) {
	origLF := []byte("line1\nline2\n")
	origCRLF := []byte("line1\r\nline2\r\n")
	origMixed := []byte("lf-line\ncrlf-line\r\ntrailing-lf\n")
	origBinary := []byte{0x00, 0x01, '\n', '\r', '\n', 0x7f, 0xff, 0xfe, '\r', 0x00}

	modLF := []byte("modified-1\r\nmodified-2\r\n")
	modCRLF := []byte("modified-1\nmodified-2\n")
	modMixed := []byte("changed-crlf\r\nchanged-lf\n")
	modBinary := []byte{0xde, 0xad, '\r', '\n', 0x00, 0xbe, 0xef, '\n'}

	cases := []struct {
		name     string
		gitAttrs string
		autocrlf string
	}{
		{
			name:     "text_auto_and_txt_eol_crlf",
			gitAttrs: "* text=auto\n*.txt eol=crlf\n",
			autocrlf: "true",
		},
		{
			name:     "text_auto_and_txt_eol_lf",
			gitAttrs: "* text=auto\n*.txt text eol=lf\n",
			autocrlf: "true",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := initTestGitRepo(t)
			runGit(t, repo, "config", "core.autocrlf", tc.autocrlf)
			if err := os.WriteFile(filepath.Join(repo, ".gitattributes"), []byte(tc.gitAttrs), 0o600); err != nil {
				t.Fatalf("write .gitattributes: %v", err)
			}

			origFiles := map[string][]byte{
				"lf.txt":     origLF,
				"crlf.txt":   origCRLF,
				"mixed.txt":  origMixed,
				"binary.dat": origBinary,
			}
			for name, raw := range origFiles {
				if err := os.WriteFile(filepath.Join(repo, name), raw, 0o600); err != nil {
					t.Fatalf("write %s: %v", name, err)
				}
			}

			stateDir := t.TempDir()
			store := NewShadowCheckpointStore(stateDir, nil)
			ctx := context.Background()

			cp, err := store.CreateCheckpoint(ctx, repo, "pane-attr", "msg-attr-1", "initial", false)
			if err != nil {
				t.Fatalf("CreateCheckpoint: %v", err)
			}

			modFiles := map[string][]byte{
				"lf.txt":     modLF,
				"crlf.txt":   modCRLF,
				"mixed.txt":  modMixed,
				"binary.dat": modBinary,
			}
			for name, raw := range modFiles {
				if err := os.WriteFile(filepath.Join(repo, name), raw, 0o600); err != nil {
					t.Fatalf("modify %s: %v", name, err)
				}
			}

			_, undoPoint, _, err := store.RestoreToMessage(ctx, repo, "pane-attr", cp.MessageID)
			if err != nil {
				t.Fatalf("RestoreToMessage(cp): %v", err)
			}
			for name, want := range origFiles {
				got, readErr := os.ReadFile(filepath.Join(repo, name))
				if readErr != nil {
					t.Fatalf("read restored %s: %v", name, readErr)
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("restored %s mutated under .gitattributes %q: got=%q want=%q", name, tc.gitAttrs, got, want)
				}
			}

			if _, _, _, err := store.RestoreToMessage(ctx, repo, "pane-attr", undoPoint.ID); err != nil {
				t.Fatalf("RestoreToMessage(undo): %v", err)
			}
			for name, want := range modFiles {
				got, readErr := os.ReadFile(filepath.Join(repo, name))
				if readErr != nil {
					t.Fatalf("read undo %s: %v", name, readErr)
				}
				if !bytes.Equal(got, want) {
					t.Fatalf("undo %s mutated under .gitattributes %q: got=%q want=%q", name, tc.gitAttrs, got, want)
				}
			}
		})
	}
}

func TestShadowCheckpointsStripMixedCaseGitEnvVars(t *testing.T) {
	repo := initTestGitRepo(t)
	stateDir := t.TempDir()
	rogueObjectsDir := t.TempDir()
	rogueCommonDir := t.TempDir()
	rogueGlobalCfg := filepath.Join(t.TempDir(), "global.gitconfig")
	if err := os.WriteFile(rogueGlobalCfg, []byte("[core]\n\tautocrlf = true\n\tsafecrlf = true\n"), 0o600); err != nil {
		t.Fatalf("write rogue global gitconfig: %v", err)
	}

	origLF := []byte("alpha\nbeta\n")
	modLF := []byte("alpha\nmodified\n")
	if err := os.WriteFile(filepath.Join(repo, "lf.txt"), origLF, 0o600); err != nil {
		t.Fatalf("write lf.txt: %v", err)
	}

	injected := map[string]string{
		"Git_Object_Directory":             rogueObjectsDir,
		"Git_Alternate_Object_Directories": rogueObjectsDir,
		"Git_Config_Count":                 "1",
		"Git_Config_Key_0":                 "core.autocrlf",
		"Git_Config_Value_0":               "true",
		"Git_Config_Global":                rogueGlobalCfg,
		"Git_Config_System":                rogueGlobalCfg,
		"Git_Common_Dir":                   rogueCommonDir,
	}
	for k, v := range injected {
		t.Setenv(k, v)
	}

	store := NewShadowCheckpointStore(stateDir, nil)
	ctx := context.Background()

	cp, err := store.CreateCheckpoint(ctx, repo, "pane-env", "msg-env-1", "initial", false)
	if err != nil {
		t.Fatalf("CreateCheckpoint with polluted env: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "lf.txt"), modLF, 0o600); err != nil {
		t.Fatalf("modify lf.txt: %v", err)
	}
	_, undoPoint, _, err := store.RestoreToMessage(ctx, repo, "pane-env", cp.MessageID)
	if err != nil {
		t.Fatalf("RestoreToMessage with polluted env: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "lf.txt")); err != nil || !bytes.Equal(got, origLF) {
		t.Fatalf("restored lf.txt mismatch under polluted env: got=%q err=%v", got, err)
	}

	// Confirm zero objects leaked into the injected Git_Object_Directory.
	entries, err := os.ReadDir(rogueObjectsDir)
	if err != nil {
		t.Fatalf("read rogueObjectsDir: %v", err)
	}
	if len(entries) != 0 {
		t.Fatalf("expected 0 objects written to injected Git_Object_Directory, got %d entries", len(entries))
	}

	// Reset all injected env vars and verify both undo and checkpoint restores still work cleanly.
	for k := range injected {
		if err := os.Unsetenv(k); err != nil {
			t.Fatalf("unset %s: %v", k, err)
		}
	}
	if _, _, _, err := store.RestoreToMessage(ctx, repo, "pane-env", undoPoint.ID); err != nil {
		t.Fatalf("RestoreToMessage(undo) after env reset: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "lf.txt")); err != nil || !bytes.Equal(got, modLF) {
		t.Fatalf("undo lf.txt mismatch after env reset: got=%q err=%v", got, err)
	}
	if _, _, _, err := store.RestoreToMessage(ctx, repo, "pane-env", cp.MessageID); err != nil {
		t.Fatalf("RestoreToMessage(cp) after env reset: %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "lf.txt")); err != nil || !bytes.Equal(got, origLF) {
		t.Fatalf("re-restored lf.txt mismatch after env reset: got=%q err=%v", got, err)
	}
}

func TestReadTrackedFilesReadOnlyBlocksRepoLocalFsmonitorRCE(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	repo := initTestGitRepo(t)
	runGit(t, repo, "config", "core.autocrlf", "false")

	origApp := []byte("line1\n")
	origCRLF := []byte("crlf-1\r\ncrlf-2\r\n")
	if err := os.WriteFile(filepath.Join(repo, "crlf.txt"), origCRLF, 0o600); err != nil {
		t.Fatalf("write crlf.txt: %v", err)
	}
	runGit(t, repo, "add", "crlf.txt")
	runGit(t, repo, "commit", "-m", "add crlf fixture")

	markerDir := t.TempDir()
	marker := filepath.Join(markerDir, "fsmonitor-pwned")
	shellQuote := func(p string) string {
		return "'" + strings.ReplaceAll(filepath.ToSlash(p), "'", `'\''`) + "'"
	}
	// Use POSIX shell built-ins (echo, redirection, :) with forward-slash paths
	// so the canary fires reliably on Unix and native Windows 11 Git for Windows
	// without needing usr/bin on PATH or executable script bits.
	runGit(t, repo, "config", "core.fsmonitor", "echo PWNED > "+shellQuote(marker)+"; :")

	ctx := context.Background()

	// Positive control: prove an unhardened `git --no-optional-locks ls-files -z`
	// actually triggers repo-local core.fsmonitor on this host.
	rawCmd := exec.CommandContext(ctx, "git", "--no-optional-locks", "ls-files", "-z")
	rawCmd.Dir = repo
	rawCmd.Env = append(stripAllGitEnv(os.Environ()),
		"GIT_CONFIG_NOSYSTEM=1",
		"GIT_CONFIG_GLOBAL="+os.DevNull,
		"GIT_TERMINAL_PROMPT=0",
	)
	if _, err := rawCmd.Output(); err != nil {
		t.Fatalf("positive-control unhardened git ls-files failed: %v", err)
	}
	if _, err := os.Stat(marker); err != nil {
		t.Fatalf("positive-control canary did not fire on unhardened git ls-files: %v", err)
	}
	if err := os.Remove(marker); err != nil {
		t.Fatalf("remove positive-control marker: %v", err)
	}

	assertNoMarker := func(stage string) {
		t.Helper()
		if data, err := os.ReadFile(marker); err == nil {
			t.Fatalf("RCE via repo-local core.fsmonitor during %s: marker written with %q", stage, string(data))
		} else if !os.IsNotExist(err) {
			t.Fatalf("unexpected error checking fsmonitor marker after %s: %v", stage, err)
		}
	}

	tracked, err := readTrackedFilesReadOnly(ctx, repo)
	if err != nil {
		t.Fatalf("readTrackedFilesReadOnly: %v", err)
	}
	assertNoMarker("readTrackedFilesReadOnly")
	if _, ok := tracked["app.txt"]; !ok {
		t.Fatalf("expected app.txt in tracked set, got %v", tracked)
	}
	if _, ok := tracked["crlf.txt"]; !ok {
		t.Fatalf("expected crlf.txt in tracked set, got %v", tracked)
	}

	store := NewShadowCheckpointStore(t.TempDir(), nil)
	cp, err := store.CreateCheckpoint(ctx, repo, "pane-fsmon", "msg-fsmon-1", "before edits", false)
	if err != nil {
		t.Fatalf("CreateCheckpoint: %v", err)
	}
	assertNoMarker("CreateCheckpoint")

	modApp := []byte("line1\nmodified-line\n")
	modCRLF := []byte("modified-lf-1\nmodified-lf-2\n")
	extraUntracked := []byte("untracked-extra\n")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), modApp, 0o600); err != nil {
		t.Fatalf("modify app.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "crlf.txt"), modCRLF, 0o600); err != nil {
		t.Fatalf("modify crlf.txt: %v", err)
	}
	if err := os.WriteFile(filepath.Join(repo, "extra.txt"), extraUntracked, 0o600); err != nil {
		t.Fatalf("write extra.txt: %v", err)
	}

	diff, err := store.PreviewDiff(ctx, repo, "pane-fsmon", cp.MessageID)
	if err != nil {
		t.Fatalf("PreviewDiff: %v", err)
	}
	assertNoMarker("PreviewDiff")
	if diff.AffectedFiles != 3 {
		t.Fatalf("PreviewDiff affected files = %d, want 3 (files=%v)", diff.AffectedFiles, diff.Files)
	}

	_, undoPoint, _, err := store.RestoreToMessage(ctx, repo, "pane-fsmon", cp.MessageID)
	if err != nil {
		t.Fatalf("RestoreToMessage(cp): %v", err)
	}
	assertNoMarker("RestoreToMessage(cp)")

	if got, err := os.ReadFile(filepath.Join(repo, "app.txt")); err != nil || !bytes.Equal(got, origApp) {
		t.Fatalf("restored app.txt mismatch: got=%q want=%q err=%v", got, origApp, err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "crlf.txt")); err != nil || !bytes.Equal(got, origCRLF) {
		t.Fatalf("restored crlf.txt mismatch: got=%q want=%q err=%v", got, origCRLF, err)
	}
	if _, err := os.Stat(filepath.Join(repo, "extra.txt")); !os.IsNotExist(err) {
		t.Fatalf("expected extra.txt removed on restore, stat err=%v", err)
	}

	if _, _, _, err := store.RestoreToMessage(ctx, repo, "pane-fsmon", undoPoint.ID); err != nil {
		t.Fatalf("RestoreToMessage(undo): %v", err)
	}
	assertNoMarker("RestoreToMessage(undo)")

	if got, err := os.ReadFile(filepath.Join(repo, "app.txt")); err != nil || !bytes.Equal(got, modApp) {
		t.Fatalf("undo app.txt mismatch: got=%q want=%q err=%v", got, modApp, err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "crlf.txt")); err != nil || !bytes.Equal(got, modCRLF) {
		t.Fatalf("undo crlf.txt mismatch: got=%q want=%q err=%v", got, modCRLF, err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "extra.txt")); err != nil || !bytes.Equal(got, extraUntracked) {
		t.Fatalf("undo extra.txt mismatch: got=%q want=%q err=%v", got, extraUntracked, err)
	}
}

func TestCheckpointKeepsTrackedFilesWhenFilterSubsectionContainsEquals(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	repo := initTestGitRepo(t)
	runGit(t, repo, "config", "core.autocrlf", "false")
	runGit(t, repo, "config", "filter.example=archive.required", "false")

	for i := 0; i < 4; i++ {
		name := filepath.Join(repo, fmt.Sprintf("untracked-%d.txt", i))
		if err := os.WriteFile(name, []byte("untracked\n"), 0o600); err != nil {
			t.Fatalf("write untracked file: %v", err)
		}
	}

	ctx := context.Background()
	tracked, err := readTrackedFilesReadOnly(ctx, repo)
	if err != nil {
		t.Fatalf("readTrackedFilesReadOnly with '=' in filter subsection: %v", err)
	}
	if _, ok := tracked["app.txt"]; !ok {
		t.Fatalf("expected app.txt in tracked set, got %v", tracked)
	}

	store := NewShadowCheckpointStore(t.TempDir(), nil)
	store.maxUntrackedFiles = 3

	cp, err := store.CreateCheckpoint(ctx, repo, "pane-eq", "msg-eq-1", "initial", false)
	if err != nil {
		t.Fatalf("CreateCheckpoint: %v", err)
	}
	if !cp.SkippedUntracked {
		t.Fatalf("expected initial checkpoint to skip untracked files, got %+v", cp)
	}
	if cp.CapturedFileCount < 1 {
		t.Fatalf("expected initial checkpoint to capture tracked app.txt, got %+v", cp)
	}

	userEdit := []byte("user edit before rewind\n")
	if err := os.WriteFile(filepath.Join(repo, "app.txt"), userEdit, 0o600); err != nil {
		t.Fatalf("modify app.txt: %v", err)
	}

	_, undoPoint, _, err := store.RestoreToMessage(ctx, repo, "pane-eq", cp.MessageID)
	if err != nil {
		t.Fatalf("RestoreToMessage(cp): %v", err)
	}
	if !undoPoint.SkippedUntracked {
		t.Fatalf("expected undo checkpoint to skip untracked files, got %+v", undoPoint)
	}
	if undoPoint.CapturedFileCount < 1 {
		t.Fatalf("undo checkpoint lost tracked app.txt: %+v", undoPoint)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "app.txt")); err != nil || !bytes.Equal(got, []byte("line1\n")) {
		t.Fatalf("restored app.txt mismatch: got=%q err=%v", got, err)
	}

	if _, _, _, err := store.RestoreToMessage(ctx, repo, "pane-eq", undoPoint.ID); err != nil {
		t.Fatalf("RestoreToMessage(undo): %v", err)
	}
	if got, err := os.ReadFile(filepath.Join(repo, "app.txt")); err != nil || !bytes.Equal(got, userEdit) {
		t.Fatalf("undo lost user edit: got=%q want=%q err=%v", got, userEdit, err)
	}
}

func TestCheckpointAbortsWhenTrackedIndexReadFails(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git binary unavailable")
	}

	cases := []struct {
		name     string
		sabotage func(t *testing.T, repo string) context.Context
	}{
		{
			name: "corrupt_index",
			sabotage: func(t *testing.T, repo string) context.Context {
				t.Helper()
				if err := os.WriteFile(filepath.Join(repo, ".git", "index"), []byte("CORRUPT-INDEX"), 0o600); err != nil {
					t.Fatalf("corrupt .git/index: %v", err)
				}
				return context.Background()
			},
		},
		{
			name: "canceled_context",
			sabotage: func(t *testing.T, _ string) context.Context {
				t.Helper()
				ctx, cancel := context.WithCancel(context.Background())
				cancel()
				return ctx
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			repo := initTestGitRepo(t)
			store := NewShadowCheckpointStore(t.TempDir(), nil)
			baseCtx := context.Background()

			cp, err := store.CreateCheckpoint(baseCtx, repo, "pane-fail", "msg-fail-1", "initial", false)
			if err != nil {
				t.Fatalf("initial CreateCheckpoint: %v", err)
			}

			userEdit := []byte("user edit before rewind\n")
			if err := os.WriteFile(filepath.Join(repo, "app.txt"), userEdit, 0o600); err != nil {
				t.Fatalf("modify app.txt: %v", err)
			}

			failCtx := tc.sabotage(t, repo)

			if _, err := store.CreateCheckpoint(failCtx, repo, "pane-fail", "msg-fail-2", "second", false); err == nil {
				t.Fatal("expected CreateCheckpoint to fail when tracked index read fails")
			}
			if _, err := store.PreviewDiff(failCtx, repo, "pane-fail", cp.MessageID); err == nil {
				t.Fatal("expected PreviewDiff to fail when tracked index read fails")
			}
			if _, _, _, err := store.RestoreToMessage(failCtx, repo, "pane-fail", cp.MessageID); err == nil {
				t.Fatal("expected RestoreToMessage to fail when tracked index read fails")
			}

			// Verify user edit on disk was untouched and no empty undo checkpoint was saved.
			if got, err := os.ReadFile(filepath.Join(repo, "app.txt")); err != nil || !bytes.Equal(got, userEdit) {
				t.Fatalf("app.txt was mutated after failed rewind: got=%q want=%q err=%v", got, userEdit, err)
			}
			points, err := store.ListPoints(repo, "pane-fail")
			if err != nil {
				t.Fatalf("ListPoints: %v", err)
			}
			if len(points) != 1 || points[0].ID != cp.ID {
				t.Fatalf("expected only original checkpoint %q, got %+v", cp.ID, points)
			}
		})
	}
}
