package native

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestInvokePiModelPassesPinnedLocalModelFlag(t *testing.T) {
	program, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const pinnedModel = "localmodels-lib-qwen3-model-a/Qwen3-Model-A"
	argvFile := filepath.Join(t.TempDir(), "argv.txt")
	outcome, _, err := InvokePiModel(t.Context(), Profile{
		Program: program,
		Env: map[string]string{
			piFakeEnv:     "invoke-clamp",
			piFakeArgvEnv: argvFile,
		},
	}, t.TempDir(), t.TempDir(), "", pinnedModel, "hello", "low")
	if err != nil || outcome.Status != statusCompleted {
		t.Fatalf("InvokePiModel(%q) = %+v, err=%v", pinnedModel, outcome, err)
	}
	rawArgv, err := os.ReadFile(argvFile)
	if err != nil {
		t.Fatalf("read argv file: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(rawArgv)), "\n")
	foundFlag := false
	for i := 0; i+1 < len(lines); i++ {
		if lines[i] == "--model" && lines[i+1] == pinnedModel {
			foundFlag = true
			break
		}
	}
	if !foundFlag {
		t.Fatalf("expected Pi argv to include --model %q, got %q", pinnedModel, lines)
	}
}
