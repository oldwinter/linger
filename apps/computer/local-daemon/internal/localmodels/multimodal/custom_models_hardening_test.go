package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/localmodels"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func TestHardeningCustomD1AndD2ProbeCloseAndRemoteCtxCancel(t *testing.T) {
	t.Run("ProbeInterruptedByManagerCloseReturnsManagerClosed", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "cd1a-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "cd1a-restore", false) })

		reqArrived := make(chan struct{})
		releaseSrv := make(chan struct{})
		var once sync.Once
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			once.Do(func() { close(reqArrived) })
			select {
			case <-releaseSrv:
			case <-r.Context().Done():
			}
		}))
		t.Cleanup(func() {
			close(releaseSrv)
			srv.Close()
		})

		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           t.TempDir(),
			PythonPath:               resolveArbiterTestPython3(t),
			HFEndpoint:               srv.URL,
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		if err := mgr.PrewarmExtracted(); err != nil {
			t.Fatalf("PrewarmExtracted: %v", err)
		}

		errCh := make(chan error, 1)
		go func() {
			_, pErr := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{
				RepoID: "org/slow-probe",
				Source: "huggingface",
			})
			errCh <- pErr
		}()

		select {
		case <-reqArrived:
		case <-time.After(10 * time.Second):
			t.Fatal("timed out waiting for probe HTTP request")
		}

		if err := mgr.Close(context.Background()); err != nil {
			t.Fatalf("Close: %v", err)
		}

		select {
		case pErr := <-errCh:
			var mmErr *ManagerActionError
			if !errors.As(pErr, &mmErr) || mmErr.Code != "MANAGER_CLOSED" {
				t.Fatalf("expected MANAGER_CLOSED when ProbeCustomModel is aborted by Close, got %v", pErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("ProbeCustomModel did not return after Manager.Close")
		}
	})

	t.Run("RemoteInstallCtxCancelTerminatesWorkerAndCleansDerivedStaging", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "cd2b-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "cd2b-restore", false) })

		workDir := t.TempDir()
		pidFile := filepath.Join(workDir, "custom_dl.pid")
		stopFile := filepath.Join(workDir, "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		stateDir := t.TempDir()
		baseDir := filepath.Join(stateDir, "models")
		customParent := filepath.Join(baseDir, "multimodal", "custom")

		script := "import os, pathlib, sys, time\n" +
			"job_id = ''\n" +
			"for i, a in enumerate(sys.argv):\n" +
			"    if a == '--job-id' and i + 1 < len(sys.argv):\n" +
			"        job_id = sys.argv[i + 1]\n" +
			"    elif a.startswith('--job-id='):\n" +
			"        job_id = a.split('=', 1)[1]\n" +
			"if 'install' in sys.argv:\n" +
			"    st = pathlib.Path(" + strconv.Quote(customParent) + ") / ('.custom-org-auto-id-repo-abcdef.tmp-' + job_id)\n" +
			"    st.mkdir(parents=True, exist_ok=True)\n" +
			"    (st / 'model.onnx.part').write_bytes(b'PART')\n" +
			"    pathlib.Path(" + strconv.Quote(pidFile) + ").write_text(str(os.getpid()))\n" +
			"    for _ in range(160):\n" +
			"        if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"            break\n" +
			"        time.sleep(0.05)\n" +
			"    sys.exit(0)\n" +
			"sys.stdout.write('{\"ok\":true,\"models\":[]}\\n')\n"

		modDir := writeHardeningMultimodalModule(t, script)
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           stateDir,
			BaseDirectory:            baseDir,
			PythonPath:               resolveArbiterTestPython3(t),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		callCtx, cancel := context.WithCancel(context.Background())
		errCh := make(chan error, 1)
		go func() {
			_, _, iErr := mgr.InstallCustomModel(callCtx, CustomModelInstallRequest{
				Mode:   "remote",
				RepoID: "org/auto-id-repo",
				Source: "huggingface",
				// ModelID intentionally omitted ("") to test auto-derived ID cleanup!
			})
			errCh <- iErr
		}()

		pid := waitHardeningPIDFile(t, pidFile, 5*time.Second)
		cancel()

		select {
		case iErr := <-errCh:
			if !errors.Is(iErr, context.Canceled) {
				t.Fatalf("expected context.Canceled, got %v", iErr)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("InstallCustomModel(remote) did not return on context cancel")
		}

		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			mgr.mu.Lock()
			rem := len(mgr.activeJobs)
			mgr.mu.Unlock()
			if rem == 0 && (!supportsProcessAliveProbe || !processAlive(pid)) {
				break
			}
			time.Sleep(25 * time.Millisecond)
		}
		mgr.mu.Lock()
		rem := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if rem != 0 || (supportsProcessAliveProbe && processAlive(pid)) {
			t.Fatalf("custom remote worker leaked after ctx cancel: activeJobs=%d alive=%v", rem, processAlive(pid))
		}
		entries, _ := os.ReadDir(customParent)
		for _, e := range entries {
			if strings.Contains(e.Name(), ".tmp-") {
				t.Fatalf("orphaned auto-derived custom staging dir %s left on disk", e.Name())
			}
		}
	})
}

