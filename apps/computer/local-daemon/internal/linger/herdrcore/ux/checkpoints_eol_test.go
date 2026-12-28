package ux

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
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
