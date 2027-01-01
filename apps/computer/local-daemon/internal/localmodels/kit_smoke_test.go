package localmodels

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type fakeKitPythonConfig struct {
	CapabilitiesExit     int    `json:"capabilities_exit"`
	CapabilitiesJSON     string `json:"capabilities_json"`
	StatusExit           int    `json:"status_exit"`
	StatusJSON           string `json:"status_json"`
	SpeechStatusExit     int    `json:"speech_status_exit"`
	SpeechStatusJSON     string `json:"speech_status_json"`
	TtsStatusExit        int    `json:"tts_status_exit"`
	TtsStatusJSON        string `json:"tts_status_json"`
	LiveStatusExit       int    `json:"live_status_exit"`
	LiveStatusJSON       string `json:"live_status_json"`
	LiveStateDir         string `json:"live_state_dir"`
	LiveStatusMarkerFile string `json:"live_status_marker_file"`
	LiveStatusWaitFile   string `json:"live_status_wait_file"`
	MigrateExit          int    `json:"migrate_exit"`
	MigrateJSON          string `json:"migrate_json"`
	MigrateLogFile       string `json:"migrate_log_file"`
	MigrateWaitFile      string `json:"migrate_wait_file"`
	ToolVersion          string `json:"tool_version"`
}

var (
	windowsFakePyOnce sync.Once
	windowsFakePyBin  []byte
	windowsFakePyErr  error
)

func buildWindowsFakePythonBinary(t *testing.T) []byte {
	t.Helper()
	windowsFakePyOnce.Do(func() {
		dir, err := os.MkdirTemp("", "linger-win-fakepy-*")
		if err != nil {
			windowsFakePyErr = err
			return
		}
		defer func() { _ = os.RemoveAll(dir) }()
		src := `package main

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"
)

type cfg struct {
	CapabilitiesExit     int    ` + "`json:\"capabilities_exit\"`" + `
	CapabilitiesJSON     string ` + "`json:\"capabilities_json\"`" + `
	StatusExit           int    ` + "`json:\"status_exit\"`" + `
	StatusJSON           string ` + "`json:\"status_json\"`" + `
	SpeechStatusExit     int    ` + "`json:\"speech_status_exit\"`" + `
	SpeechStatusJSON     string ` + "`json:\"speech_status_json\"`" + `
	TtsStatusExit        int    ` + "`json:\"tts_status_exit\"`" + `
	TtsStatusJSON        string ` + "`json:\"tts_status_json\"`" + `
	LiveStatusExit       int    ` + "`json:\"live_status_exit\"`" + `
	LiveStatusJSON       string ` + "`json:\"live_status_json\"`" + `
	LiveStateDir         string ` + "`json:\"live_state_dir\"`" + `
	LiveStatusMarkerFile string ` + "`json:\"live_status_marker_file\"`" + `
	LiveStatusWaitFile   string ` + "`json:\"live_status_wait_file\"`" + `
	MigrateExit          int    ` + "`json:\"migrate_exit\"`" + `
	MigrateJSON          string ` + "`json:\"migrate_json\"`" + `
	MigrateLogFile       string ` + "`json:\"migrate_log_file\"`" + `
	MigrateWaitFile      string ` + "`json:\"migrate_wait_file\"`" + `
}

func waitForFile(path string) {
	if path == "" {
		return
	}
	for range 600 {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func main() {
	modDir := os.Getenv("PYTHONPATH")
	raw, err := os.ReadFile(filepath.Join(modDir, "fake_kit_behavior.json"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	var c cfg
	if err := json.Unmarshal(raw, &c); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	joined := strings.Join(os.Args[1:], " ")
	stateDir := os.Getenv("LOCALMODELS_STATE")
	switch {
	case strings.Contains(joined, "capabilities"):
		fmt.Print(c.CapabilitiesJSON)
		os.Exit(c.CapabilitiesExit)
	case strings.Contains(joined, "kit migrate"):
		if c.MigrateLogFile != "" {
			_ = os.WriteFile(c.MigrateLogFile, []byte(joined+"\n"), 0o600)
		}
		waitForFile(c.MigrateWaitFile)
		fmt.Print(c.MigrateJSON)
		os.Exit(c.MigrateExit)
	case strings.Contains(joined, "speech status"):
		if c.SpeechStatusJSON == "" && c.SpeechStatusExit == 0 {
			fmt.Fprintln(os.Stderr, "speech status not configured")
			os.Exit(2)
		}
		fmt.Print(c.SpeechStatusJSON)
		os.Exit(c.SpeechStatusExit)
	case strings.Contains(joined, "tts status"):
		if c.TtsStatusJSON == "" && c.TtsStatusExit == 0 {
			fmt.Fprintln(os.Stderr, "tts status not configured")
			os.Exit(2)
		}
		fmt.Print(c.TtsStatusJSON)
		os.Exit(c.TtsStatusExit)
	case strings.Contains(joined, "library status"):
		if c.LiveStateDir != "" && strings.EqualFold(filepath.Clean(stateDir), filepath.Clean(c.LiveStateDir)) {
			if c.LiveStatusMarkerFile != "" {
				if f, openErr := os.OpenFile(c.LiveStatusMarkerFile, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600); openErr == nil {
					_, _ = f.WriteString("started\n")
					_ = f.Close()
				}
			}
			waitForFile(c.LiveStatusWaitFile)
			if c.LiveStatusJSON != "" || c.LiveStatusExit != 0 {
				fmt.Print(c.LiveStatusJSON)
				os.Exit(c.LiveStatusExit)
			}
		}
		fmt.Print(c.StatusJSON)
		os.Exit(c.StatusExit)
	default:
		fmt.Fprintln(os.Stderr, "unexpected args:", joined)
		os.Exit(2)
	}
}
`
		srcPath := filepath.Join(dir, "main.go")
		outPath := filepath.Join(dir, "python.exe")
		if err := os.WriteFile(srcPath, []byte(src), 0o600); err != nil {
			windowsFakePyErr = err
			return
		}
		cmd := exec.Command("go", "build", "-trimpath", "-ldflags=-s -w", "-o", outPath, srcPath)
		cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
		if out, err := cmd.CombinedOutput(); err != nil {
			windowsFakePyErr = fmt.Errorf("build windows fake python: %w: %s", err, string(out))
			return
		}
		windowsFakePyBin, windowsFakePyErr = os.ReadFile(outPath)
	})
	if windowsFakePyErr != nil {
		t.Fatalf("%v", windowsFakePyErr)
	}
	return windowsFakePyBin
}