func TestHardeningCustomD3ConcurrentDistinctCustomMutationsSucceedAndSameModelDedupes(t *testing.T) {
	t.Run("ConcurrentLocalImportsOfDistinctModelsAllSucceed", func(t *testing.T) {
		t.Parallel()
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           t.TempDir(),
			HomeDirectory:            t.TempDir(),
			PythonPath:               resolveArbiterTestPython3(t),
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })
		if err := mgr.PrewarmExtracted(); err != nil {
			t.Fatalf("PrewarmExtracted: %v", err)
		}

		const count = 6
		dirs := make([]string, count)
		for i := range count {
			d := filepath.Join(t.TempDir(), fmt.Sprintf("weights-%d", i))
			if err := os.MkdirAll(d, 0o700); err != nil {
				t.Fatalf("mkdir %s: %v", d, err)
			}
			if err := os.WriteFile(filepath.Join(d, "model.onnx"), []byte(fmt.Sprintf("ONNX-%d", i)), 0o600); err != nil {
				t.Fatalf("write weight %d: %v", i, err)
			}
			dirs[i] = d
		}

		errs := make([]error, count)
		var wg sync.WaitGroup
		gate := make(chan struct{})
		wg.Add(count)
		for i := range count {
			go func(idx int) {
				defer wg.Done()
				<-gate
				_, _, errs[idx] = mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
					Mode:      "local_import",
					LocalPath: dirs[idx],
					Category:  "embedding",
					Name:      fmt.Sprintf("Concurrent Model %d", idx),
					ModelID:   fmt.Sprintf("custom-conc-import-%d", idx),
				})
			}(i)
		}
		close(gate)
		wg.Wait()

		for i, e := range errs {
			if e != nil {
				t.Fatalf("concurrent local_import %d failed: %v", i, e)
			}
		}
		listed, err := mgr.ListCustomModels(context.Background())
		if err != nil {
			t.Fatalf("ListCustomModels: %v", err)
		}
		if len(listed) != count {
			t.Fatalf("ListCustomModels len = %d, want %d (%+v)", len(listed), count, listed)
		}
	})

	t.Run("ConcurrentDuplicateRemoteInstallSameDerivedTargetDedupesInGo", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "cd3b-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "cd3b-restore", false) })

		spawnsDir := t.TempDir()
		stopFile := filepath.Join(t.TempDir(), "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		script := "import json, os, pathlib, sys, time, uuid\n" +
			"if 'install' in sys.argv:\n" +
			"    (pathlib.Path(" + strconv.Quote(spawnsDir) + ") / uuid.uuid4().hex).write_text('1')\n" +
			"    sys.stdout.write(json.dumps({'event':'progress','target_id':'custom-org-dup-repo-123456','done_bytes':16}) + '\\n')\n" +
			"    sys.stdout.flush()\n" +
			"    for _ in range(80):\n" +
			"        if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"            break\n" +
			"        time.sleep(0.05)\n" +
			"    sys.exit(0)\n" +
			"sys.stdout.write('{\"ok\":true,\"models\":[]}\\n')\n"

		modDir := writeHardeningMultimodalModule(t, script)
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           t.TempDir(),
			PythonPath:               resolveArbiterTestPython3(t),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		const callers = 4
		errs := make([]error, callers)
		var wg sync.WaitGroup
		gate := make(chan struct{})
		wg.Add(callers)
		for i := range callers {
			go func(idx int) {
				defer wg.Done()
				<-gate
				_, _, errs[idx] = mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
					Mode:   "remote",
					RepoID: "org/dup-repo",
					Source: "huggingface",
				})
			}(i)
		}
		close(gate)
		wg.Wait()

		var okCount, runningCount int
		for _, e := range errs {
			if e == nil {
				okCount++
				continue
			}
			var mmErr *ManagerActionError
			if errors.As(e, &mmErr) && mmErr.Code == "JOB_RUNNING" {
				runningCount++
			} else {
				t.Fatalf("unexpected error: %v", e)
			}
		}
		if okCount != 1 || runningCount != callers-1 {
			t.Fatalf("okCount=%d runningCount=%d, want 1 and %d", okCount, runningCount, callers-1)
		}
		spawned, _ := os.ReadDir(spawnsDir)
		if len(spawned) != 1 {
			t.Fatalf("spawned %d Python workers for duplicate derived custom install, want 1", len(spawned))
		}
	})
}

