package localmodels

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestToolCommandArgsForcesPythonUTF8Mode(t *testing.T) {
	fake := newFakeTool(t)

	cmd := fake.tool.commandArgs(map[string]string{
		"PYTHONUTF8":       "0",
		"PythonUtf8":       "0",
		"pythonutf8":       "0",
		"PYTHONIOENCODING": "gbk",
		"PythonIOEncoding": "cp936",
		"pythonioencoding": "cp932",
		"CUSTOM_KEEP":      "yes",
	}, []string{"-P", "-s", "-m", "localmodels", "library", "status", "--json"})

	if !slices.Contains(cmd.Env, "PYTHONUTF8=1") {
		t.Fatalf("expected PYTHONUTF8=1 in env %v", cmd.Env)
	}
	if !slices.Contains(cmd.Env, "PYTHONIOENCODING=utf-8") {
		t.Fatalf("expected PYTHONIOENCODING=utf-8 in env %v", cmd.Env)
	}
	if !slices.Contains(cmd.Env, "CUSTOM_KEEP=yes") {
		t.Fatalf("expected unrelated env CUSTOM_KEEP=yes preserved in %v", cmd.Env)
	}

	var utf8Entries, ioEncodingEntries []string
	for _, entry := range cmd.Env {
		key, _, found := strings.Cut(entry, "=")
		if !found {
			continue
		}
		switch strings.ToUpper(key) {
		case "PYTHONUTF8":
			utf8Entries = append(utf8Entries, entry)
		case "PYTHONIOENCODING":
			ioEncodingEntries = append(ioEncodingEntries, entry)
		}
	}
	if !slices.Equal(utf8Entries, []string{"PYTHONUTF8=1"}) {
		t.Fatalf("PYTHONUTF8 entries = %v, want [PYTHONUTF8=1]", utf8Entries)
	}
	if !slices.Equal(ioEncodingEntries, []string{"PYTHONIOENCODING=utf-8"}) {
		t.Fatalf("PYTHONIOENCODING entries = %v, want [PYTHONIOENCODING=utf-8]", ioEncodingEntries)
	}
}

func TestToolArgumentsIncludeForceOnlyWhenSetOnLoad(t *testing.T) {
	tool := Tool{BaseDirectory: "/models"}
	normal := tool.arguments(Action{Name: ActionLoad, Model: "qwen3-4b:Q4_K_M", UnloadFirst: []string{"other:Q4"}})
	if slices.Contains(normal, "--force") {
		t.Fatalf("normal load unexpectedly passed --force: %v", normal)
	}
	forced := tool.arguments(Action{Name: ActionLoad, Model: "qwen3-4b:Q4_K_M", UnloadFirst: []string{"other:Q4"}, Force: true})
	want := []string{"-P", "-s", "-m", "localmodels", "library", "load", "qwen3-4b:Q4_K_M", "--unload", "other:Q4", "--force", "--base-dir", "/models", "--jsonl"}
	if !slices.Equal(forced, want) {
		t.Fatalf("forced load args = %v, want %v", forced, want)
	}
}

func TestFakeToolInProcessMatchesRealSubprocessBufferedExecution(t *testing.T) {
	t.Parallel()
	runOnce := func(realExec bool) ([]byte, []byte, int, string) {
		t.Helper()
		fake := newFakeTool(t)
		fake.write("status.json", status(model(testModel, "loaded")))
		env := map[string]string{
			"LOCALMODELS_FAKE_TOOL": "1",
			"GORACE":                "atexit_sleep_ms=0",
			"PATH":                  os.Getenv("PATH"),
		}
		if realExec {
			env["LOCALMODELS_FAKE_TOOL_REAL_EXEC"] = "1"
		}
		out, errOut, code, err := fake.tool.runBuffered(
			context.Background(),
			env,
			filepath.Join(t.TempDir(), "jobs"),
			"parity",
			maxStatusOutputBytes,
			fake.tool.arguments(Action{Name: ActionRefresh}),
			nil,
		)
		if err != nil {
			t.Fatalf("runBuffered(realExec=%v): %v", realExec, err)
		}
		call := strings.ReplaceAll(fake.calls()[0], fake.tool.BaseDirectory, "<BASE>")
		call = strings.ReplaceAll(call, fake.tool.ModuleDirectory, "<MOD>")
		return out, errOut, code, call
	}

	inProcOut, inProcErr, inProcCode, inProcCall := runOnce(false)
	realOut, realErr, realCode, realCall := runOnce(true)
	if inProcCode != realCode || !bytes.Equal(inProcOut, realOut) || !bytes.Equal(inProcErr, realErr) || inProcCall != realCall {
		t.Fatalf(
			"in-process vs real exec mismatch:\ncode: %d vs %d\nout:  %q vs %q\nerr:  %q vs %q\ncall: %q vs %q",
			inProcCode, realCode, inProcOut, realOut, inProcErr, realErr, inProcCall, realCall,
		)
	}
}