func makeFakeKitPythonAndModuleFiles(t *testing.T, cfg fakeKitPythonConfig) (pythonRel string, pythonBytes []byte, moduleFiles map[string][]byte) {
	t.Helper()
	if cfg.CapabilitiesJSON == "" && cfg.CapabilitiesExit == 0 {
		cfg.CapabilitiesJSON = `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"3.1"}}`
	}
	if cfg.StatusJSON == "" && cfg.StatusExit == 0 {
		ver := cfg.ToolVersion
		if ver == "" {
			ver = "0.1.0.dev120"
		}
		cfg.StatusJSON = fmt.Sprintf(
			`{"schema":"localmodels.library-status/v1","tool_version":%q,"observed_at":"2026-12-06T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[]}`,
			ver,
		)
	}
	if cfg.MigrateJSON == "" && cfg.MigrateExit == 0 {
		ver := cfg.ToolVersion
		if ver == "" {
			ver = "0.1.0.dev120"
		}
		cfg.MigrateJSON = fmt.Sprintf(
			`{"schema":"localmodels.kit-migrate/v1","tool_version":%q,"python":"/kit/python/bin/python3.12","python_minor":"3.12","ok":true,"migrated":[],"skipped_running":[],"unchanged":[],"foundations":[],"errors":[]}`,
			ver,
		)
	}

	if runtime.GOOS == "windows" {
		pythonRel = "python/python.exe"
		pythonBytes = buildWindowsFakePythonBinary(t)
		cfgBytes, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		return pythonRel, pythonBytes, map[string][]byte{
			"modules/fake_kit_behavior.json": cfgBytes,
		}
	}

	pythonRel = "python/bin/python3"
	capBytes := []byte(cfg.CapabilitiesJSON)
	statusBytes := []byte(cfg.StatusJSON)
	speechStatusBytes := []byte(cfg.SpeechStatusJSON)
	ttsStatusBytes := []byte(cfg.TtsStatusJSON)
	liveStatusBytes := []byte(cfg.LiveStatusJSON)
	migrateBytes := []byte(cfg.MigrateJSON)
	script := fmt.Sprintf(`#!/bin/sh
set -eu
MOD="${PYTHONPATH:-}"
STATE="${LOCALMODELS_STATE:-}"
ARGS="$*"
case "$ARGS" in
  *" capabilities "*)
    cat "$MOD/cap.json"
    exit %d
    ;;
  *" kit migrate "*)
    if [ -n %q ]; then
      printf '%%s\n' "$ARGS" > %q
    fi
    if [ -n %q ]; then
      while [ ! -f %q ]; do
        sleep 0.01
      done
    fi
    cat "$MOD/migrate.json"
    exit %d
    ;;
  *" speech status "*)
    if [ ! -f "$MOD/speech_status.json" ] && [ %d -eq 0 ]; then
      echo "speech status not configured" >&2
      exit 2
    fi
    if [ -f "$MOD/speech_status.json" ]; then
      cat "$MOD/speech_status.json"
    fi
    exit %d
    ;;
  *" tts status "*)
    if [ ! -f "$MOD/tts_status.json" ] && [ %d -eq 0 ]; then
      echo "tts status not configured" >&2
      exit 2
    fi
    if [ -f "$MOD/tts_status.json" ]; then
      cat "$MOD/tts_status.json"
    fi
    exit %d
    ;;
  *" library status "*)
    if [ -n %q ] && [ "$STATE" = %q ]; then
      if [ -n %q ]; then
        printf 'started\n' >> %q
      fi
      if [ -n %q ]; then
        while [ ! -f %q ]; do
          sleep 0.01
        done
      fi
      if [ -f "$MOD/live_status.json" ] || [ %d -ne 0 ]; then
        if [ -f "$MOD/live_status.json" ]; then
          cat "$MOD/live_status.json"
        fi
        exit %d
      fi
    fi
    cat "$MOD/status.json"
    exit %d
    ;;
  *)
    echo "unexpected args: $ARGS" >&2
    exit 2
    ;;
esac
`,
		cfg.CapabilitiesExit,
		cfg.MigrateLogFile, cfg.MigrateLogFile, cfg.MigrateWaitFile, cfg.MigrateWaitFile, cfg.MigrateExit,
		cfg.SpeechStatusExit, cfg.SpeechStatusExit,
		cfg.TtsStatusExit, cfg.TtsStatusExit,
		cfg.LiveStateDir, cfg.LiveStateDir,
		cfg.LiveStatusMarkerFile, cfg.LiveStatusMarkerFile,
		cfg.LiveStatusWaitFile, cfg.LiveStatusWaitFile,
		cfg.LiveStatusExit, cfg.LiveStatusExit,
		cfg.StatusExit,
	)
	files := map[string][]byte{
		"modules/cap.json":     capBytes,
		"modules/status.json":  statusBytes,
		"modules/migrate.json": migrateBytes,
	}
	if cfg.SpeechStatusJSON != "" {
		files["modules/speech_status.json"] = speechStatusBytes
	}
	if cfg.TtsStatusJSON != "" {
		files["modules/tts_status.json"] = ttsStatusBytes
	}
	if cfg.LiveStatusJSON != "" {
		files["modules/live_status.json"] = liveStatusBytes
	}
	return pythonRel, []byte(script), files
}