func TestHardeningCustomD4FailClosedCorruptJSONResponses(t *testing.T) {
	t.Parallel()
	modeFile := filepath.Join(t.TempDir(), "custom_mode.txt")
	script := "import pathlib, sys\n" +
		"mode = pathlib.Path(" + strconv.Quote(modeFile) + ").read_text().strip()\n" +
		"if mode == 'null':\n" +
		"    sys.stdout.write('null\\n')\n" +
		"elif mode == 'empty':\n" +
		"    pass\n" +
		"elif mode == 'corrupt':\n" +
		"    sys.stdout.write('{truncated\\n')\n" +
		"elif mode == 'ok_false_no_code':\n" +
		"    sys.stdout.write('{\"ok\":false}\\n')\n" +
		"elif mode == 'oversize':\n" +
		"    sys.stdout.write('{\"ok\":true,\"models\":[],\"pad\":\"' + ('z'*1100000) + '\"}')\n" +
		"sys.stdout.flush()\n" +
		"sys.exit(0)\n"

	modDir := writeHardeningMultimodalModule(t, script)
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		ModuleDirectory:          modDir,
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	validDir := t.TempDir()
	for _, mode := range []string{"null", "empty", "corrupt", "ok_false_no_code", "oversize"} {
		if err := os.WriteFile(modeFile, []byte(mode), 0o600); err != nil {
			t.Fatalf("write modeFile: %v", err)
		}
		if models, err := mgr.ListCustomModels(context.Background()); err == nil {
			t.Fatalf("ListCustomModels(mode=%s) unexpectedly succeeded with %+v", mode, models)
		}
		if mdl, models, err := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
			Mode:      "local_import",
			LocalPath: validDir,
			ModelID:   "custom-valid-id",
		}); err == nil {
			t.Fatalf("InstallCustomModel(local_import, mode=%s) unexpectedly succeeded with model=%+v models=%+v", mode, mdl, models)
		}
		if res, models, err := mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{
			ModelID: "custom-valid-id",
			Mode:    "remove",
		}); err == nil {
			t.Fatalf("RemoveCustomModel(mode=%s) unexpectedly succeeded with res=%+v models=%+v", mode, res, models)
		}
	}
}

