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