func createRunnableStagedKitDir(t *testing.T, root string, cfg fakeKitPythonConfig) (pythonPath, moduleDir string) {
	t.Helper()
	pythonRel, pyBytes, modFiles := makeFakeKitPythonAndModuleFiles(t, cfg)
	pythonPath = filepath.Join(root, filepath.FromSlash(pythonRel))
	moduleDir = filepath.Join(root, "modules")
	if err := os.MkdirAll(filepath.Dir(pythonPath), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(moduleDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// A process that a parallel test forks while this file is open for writing
	// keeps it open until its own exec, and Linux refuses to run a file that is
	// open for writing. ForkLock holds back every fork until the file is closed.
	syscall.ForkLock.RLock()
	err := os.WriteFile(pythonPath, pyBytes, 0o700)
	syscall.ForkLock.RUnlock()
	if err != nil {
		t.Fatal(err)
	}
	for rel, body := range modFiles {
		full := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, body, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return pythonPath, moduleDir
}

func TestRunKitSmokeTestsSuccessAndFailures(t *testing.T) {
	t.Run("valid staged kit passes isolated capabilities and library status", func(t *testing.T) {
		liveState := t.TempDir()
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			LiveStateDir:   liveState,
			LiveStatusExit: 1, // Must NOT be hit because smoke runs in isolated temp state dir!
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{
			Environment: map[string]string{"LOCALMODELS_STATE": liveState},
			StepTimeout: 10 * time.Second,
		})
		if err != nil {
			t.Fatalf("RunKitSmokeTests: %v", err)
		}
	})

	t.Run("accepts cliContract major 4", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"4.0"}}`,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err != nil {
			t.Fatalf("expected cliContract 4.0 to pass smoke tests, got %v", err)
		}
	})

	t.Run("fails on unsupported cliContract major", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"6.0"}}`,
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second})
		if err == nil || !strings.Contains(err.Error(), "cliContract") {
			t.Fatalf("expected cliContract error, got %v", err)
		}
	})

	t.Run("fails on non-zero capabilities exit", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesExit: 1,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err == nil {
			t.Fatal("expected smoke error on capabilities exit 1")
		}
	})

	t.Run("fails on invalid library status schema", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			StatusJSON: `{"schema":"localmodels.wrong/v1"}`,
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second})
		if err == nil || !strings.Contains(err.Error(), "schema") {
			t.Fatalf("expected status schema error, got %v", err)
		}
	})

	t.Run("fails when library status omits host hardware metadata", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			StatusJSON: `{"schema":"localmodels.library-status/v1","tool_version":"0.2.1","pools":[],"models":[]}`,
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second})
		if err == nil || !strings.Contains(err.Error(), "host") {
			t.Fatalf("expected missing host error, got %v", err)
		}
	})

	t.Run("fails when library status has valid schema but all model rows fail mapping", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			StatusJSON: `{"schema":"localmodels.library-status/v1","tool_version":"0.2.1","observed_at":"2026-12-12T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[],"models":[{"id":"m1","fit":"npu","state":"future_unknown"},{"id":"m2","download_bytes":"not-a-number"}]}`,
		})
		err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second})
		if err == nil || !strings.Contains(err.Error(), "dropped all 2 model rows") {
			t.Fatalf("expected total row-drop error, got %v", err)
		}
	})

	t.Run("passes when library status mixes healthy rows with one incompatible future row", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			StatusJSON: `{"schema":"localmodels.library-status/v1","tool_version":"0.2.1","observed_at":"2026-12-12T00:00:00Z","host":{"platform":"linux","arch":"x86_64","os_label":"Linux","engine_label":"llama.cpp","ram_total_bytes":17179869184,"disk_free_bytes":10737418240,"gpus":[]},"pools":[{"id":"system","total_bytes":17179869184,"used_bytes":0,"holders":[]}],"models":[{"id":"qwen3-4b:Q4_K_M","name":"Qwen3 4B","quant":"Q4_K_M","fit":"system","pool":"system","state":"absent","availability":{"downloadable":true}},{"id":"future-only","fit":"npu","state":"unknown"}]}`,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err != nil {
			t.Fatalf("expected mixed healthy + 1 skipped row to pass smoke, got %v", err)
		}
	})

	t.Run("verifies speech and tts status when declared in capabilities", func(t *testing.T) {
		capsJSON := `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"4.0"},"capabilities":{"speech":"1.0","tts":true}}`
		validSpeechEmpty := `{"schema":"localmodels.speech-status/v1","tool_version":"0.2.1","observed_at":"2026-12-12T00:00:00Z","models":[]}`
		validTtsEmpty := `{"schema":"localmodels.tts-status/v1","tool_version":"0.2.1","observed_at":"2026-12-12T00:00:00Z","models":[]}`

		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: capsJSON,
			SpeechStatusJSON: validSpeechEmpty,
			TtsStatusJSON:    validTtsEmpty,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err != nil {
			t.Fatalf("expected declared empty speech/tts status to pass smoke, got %v", err)
		}

		// Speech failure fails smoke.
		py, mod = createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: capsJSON,
			SpeechStatusExit: 1,
			TtsStatusJSON:    validTtsEmpty,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err == nil || !strings.Contains(err.Error(), "speech status") {
			t.Fatalf("expected speech status failure, got %v", err)
		}

		// TTS total row wipeout fails smoke.
		py, mod = createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: capsJSON,
			SpeechStatusJSON: validSpeechEmpty,
			TtsStatusJSON:    `{"schema":"localmodels.tts-status/v1","tool_version":"0.2.1","models":[{"id":"bad-tts","engine":"sherpa-onnx","state":"unknown_future"}]}`,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err == nil || !strings.Contains(err.Error(), "tts status dropped all 1 model rows") {
			t.Fatalf("expected tts row-drop failure, got %v", err)
		}

		// TTS non-zero exit fails smoke when declared via subcommands list.
		py, mod = createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			CapabilitiesJSON: `{"schema":"localmodels.capabilities/v1","compatibility":{"cliContract":"4.0"},"subcommands":["library","tts"]}`,
			TtsStatusExit:    1,
		})
		if err := RunKitSmokeTests(context.Background(), py, mod, KitSmokeOptions{StepTimeout: 10 * time.Second}); err == nil || !strings.Contains(err.Error(), "tts status") {
			t.Fatalf("expected tts status exit failure, got %v", err)
		}
	})

	t.Run("runKitMigrate parses localmodels.kit-migrate/v1 object entries", func(t *testing.T) {
		logFile := filepath.Join(t.TempDir(), "migrate.log")
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			MigrateJSON: `{
				"schema": "localmodels.kit-migrate/v1",
				"tool_version": "0.1.0.dev114",
				"python": "/tools/dev114/python/bin/python3.12",
				"python_minor": "3.12",
				"ok": true,
				"migrated": [
					{
						"kind": "deployment",
						"name": "demo-dep",
						"path": "/models/deployments/demo-dep",
						"previous_python": "/tools/dev111/python/bin/python3.12",
						"target_python": "/tools/dev114/python/bin/python3.12"
					},
					{
						"kind": "frontend",
						"name": "whisper-venv",
						"path": "/models/frontends/whisper-venv",
						"previous_python": null,
						"target_python": "/tools/dev114/python/bin/python3.12"
					}
				],
				"skipped_running": [
					{
						"kind": "deployment",
						"name": "running-llm",
						"path": "/models/deployments/running-llm",
						"reason": "process active"
					}
				],
				"unchanged": [
					{
						"kind": "deployment",
						"name": "already-migrated",
						"path": "/models/deployments/already-migrated",
						"reason": "already targeting current kit Python"
					}
				],
				"foundations": [
					{
						"root": "/state/foundations",
						"running": false,
						"unit_path": null,
						"unit_python": null,
						"worker_python": null,
						"stale_python_ref": false
					}
				],
				"errors": []
			}`,
			MigrateLogFile: logFile,
		})
		tool := &Tool{
			Python:          py,
			ModuleDirectory: mod,
			StateDirectory:  t.TempDir(),
			BaseDirectory:   t.TempDir(),
		}
		res, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
		if err != nil {
			t.Fatalf("runKitMigrate: %v", err)
		}
		if res.Schema != kitMigrateSchema || res.ToolVersion != "0.1.0.dev114" || !res.isOK() {
			t.Fatalf("unexpected migrate envelope: %+v", res)
		}
		if len(res.Migrated) != 2 || res.Migrated[0].Kind != "deployment" || res.Migrated[0].Name != "demo-dep" {
			t.Fatalf("unexpected migrated entries: %+v", res.Migrated)
		}
		if res.Migrated[0].PreviousPython == nil || *res.Migrated[0].PreviousPython != "/tools/dev111/python/bin/python3.12" {
			t.Fatalf("unexpected previous_python: %+v", res.Migrated[0])
		}
		if res.Migrated[1].PreviousPython != nil {
			t.Fatalf("expected nil previous_python for second migrated entry, got %q", *res.Migrated[1].PreviousPython)
		}
		if len(res.SkippedRunning) != 1 || res.SkippedRunning[0].Name != "running-llm" || res.SkippedRunning[0].Reason != "process active" {
			t.Fatalf("unexpected skipped_running: %+v", res.SkippedRunning)
		}
		if len(res.Unchanged) != 1 || len(res.Foundations) != 1 || len(res.Errors) != 0 {
			t.Fatalf("unexpected migrate result counts: %+v", res)
		}
		if raw, err := os.ReadFile(logFile); err != nil || !strings.Contains(string(raw), "--base-dir "+tool.BaseDirectory) {
			t.Fatalf("expected migrate log with --base-dir, got %q err=%v", string(raw), err)
		}
	})

	t.Run("runKitMigrate parses legacy string entries", func(t *testing.T) {
		logFile := filepath.Join(t.TempDir(), "migrate.log")
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			MigrateJSON:    `{"migrated":["m1"],"skipped_running":["m2"],"errors":[]}`,
			MigrateLogFile: logFile,
		})
		tool := &Tool{
			Python:          py,
			ModuleDirectory: mod,
			StateDirectory:  t.TempDir(),
			BaseDirectory:   t.TempDir(),
		}
		res, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
		if err != nil {
			t.Fatalf("runKitMigrate legacy strings: %v", err)
		}
		if !res.isOK() {
			t.Fatalf("expected legacy migrate result with empty errors to report ok, got %+v", res)
		}
		if len(res.Migrated) != 1 || res.Migrated[0].String() != "m1" || len(res.SkippedRunning) != 1 || res.SkippedRunning[0].String() != "m2" {
			t.Fatalf("unexpected legacy migrate result: %+v", res)
		}
		if raw, err := os.ReadFile(logFile); err != nil || !strings.Contains(string(raw), "--base-dir "+tool.BaseDirectory) {
			t.Fatalf("expected migrate log with --base-dir, got %q err=%v", string(raw), err)
		}
	})

	t.Run("runKitMigrate parses structured localmodels.kit-migrate/v1 objects", func(t *testing.T) {
		payload := `{
			"schema": "localmodels.kit-migrate/v1",
			"tool_version": "0.1.0.dev114",
			"ok": true,
			"migrated": [
				{"kind": "deployment", "name": "qwen3-4b-18100", "path": "/tmp/models/deployments/qwen3-4b-18100", "message": "updated manifest"}
			],
			"skipped_running": [
				{
					"kind": "deployment",
					"name": "ornith-1.5-9b-18101",
					"path": "/tmp/models/deployments/ornith-1.5-9b-18101",
					"reason": "deployment ornith-1.5-9b-18101 is running"
				}
			],
			"unchanged": [{"kind": "deployment", "name": "idle-model"}],
			"foundations": [],
			"errors": [
				{"kind": "deployment", "name": "broken-1", "error": "permission denied"},
				{"custom_id": 42}
			]
		}`
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			MigrateJSON: payload,
		})
		tool := &Tool{
			Python:          py,
			ModuleDirectory: mod,
			StateDirectory:  t.TempDir(),
			BaseDirectory:   t.TempDir(),
		}
		res, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
		if err != nil {
			t.Fatalf("runKitMigrate structured objects: %v", err)
		}
		if res.Schema != kitMigrateSchema || res.ToolVersion != "0.1.0.dev114" || res.OK == nil || !*res.OK {
			t.Fatalf("unexpected migrate metadata: %+v", res)
		}
		if len(res.Migrated) != 1 || res.Migrated[0].String() != "deployment:qwen3-4b-18100 (updated manifest)" {
			t.Fatalf("unexpected migrated entries: %+v", res.Migrated)
		}
		if len(res.SkippedRunning) != 1 ||
			res.SkippedRunning[0].Kind != "deployment" ||
			res.SkippedRunning[0].Name != "ornith-1.5-9b-18101" ||
			res.SkippedRunning[0].String() != "deployment:ornith-1.5-9b-18101 (deployment ornith-1.5-9b-18101 is running)" {
			t.Fatalf("unexpected skipped_running entries: %+v", res.SkippedRunning)
		}
		if len(res.Errors) != 2 ||
			res.Errors[0].String() != "deployment:broken-1 (permission denied)" ||
			res.Errors[1].String() != `{"custom_id":42}` {
			t.Fatalf("unexpected error entries: %+v", res.Errors)
		}
	})

	t.Run("runKitMigrate accepts empty localmodels.kit-migrate/v1 payload", func(t *testing.T) {
		payload := `{"schema":"localmodels.kit-migrate/v1","tool_version":"0.1.0.dev114","ok":true,"migrated":[],"skipped_running":[],"unchanged":[],"foundations":[],"errors":[]}`
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			MigrateJSON: payload,
		})
		tool := &Tool{
			Python:          py,
			ModuleDirectory: mod,
			StateDirectory:  t.TempDir(),
			BaseDirectory:   t.TempDir(),
		}
		res, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
		if err != nil {
			t.Fatalf("runKitMigrate empty structured payload: %v", err)
		}
		if len(res.Migrated) != 0 || len(res.SkippedRunning) != 0 || len(res.Errors) != 0 {
			t.Fatalf("expected empty arrays, got %+v", res)
		}
	})

	t.Run("runKitMigrate rejects unexpected schema, ok=false, and invalid item types", func(t *testing.T) {
		cases := []struct {
			name        string
			payload     string
			wantErrPart string
		}{
			{
				name:        "unexpected_schema",
				payload:     `{"schema":"localmodels.wrong/v99","ok":true,"migrated":[],"skipped_running":[],"errors":[]}`,
				wantErrPart: "unexpected schema",
			},
			{
				name:        "ok_false_with_structured_error",
				payload:     `{"schema":"localmodels.kit-migrate/v1","ok":false,"migrated":[],"skipped_running":[],"errors":[{"kind":"deployment","name":"m1","error":"disk full"}]}`,
				wantErrPart: "ok=false: deployment:m1 (disk full)",
			},
			{
				name:        "ok_false_without_errors",
				payload:     `{"schema":"localmodels.kit-migrate/v1","ok":false,"migrated":[],"skipped_running":[],"errors":[]}`,
				wantErrPart: "ok=false",
			},
			{
				name:        "non_string_non_object_entry",
				payload:     `{"schema":"localmodels.kit-migrate/v1","ok":true,"migrated":[123],"skipped_running":[],"errors":[]}`,
				wantErrPart: "invalid JSON",
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
					MigrateJSON: tc.payload,
				})
				tool := &Tool{
					Python:          py,
					ModuleDirectory: mod,
					StateDirectory:  t.TempDir(),
					BaseDirectory:   t.TempDir(),
				}
				_, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
				if err == nil || !strings.Contains(err.Error(), tc.wantErrPart) {
					t.Fatalf("runKitMigrate(%s) error = %v, want substring %q", tc.name, err, tc.wantErrPart)
				}
			})
		}
	})

	t.Run("runKitMigrate surfaces structured errors on exit code 1 with empty stderr", func(t *testing.T) {
		py, mod := createRunnableStagedKitDir(t, t.TempDir(), fakeKitPythonConfig{
			MigrateExit: 1,
			MigrateJSON: `{
				"schema": "localmodels.kit-migrate/v1",
				"tool_version": "0.1.0.dev114",
				"python": "/tools/dev114/python/bin/python3.12",
				"python_minor": "3.12",
				"ok": false,
				"migrated": [],
				"skipped_running": [],
				"unchanged": [],
				"foundations": [],
				"errors": [
					{
						"kind": "deployment",
						"name": "broken-dep",
						"path": "/models/deployments/broken-dep",
						"code": "DEPLOYMENT_JSON_INVALID",
						"detail": "deployment.json is missing, unreadable, or invalid JSON"
					}
				]
			}`,
		})
		tool := &Tool{
			Python:          py,
			ModuleDirectory: mod,
			StateDirectory:  t.TempDir(),
			BaseDirectory:   t.TempDir(),
		}
		res, err := runKitMigrate(context.Background(), tool, nil, "", 10*time.Second)
		if err == nil {
			t.Fatal("expected error when kit migrate exits with code 1")
		}
		if !strings.Contains(err.Error(), "DEPLOYMENT_JSON_INVALID") || !strings.Contains(err.Error(), "deployment/broken-dep") {
			t.Fatalf("expected structured error detail in message, got %v", err)
		}
		if res.Schema != kitMigrateSchema || len(res.Errors) != 1 || res.Errors[0].Code != "DEPLOYMENT_JSON_INVALID" {
			t.Fatalf("expected parsed error report alongside error, got %+v", res)
		}
	})

	t.Run("parseKitMigrateOutput reports field, expected, and actual on schema mismatch", func(t *testing.T) {
		cases := []struct {
			name         string
			payload      string
			wantContains []string
		}{
			{
				name:         "string element in migrated array",
				payload:      `{"schema":"localmodels.kit-migrate/v1","ok":true,"migrated":["m1"],"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "migrated`, "expected object (kitMigrateEntry)", "got string"},
			},
			{
				name:         "object instead of array for migrated",
				payload:      `{"schema":"localmodels.kit-migrate/v1","ok":true,"migrated":{"name":"m1"},"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "migrated"`, "expected array of objects (kitMigrateEntry)", "got object"},
			},
			{
				name:         "wrong nested field type",
				payload:      `{"schema":"localmodels.kit-migrate/v1","ok":true,"migrated":[{"kind":123}],"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "migrated`, `.kind"`, "expected string", "got number"},
			},
			{
				name:         "unsupported schema version",
				payload:      `{"schema":"localmodels.kit-migrate/v2","ok":true,"migrated":[],"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "schema"`, `expected "localmodels.kit-migrate/v1"`, `got "localmodels.kit-migrate/v2"`},
			},
			{
				name:         "missing schema",
				payload:      `{"ok":true,"migrated":[],"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "schema"`, `expected "localmodels.kit-migrate/v1"`, "got missing"},
			},
			{
				name:         "missing ok field",
				payload:      `{"schema":"localmodels.kit-migrate/v1","migrated":[],"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "ok"`, "expected boolean", "got missing"},
			},
			{
				name:         "null migrated array",
				payload:      `{"schema":"localmodels.kit-migrate/v1","ok":true,"migrated":null,"skipped_running":[],"errors":[]}`,
				wantContains: []string{`field "migrated"`, "expected array of objects (kitMigrateEntry)", "got null"},
			},
			{
				name:         "top-level null",
				payload:      `null`,
				wantContains: []string{`field "<root>"`, "expected object (kitMigrateResult)", "got null"},
			},
			{
				name:         "top-level array",
				payload:      `[]`,
				wantContains: []string{`field "<root>"`, "expected object", "got array"},
			},
			{
				name:         "truncated JSON syntax",
				payload:      `{"schema":`,
				wantContains: []string{"invalid JSON syntax", "offset"},
			},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				_, err := parseKitMigrateOutput([]byte(tc.payload))
				if err == nil {
					t.Fatalf("expected parse error for %s", tc.name)
				}
				for _, want := range tc.wantContains {
					if !strings.Contains(err.Error(), want) {
						t.Fatalf("error %q missing %q", err.Error(), want)
					}
				}
			})
		}
	})
}