func TestHardeningCustomD5FlagInjectionAndInvalidUTF8Rejected(t *testing.T) {
	t.Parallel()
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// 1. Leading-dash LocalPath must fail closed with INVALID_LOCAL_PATH, never trigger argparse --help.
	if _, _, err := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
		Mode:      "local_import",
		LocalPath: "--help",
	}); err == nil {
		t.Fatal("expected leading-dash LocalPath to fail")
	} else {
		var mmErr *ManagerActionError
		if !errors.As(err, &mmErr) || mmErr.Code != "INVALID_LOCAL_PATH" {
			t.Fatalf("expected INVALID_LOCAL_PATH for LocalPath=--help, got %v", err)
		}
	}

	// 2. Invalid UTF-8 or control chars in Name must fail closed with INVALID_REQUEST before spawning Python.
	userDir := filepath.Join(t.TempDir(), "dash-name-weights")
	if err := os.MkdirAll(userDir, 0o700); err != nil {
		t.Fatalf("mkdir userDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(userDir, "model.onnx"), []byte("ONNXDATA"), 0o600); err != nil {
		t.Fatalf("write model.onnx: %v", err)
	}

	for _, badName := range []string{
		string([]byte{0xff, 0xfe, 'a'}),
		"bad\x00name",
		"bad\nname",
		"bad\rname",
		"bad\x7fname",
	} {
		_, _, bErr := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
			Mode:      "local_import",
			LocalPath: userDir,
			Name:      badName,
			ModelID:   "custom-bad-name-test",
		})
		var mmErr *ManagerActionError
		if !errors.As(bErr, &mmErr) || mmErr.Code != "INVALID_REQUEST" {
			t.Fatalf("badName=%q: expected INVALID_REQUEST, got %v", badName, bErr)
		}
	}

	// 3. Valid names starting with '-' or '--' must be registered literally without argparse flag smuggling.
	for i, dashName := range []string{"--help", "-quantized-8bit"} {
		dir := filepath.Join(t.TempDir(), fmt.Sprintf("dir-%d", i))
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatalf("mkdir: %v", err)
		}
		if err := os.WriteFile(filepath.Join(dir, "model.onnx"), []byte("WEIGHTS"), 0o600); err != nil {
			t.Fatalf("write: %v", err)
		}
		mdl, _, iErr := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
			Mode:      "local_import",
			LocalPath: dir,
			Name:      dashName,
			ModelID:   fmt.Sprintf("custom-dash-name-%d", i),
		})
		if iErr != nil || mdl == nil || mdl.Name != dashName {
			t.Fatalf("InstallCustomModel(Name=%q): err=%v mdl=%+v", dashName, iErr, mdl)
		}
	}
}

func TestHardeningCustomD6MemoryFitOverflowHugeProbeSizesAndHFEndpointValidation(t *testing.T) {
	t.Run("MemoryFitOverflowFree80PercentAndHugeOrMissingPeakGrading", func(t *testing.T) {
		t.Parallel()
		// 1. Safe budget near MaxUint64/4 must not overflow uint64 when computing 80% comfortable threshold.
		hugeBudget := uint64(math.MaxUint64 / 4)
		wantComfortable := mulPercentFloor(hugeBudget, 80)
		halfBudgetPeak := int64(math.MaxInt64 / 4)
		if uint64(halfBudgetPeak) > wantComfortable {
			t.Fatalf("unexpected test setup: %d > %d", halfBudgetPeak, wantComfortable)
		}
		if got := gradeCustomProbeMemoryFitForBudget(halfBudgetPeak, 0, hugeBudget); got != localmodels.HubFitFitsComfortably {
			t.Fatalf("gradeCustomProbeMemoryFitForBudget(%d, 0, %d) = %q, want %q",
				halfBudgetPeak, hugeBudget, got, localmodels.HubFitFitsComfortably)
		}

		// 2. Production default budget lookup preserves unknown (0) on hosts where unified memory is
		// unavailable (!darwin), while matching ComputeSafeMultimodalBudget when unified RAM is known.
		hostTotal, hostMetal := localmodels.DetectHostUnifiedMemory()
		var wantDefaultBudget uint64
		if hostTotal > 0 {
			wantDefaultBudget = ComputeSafeMultimodalBudget(hostTotal, hostMetal)
		}
		if gotDefault := defaultCustomProbeSafeMemoryBudget(); gotDefault != wantDefaultBudget {
			t.Fatalf("defaultCustomProbeSafeMemoryBudget() = %d, want %d", gotDefault, wantDefaultBudget)
		}

		// 3. Remote probe emitting > MaxInt64 byte sizes, disk-only sizes, or tight/comfortable footprints
		// must parse cleanly without overflow and grade deterministically across macOS, Linux, and Windows
		// under both an injected 24 GiB host budget (safeBudget > 0) and an unknown host budget (safeBudget == 0).
		modeFile := filepath.Join(t.TempDir(), "probe_mode.txt")
		script := "import pathlib, sys\n" +
			"mode = pathlib.Path(" + strconv.Quote(modeFile) + ").read_text().strip()\n" +
			"if mode == 'huge_uint64':\n" +
			"    sys.stdout.write('{\"event\":\"result\",\"ok\":true,\"probe\":{\"repo_id\":\"org/huge\",\"source\":\"huggingface\",\"suggested_id\":\"custom-huge-123456\",\"suggested_name\":\"huge\",\"detected_format\":\"safetensors\",\"suggested_category\":\"llm\",\"suggested_engine\":\"omlx\",\"estimated_disk_bytes\":10000000000000000000,\"estimated_peak_bytes\":12000000000000000000,\"file_count\":4,\"weight_file_count\":2,\"has_weights\":true}}\\n')\n" +
			"elif mode == 'disk_only_20gib':\n" +
			"    sys.stdout.write('{\"event\":\"result\",\"ok\":true,\"probe\":{\"repo_id\":\"org/disk20\",\"source\":\"huggingface\",\"suggested_id\":\"custom-disk20-123456\",\"suggested_name\":\"disk20\",\"detected_format\":\"onnx\",\"suggested_category\":\"embedding\",\"suggested_engine\":\"onnx-runtime\",\"estimated_disk_bytes\":21474836480,\"estimated_peak_bytes\":0,\"file_count\":2,\"weight_file_count\":1,\"has_weights\":true}}\\n')\n" +
			"elif mode == 'tight_15gib':\n" +
			"    sys.stdout.write('{\"event\":\"result\",\"ok\":true,\"probe\":{\"repo_id\":\"org/tight15\",\"source\":\"huggingface\",\"suggested_id\":\"custom-tight15-123456\",\"suggested_name\":\"tight15\",\"detected_format\":\"safetensors\",\"suggested_category\":\"llm\",\"suggested_engine\":\"omlx\",\"estimated_disk_bytes\":12884901888,\"estimated_peak_bytes\":16106127360,\"file_count\":2,\"weight_file_count\":1,\"has_weights\":true}}\\n')\n" +
			"elif mode == 'comfortable_2gib':\n" +
			"    sys.stdout.write('{\"event\":\"result\",\"ok\":true,\"probe\":{\"repo_id\":\"org/fit2\",\"source\":\"huggingface\",\"suggested_id\":\"custom-fit2-123456\",\"suggested_name\":\"fit2\",\"detected_format\":\"onnx\",\"suggested_category\":\"embedding\",\"suggested_engine\":\"onnx-runtime\",\"estimated_disk_bytes\":2147483648,\"estimated_peak_bytes\":0,\"file_count\":2,\"weight_file_count\":1,\"has_weights\":true}}\\n')\n" +
			"elif mode == 'negative_bytes':\n" +
			"    sys.stdout.write('{\"event\":\"result\",\"ok\":true,\"probe\":{\"repo_id\":\"org/neg\",\"source\":\"huggingface\",\"suggested_id\":\"custom-neg-123456\",\"suggested_name\":\"neg\",\"detected_format\":\"onnx\",\"suggested_category\":\"embedding\",\"suggested_engine\":\"onnx-runtime\",\"estimated_disk_bytes\":-1024,\"estimated_peak_bytes\":-2048,\"file_count\":1,\"weight_file_count\":1,\"has_weights\":true}}\\n')\n" +
			"sys.stdout.flush()\n" +
			"sys.exit(0)\n"

		modDir := writeHardeningMultimodalModule(t, script)
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           t.TempDir(),
			PythonPath:               resolveArbiterTestPython3(t),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		var injectedBudget atomic.Uint64
		injectedBudget.Store(ComputeSafeMultimodalBudget(24<<30, 0))
		mgr.safeMemoryBudgetFn = injectedBudget.Load

		runProbeMode := func(mode, repo string) CustomModelProbeResult {
			t.Helper()
			if err := os.WriteFile(modeFile, []byte(mode), 0o600); err != nil {
				t.Fatalf("write modeFile(%s): %v", mode, err)
			}
			res, pErr := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{RepoID: repo, Source: "huggingface"})
			if pErr != nil {
				t.Fatalf("ProbeCustomModel(%s): %v", mode, pErr)
			}
			return res
		}

		hugeRes := runProbeMode("huge_uint64", "org/huge")
		if hugeRes.EstimatedDiskBytes != math.MaxInt64 || hugeRes.EstimatedPeakBytes != math.MaxInt64 || hugeRes.Fit != localmodels.HubFitExceedsBudget {
			t.Fatalf("unexpected huge_uint64 probe result under 24GiB budget: %+v", hugeRes)
		}

		diskOnlyRes := runProbeMode("disk_only_20gib", "org/disk20")
		if diskOnlyRes.EstimatedPeakBytes < diskOnlyRes.EstimatedDiskBytes || diskOnlyRes.Fit != localmodels.HubFitExceedsBudget {
			t.Fatalf("expected derived peak >= disk and exceeds_budget Fit for 20GiB model on 24GiB budget, got %+v", diskOnlyRes)
		}

		tightRes := runProbeMode("tight_15gib", "org/tight15")
		if tightRes.Fit != localmodels.HubFitTightFit {
			t.Fatalf("expected tight_fit for 15GiB peak under 24GiB budget, got %+v", tightRes)
		}

		fitRes := runProbeMode("comfortable_2gib", "org/fit2")
		if fitRes.EstimatedPeakBytes < fitRes.EstimatedDiskBytes || fitRes.Fit != localmodels.HubFitFitsComfortably {
			t.Fatalf("expected derived peak >= disk and fits_comfortably for 2GiB model under 24GiB budget, got %+v", fitRes)
		}

		// When host safe budget is unknown (safeBudget == 0, matching non-Apple-Silicon hosts),
		// ProbeCustomModel must still saturate/derive sizes cleanly and report Fit="unknown".
		injectedBudget.Store(0)
		for _, tc := range []struct {
			mode     string
			repo     string
			wantDisk int64
			wantPeak int64
		}{
			{mode: "huge_uint64", repo: "org/huge", wantDisk: math.MaxInt64, wantPeak: math.MaxInt64},
			{mode: "disk_only_20gib", repo: "org/disk20", wantDisk: 20 << 30, wantPeak: deriveSafePeakBytesFromDisk(20 << 30)},
			{mode: "comfortable_2gib", repo: "org/fit2", wantDisk: 2 << 30, wantPeak: deriveSafePeakBytesFromDisk(2 << 30)},
		} {
			res := runProbeMode(tc.mode, tc.repo)
			if res.EstimatedDiskBytes != tc.wantDisk || res.EstimatedPeakBytes != tc.wantPeak || res.Fit != localmodels.HubFitUnknown {
				t.Fatalf("safeBudget=0 mode=%s: got %+v, want disk=%d peak=%d fit=%q",
					tc.mode, res, tc.wantDisk, tc.wantPeak, localmodels.HubFitUnknown)
			}
		}

		if err := os.WriteFile(modeFile, []byte("negative_bytes"), 0o600); err != nil {
			t.Fatalf("write modeFile: %v", err)
		}
		if negRes, negErr := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{RepoID: "org/neg", Source: "huggingface"}); negErr == nil {
			t.Fatalf("expected negative probe byte sizes to fail closed, got %+v", negRes)
		}
	})

	t.Run("RejectsInvalidOrNonLoopbackPlainHTTPHFEndpointBeforeSpawn", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "cd6b-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "cd6b-restore", false) })

		spawnMarker := filepath.Join(t.TempDir(), "should-not-spawn")
		modDir := writeHardeningMultimodalModule(t,
			"import pathlib, sys\n"+
				"pathlib.Path("+strconv.Quote(spawnMarker)+").write_text('1')\n"+
				"sys.exit(0)\n",
		)

		badEndpoints := []string{
			"http://huggingface.co",
			"https://evil.example.com",
			"http://0.0.0.0:8080",
			"http://169.254.169.254",
			"https://user:secret@huggingface.co",
			"ftp://127.0.0.1:8080",
		}
		for _, badEP := range badEndpoints {
			ledger := &networkactivity.Ledger{}
			mgr, err := NewManager(ManagerConfig{
				StateDirectory:           t.TempDir(),
				ModuleDirectory:          modDir,
				HFEndpoint:               badEP,
				AllowUnsupportedPlatform: true,
				ActivityLedger:           ledger,
			})
			if err != nil {
				t.Fatalf("NewManager(%q): %v", badEP, err)
			}

			for _, airgapOn := range []bool{false, true} {
				_, _ = airgap.SetEnabled(airgapOn, "cd6b-toggle", false)

				_, actErr := mgr.Act(context.Background(), ManagerActionRequest{
					TargetType: "model",
					TargetID:   "qwen3-embedding-0.6b",
					Action:     "download",
				})
				var mmErr *ManagerActionError
				if !errors.As(actErr, &mmErr) || mmErr.Code != "INVALID_ENDPOINT" {
					t.Fatalf("HFEndpoint=%q airgap=%v Act(download): got %v, want INVALID_ENDPOINT", badEP, airgapOn, actErr)
				}

				_, pErr := mgr.ProbeCustomModel(context.Background(), CustomModelProbeRequest{
					RepoID: "BAAI/bge-m3-onnx",
					Source: "huggingface",
				})
				if !errors.As(pErr, &mmErr) || mmErr.Code != "INVALID_ENDPOINT" {
					t.Fatalf("HFEndpoint=%q airgap=%v ProbeCustomModel: got %v, want INVALID_ENDPOINT", badEP, airgapOn, pErr)
				}

				_, _, iErr := mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
					Mode:   "remote",
					RepoID: "BAAI/bge-m3-onnx",
					Source: "huggingface",
				})
				if !errors.As(iErr, &mmErr) || mmErr.Code != "INVALID_ENDPOINT" {
					t.Fatalf("HFEndpoint=%q airgap=%v InstallCustomModel(remote): got %v, want INVALID_ENDPOINT", badEP, airgapOn, iErr)
				}
			}
			if events := ledger.Snapshot(""); len(events) != 0 {
				t.Fatalf("invalid HFEndpoint %q must not record attacker hosts in networkactivity ledger: %+v", badEP, events)
			}
			_ = mgr.Close(context.Background())
		}
		if _, statErr := os.Stat(spawnMarker); !os.IsNotExist(statErr) {
			t.Fatal("Python worker must not spawn when HFEndpoint is invalid")
		}
	})
}

func TestHardeningCustomDeriveModelIDMatchesPython(t *testing.T) {
	t.Parallel()
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	py, err := mgr.resolvePython()
	if err != nil {
		t.Fatalf("resolvePython: %v", err)
	}
	modDir, err := mgr.resolveModuleDir()
	if err != nil {
		t.Fatalf("resolveModuleDir: %v", err)
	}

	seeds := []string{
		"BAAI/bge-m3-onnx",
		"mlx-community/Qwen3-Embedding-0.6B-8bit",
		"Org.Name--1/Model..Name__v2-int8",
		"a/b",
		strings.Repeat("a", 40) + "/" + strings.Repeat("b", 60),
		"Owner_123/Repo.-_Name.ONNX",
		"  spaced/repo-name  ",
		"---/...___",
	}
	payload, err := json.Marshal(seeds)
	if err != nil {
		t.Fatalf("marshal seeds: %v", err)
	}

	cmd := exec.Command(
		py,
		"-P", "-s", "-c",
		"import json, sys; from localmodels_multimodal.custom_models import derive_custom_model_id; "+
			"seeds = json.loads(sys.argv[1]); print(json.dumps([derive_custom_model_id(s) for s in seeds]))",
		string(payload),
	)
	cmd.Dir = modDir
	cmd.Env = append(os.Environ(), "PYTHONPATH="+modDir)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("python derive_custom_model_id: %v (%s)", err, string(out))
	}
	var want []string
	if err := json.Unmarshal(out, &want); err != nil || len(want) != len(seeds) {
		t.Fatalf("decode python output: err=%v out=%s", err, string(out))
	}
	for i, seed := range seeds {
		got := deriveCustomModelID(seed)
		if got != want[i] {
			t.Fatalf("deriveCustomModelID(%q) = %q, python want %q", seed, got, want[i])
		}
	}
}
