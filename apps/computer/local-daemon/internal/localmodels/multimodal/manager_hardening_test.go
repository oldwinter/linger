package multimodal

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

func writeHardeningMultimodalModule(t *testing.T, mainBody string) string {
	t.Helper()
	modDir := t.TempDir()
	pkgDir := filepath.Join(modDir, "localmodels_multimodal")
	if err := os.MkdirAll(pkgDir, 0o700); err != nil {
		t.Fatalf("mkdir pkgDir: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__init__.py"), []byte(""), 0o600); err != nil {
		t.Fatalf("write __init__.py: %v", err)
	}
	if err := os.WriteFile(filepath.Join(pkgDir, "__main__.py"), []byte(mainBody), 0o600); err != nil {
		t.Fatalf("write __main__.py: %v", err)
	}
	return modDir
}

func waitHardeningPIDFile(t *testing.T, path string, timeout time.Duration) int {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		raw, err := os.ReadFile(path)
		if err == nil {
			if pid, convErr := strconv.Atoi(strings.TrimSpace(string(raw))); convErr == nil && pid > 1 {
				return pid
			}
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for PID file %s", path)
	return 0
}

func TestHardeningD1ManagerCloseRejectsAndInterruptsSyncAndDrainsReap(t *testing.T) {
	t.Run("RejectsCallsAfterCloseWithoutSpawning", func(t *testing.T) {
		t.Parallel()
		spawnMarker := filepath.Join(t.TempDir(), "spawned-after-close")
		modDir := writeHardeningMultimodalModule(t,
			"import pathlib, sys\n"+
				"pathlib.Path("+strconv.Quote(spawnMarker)+").write_text('spawned')\n"+
				"print('{\"schema\":\"s\",\"ok\":true,\"engines\":[],\"models\":[]}')\n"+
				"sys.exit(0)\n",
		)
		var serviceCtrlCalled bool
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           t.TempDir(),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
			OnOMLXServiceControl: func(context.Context, string) error {
				serviceCtrlCalled = true
				return nil
			},
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		if err := mgr.Close(context.Background()); err != nil {
			t.Fatalf("Close: %v", err)
		}

		assertClosed := func(label string, gotErr error) {
			t.Helper()
			var mmErr *ManagerActionError
			if !errors.As(gotErr, &mmErr) || mmErr.Code != "MANAGER_CLOSED" {
				t.Fatalf("%s after Close: got err=%v, want MANAGER_CLOSED", label, gotErr)
			}
		}

		_, err = mgr.Status(context.Background())
		assertClosed("Status", err)

		_, err = mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "remove",
		})
		assertClosed("Act(remove)", err)

		_, err = mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "engine",
			TargetID:   "omlx",
			Action:     "start",
		})
		assertClosed("Act(start)", err)
		if serviceCtrlCalled {
			t.Fatal("OnOMLXServiceControl must not run after Manager.Close")
		}

		_, err = mgr.ListCustomModels(context.Background())
		assertClosed("ListCustomModels", err)

		_, _, err = mgr.InstallCustomModel(context.Background(), CustomModelInstallRequest{
			Mode:      "local_import",
			LocalPath: t.TempDir(),
		})
		assertClosed("InstallCustomModel(local_import)", err)

		_, _, err = mgr.RemoveCustomModel(context.Background(), CustomModelRemoveRequest{
			ModelID: "custom-demo-entry",
			Mode:    "remove",
		})
		assertClosed("RemoveCustomModel", err)

		if _, statErr := os.Stat(spawnMarker); !os.IsNotExist(statErr) {
			t.Fatalf("expected 0 Python spawns after Close, statErr=%v", statErr)
		}
	})

	t.Run("CloseHonorsContextCancelAndWaitsForChildReapAndStagingCleanup", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "d1b-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "d1b-restore", false) })

		workDir := t.TempDir()
		pidFile := filepath.Join(workDir, "worker.pid")
		stopFile := filepath.Join(workDir, "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		stateDir := t.TempDir()
		omlxDir := filepath.Join(stateDir, "local-models", "omlx", "models")

		script := "import json, os, pathlib, signal, sys, time\n" +
			"signal.signal(signal.SIGTERM, signal.SIG_IGN)\n" +
			"job_id = ''\n" +
			"for i, a in enumerate(sys.argv):\n" +
			"    if a == '--job-id' and i + 1 < len(sys.argv):\n" +
			"        job_id = sys.argv[i + 1]\n" +
			"    elif a.startswith('--job-id='):\n" +
			"        job_id = a.split('=', 1)[1]\n" +
			"if 'download' in sys.argv:\n" +
			"    st = pathlib.Path(" + strconv.Quote(omlxDir) + ") / ('.Qwen3-Embedding-0.6B-8bit.tmp-' + job_id)\n" +
			"    st.mkdir(parents=True, exist_ok=True)\n" +
			"    (st / 'weights.part').write_bytes(b'PARTIAL')\n" +
			"    pathlib.Path(" + strconv.Quote(pidFile) + ").write_text(str(os.getpid()))\n" +
			"    sys.stdout.write(json.dumps({'event':'progress','done_bytes':7}) + '\\n')\n" +
			"    sys.stdout.flush()\n" +
			"    for _ in range(160):\n" +
			"        if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"            break\n" +
			"        time.sleep(0.05)\n" +
			"    sys.exit(0)\n" +
			"sys.stdout.write(json.dumps({'schema':'s','version':'1','engines':[],'models':[]}) + '\\n')\n" +
			"sys.stdout.flush()\n"

		modDir := writeHardeningMultimodalModule(t, script)
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           stateDir,
			PythonPath:               resolveArbiterTestPython3(t),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}

		if _, err := mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "download",
		}); err != nil {
			t.Fatalf("Act(download): %v", err)
		}
		pid := waitHardeningPIDFile(t, pidFile, 5*time.Second)

		closeCtx, cancelClose := context.WithCancel(context.Background())
		go func() {
			time.Sleep(80 * time.Millisecond)
			cancelClose()
		}()

		start := time.Now()
		if err := mgr.Close(closeCtx); err != nil {
			t.Fatalf("Close: %v", err)
		}
		elapsed := time.Since(start)
		if elapsed >= 2200*time.Millisecond {
			t.Fatalf("Close ignored canceled context without deadline (took %v, want < 2.2s)", elapsed)
		}

		mgr.mu.Lock()
		remaining := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if remaining != 0 {
			t.Fatalf("Close returned before reaping activeJobs: remaining=%d", remaining)
		}
		if supportsProcessAliveProbe && processAlive(pid) {
			t.Fatalf("worker PID %d still alive right after Close returned", pid)
		}
		entries, _ := os.ReadDir(omlxDir)
		for _, e := range entries {
			if strings.Contains(e.Name(), ".tmp-") {
				t.Fatalf("staging directory %s still present after Close returned", e.Name())
			}
		}
	})

	t.Run("CloseInterruptsInFlightSyncCommand", func(t *testing.T) {
		t.Parallel()
		workDir := t.TempDir()
		pidFile := filepath.Join(workDir, "sync.pid")
		stopFile := filepath.Join(workDir, "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		script := "import os, pathlib, sys, time\n" +
			"pathlib.Path(" + strconv.Quote(pidFile) + ").write_text(str(os.getpid()))\n" +
			"for _ in range(160):\n" +
			"    if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"        break\n" +
			"    time.sleep(0.05)\n" +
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

		statusErrCh := make(chan error, 1)
		go func() {
			_, sErr := mgr.Status(context.Background())
			statusErrCh <- sErr
		}()

		pid := waitHardeningPIDFile(t, pidFile, 5*time.Second)
		if err := mgr.Close(context.Background()); err != nil {
			t.Fatalf("Close: %v", err)
		}

		select {
		case sErr := <-statusErrCh:
			if sErr == nil {
				t.Fatal("expected in-flight Status interrupted by Close to fail")
			}
		case <-time.After(1500 * time.Millisecond):
			t.Fatal("in-flight Status continued running after Manager.Close returned")
		}
		if supportsProcessAliveProbe && processAlive(pid) {
			t.Fatalf("sync worker PID %d survived Manager.Close", pid)
		}
	})
}

func TestHardeningD2AsyncCtxCancelAndPostStdoutEOFKillabilityAndSyncLineageReap(t *testing.T) {
	t.Run("AsyncCtxCancelBeforeAndDuringAckTerminatesWorker", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "d2a-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "d2a-restore", false) })

		workDir := t.TempDir()
		pidFile := filepath.Join(workDir, "async.pid")
		stopFile := filepath.Join(workDir, "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		stateDir := t.TempDir()
		omlxDir := filepath.Join(stateDir, "local-models", "omlx", "models")

		script := "import os, pathlib, sys, time\n" +
			"job_id = ''\n" +
			"for i, a in enumerate(sys.argv):\n" +
			"    if a == '--job-id' and i + 1 < len(sys.argv):\n" +
			"        job_id = sys.argv[i + 1]\n" +
			"    elif a.startswith('--job-id='):\n" +
			"        job_id = a.split('=', 1)[1]\n" +
			"st = pathlib.Path(" + strconv.Quote(omlxDir) + ") / ('.Qwen3-Embedding-0.6B-8bit.tmp-' + job_id)\n" +
			"st.mkdir(parents=True, exist_ok=True)\n" +
			"(st / 'chunk.part').write_bytes(b'1234')\n" +
			"pathlib.Path(" + strconv.Quote(pidFile) + ").write_text(str(os.getpid()))\n" +
			"for _ in range(160):\n" +
			"    if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"        break\n" +
			"    time.sleep(0.05)\n"

		modDir := writeHardeningMultimodalModule(t, script)
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           stateDir,
			PythonPath:               resolveArbiterTestPython3(t),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		// 1. Pre-canceled context must NOT spawn Python at all.
		preCanceled, preCancel := context.WithCancel(context.Background())
		preCancel()
		if _, err := mgr.Act(preCanceled, ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "download",
		}); !errors.Is(err, context.Canceled) {
			t.Fatalf("expected context.Canceled on pre-canceled ctx, got %v", err)
		}
		if _, statErr := os.Stat(pidFile); !os.IsNotExist(statErr) {
			t.Fatalf("pre-canceled Act must not spawn Python worker, statErr=%v", statErr)
		}

		// 2. Context canceled while waiting for initial ack must kill & reap the worker.
		liveCtx, cancelLive := context.WithCancel(context.Background())
		actErrCh := make(chan error, 1)
		go func() {
			_, aErr := mgr.Act(liveCtx, ManagerActionRequest{
				TargetType: "model",
				TargetID:   "qwen3-embedding-0.6b",
				Action:     "download",
			})
			actErrCh <- aErr
		}()

		pid := waitHardeningPIDFile(t, pidFile, 5*time.Second)
		cancelLive()

		select {
		case aErr := <-actErrCh:
			if !errors.Is(aErr, context.Canceled) {
				t.Fatalf("expected context.Canceled, got %v", aErr)
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Act did not return promptly on context cancel")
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
			t.Fatalf("worker leaked after pre-ack ctx cancel: activeJobs=%d alive=%v", rem, processAlive(pid))
		}
		entries, _ := os.ReadDir(omlxDir)
		for _, e := range entries {
			if strings.Contains(e.Name(), ".tmp-") {
				t.Fatalf("orphaned staging dir %s left after pre-ack ctx cancel", e.Name())
			}
		}
	})

	t.Run("PostStdoutEOFWorkerStillKilledByClose", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "d2b-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "d2b-restore", false) })

		workDir := t.TempDir()
		pidFile := filepath.Join(workDir, "eof.pid")
		eofMarker := filepath.Join(workDir, "stdout-closed")
		stopFile := filepath.Join(workDir, "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		script := "import json, os, pathlib, sys, time\n" +
			"if 'download' in sys.argv:\n" +
			"    pathlib.Path(" + strconv.Quote(pidFile) + ").write_text(str(os.getpid()))\n" +
			"    sys.stdout.write(json.dumps({'event':'progress','done_bytes':16}) + '\\n')\n" +
			"    sys.stdout.flush()\n" +
			"    devnull = os.open(os.devnull, os.O_WRONLY)\n" +
			"    os.dup2(devnull, 1)\n" +
			"    os.close(devnull)\n" +
			"    sys.stdout.close()\n" +
			"    pathlib.Path(" + strconv.Quote(eofMarker) + ").write_text('closed')\n" +
			"    for _ in range(160):\n" +
			"        if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"            break\n" +
			"        time.sleep(0.05)\n" +
			"    sys.exit(0)\n" +
			"sys.stdout.write(json.dumps({'schema':'s','version':'1','engines':[],'models':[]}) + '\\n')\n" +
			"sys.stdout.flush()\n"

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

		if _, err := mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "download",
		}); err != nil {
			t.Fatalf("Act(download): %v", err)
		}
		pid := waitHardeningPIDFile(t, pidFile, 5*time.Second)

		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if _, statErr := os.Stat(eofMarker); statErr == nil {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		// Give watcher goroutine a moment to hit stdout EOF and enter process.Wait.
		time.Sleep(80 * time.Millisecond)

		closeDone := make(chan error, 1)
		go func() {
			closeCtx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
			defer cancel()
			closeDone <- mgr.Close(closeCtx)
		}()

		select {
		case cErr := <-closeDone:
			if cErr != nil {
				t.Fatalf("Close: %v", cErr)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("Close hung on post-stdout-EOF worker")
		}

		mgr.mu.Lock()
		rem := len(mgr.activeJobs)
		mgr.mu.Unlock()
		if rem != 0 || (supportsProcessAliveProbe && processAlive(pid)) {
			t.Fatalf("post-stdout-EOF worker survived Close: activeJobs=%d alive=%v", rem, processAlive(pid))
		}
	})

	t.Run("SyncCancelReapsDetachedPipeHoldingGrandchildWithoutHang", func(t *testing.T) {
		t.Parallel()
		workDir := t.TempDir()
		grandPIDFile := filepath.Join(workDir, "grand.pid")
		stopFile := filepath.Join(workDir, "stop")
		t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

		childCode := "import os, pathlib, time; " +
			"pathlib.Path(" + strconv.Quote(grandPIDFile) + ").write_text(str(os.getpid())); " +
			"[time.sleep(0.05) for _ in range(160) if not os.path.exists(" + strconv.Quote(stopFile) + ")]"
		script := "import os, subprocess, sys, time\n" +
			"kwargs = {'start_new_session': True}\n" +
			"subprocess.Popen([sys.executable, '-P', '-s', '-c', " + strconv.Quote(childCode) + "], **kwargs)\n" +
			"for _ in range(160):\n" +
			"    if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
			"        break\n" +
			"    time.sleep(0.05)\n"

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

		callCtx, cancel := context.WithCancel(context.Background())
		doneCh := make(chan error, 1)
		go func() {
			_, sErr := mgr.Status(callCtx)
			doneCh <- sErr
		}()

		grandPID := waitHardeningPIDFile(t, grandPIDFile, 5*time.Second)
		cancel()

		select {
		case sErr := <-doneCh:
			if sErr == nil {
				t.Fatal("expected Status error on canceled context")
			}
		case <-time.After(3 * time.Second):
			t.Fatal("Status hung after ctx cancel due to pipe-holding detached grandchild")
		}

		if supportsProcessAliveProbe {
			assertGrandchildReaped(t, grandPID, 2*time.Second)
		}
	})
}

func TestHardeningD3InProcessDoubleStartRejectedAtomically(t *testing.T) {
	prevAirgap := airgap.Enabled()
	_, _ = airgap.SetEnabled(false, "d3-init", false)
	t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "d3-restore", false) })

	spawnsDir := t.TempDir()
	stopFile := filepath.Join(t.TempDir(), "stop")
	t.Cleanup(func() { _ = os.WriteFile(stopFile, []byte("1"), 0o600) })

	script := "import json, os, pathlib, sys, time, uuid\n" +
		"if 'download' in sys.argv:\n" +
		"    (pathlib.Path(" + strconv.Quote(spawnsDir) + ") / uuid.uuid4().hex).write_text('1')\n" +
		"    sys.stdout.write(json.dumps({'event':'progress','done_bytes':32}) + '\\n')\n" +
		"    sys.stdout.flush()\n" +
		"    for _ in range(80):\n" +
		"        if os.path.exists(" + strconv.Quote(stopFile) + "):\n" +
		"            break\n" +
		"        time.sleep(0.05)\n" +
		"    sys.exit(0)\n" +
		"sys.stdout.write(json.dumps({'schema':'s','version':'1','engines':[],'models':[]}) + '\\n')\n" +
		"sys.stdout.flush()\n"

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

	const callers = 6
	errs := make([]error, callers)
	var wg sync.WaitGroup
	startGate := make(chan struct{})
	wg.Add(callers)
	for i := range callers {
		go func(idx int) {
			defer wg.Done()
			<-startGate
			_, errs[idx] = mgr.Act(context.Background(), ManagerActionRequest{
				TargetType: "model",
				TargetID:   "qwen3-embedding-0.6b",
				Action:     "download",
			})
		}(i)
	}
	close(startGate)
	wg.Wait()

	var okCount, jobRunningCount int
	for _, e := range errs {
		if e == nil {
			okCount++
			continue
		}
		var mmErr *ManagerActionError
		if errors.As(e, &mmErr) && mmErr.Code == "JOB_RUNNING" {
			jobRunningCount++
		} else {
			t.Fatalf("unexpected concurrent Act error: %v", e)
		}
	}
	if okCount != 1 || jobRunningCount != callers-1 {
		t.Fatalf("okCount=%d jobRunningCount=%d, want 1 and %d", okCount, jobRunningCount, callers-1)
	}
	spawnedEntries, err := os.ReadDir(spawnsDir)
	if err != nil {
		t.Fatalf("ReadDir(spawnsDir): %v", err)
	}
	if len(spawnedEntries) != 1 {
		t.Fatalf("spawned %d Python download workers for same target, want 1", len(spawnedEntries))
	}
}

func TestHardeningD4FailClosedJSONOversizedJSONLAndStructuredSettledError(t *testing.T) {
	t.Run("FailClosedOnNullEmptyTruncatedOrOkFalseSyncResponses", func(t *testing.T) {
		t.Parallel()
		modeFile := filepath.Join(t.TempDir(), "mode.txt")
		script := "import pathlib, sys\n" +
			"mode = pathlib.Path(" + strconv.Quote(modeFile) + ").read_text().strip()\n" +
			"if mode == 'null':\n" +
			"    sys.stdout.write('null\\n')\n" +
			"elif mode == 'empty':\n" +
			"    pass\n" +
			"elif mode == 'corrupt':\n" +
			"    sys.stdout.write('{corrupt\\n')\n" +
			"elif mode == 'ok_false_no_code':\n" +
			"    sys.stdout.write('{\"ok\":false,\"message\":\"silent failure\"}\\n')\n" +
			"elif mode == 'oversize':\n" +
			"    sys.stdout.write('{\"ok\":true,\"pad\":\"' + ('x' * 1100000) + '\"}')\n" +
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

		for _, mode := range []string{"null", "empty", "corrupt", "oversize"} {
			if err := os.WriteFile(modeFile, []byte(mode), 0o600); err != nil {
				t.Fatalf("write mode: %v", err)
			}
			if st, sErr := mgr.Status(context.Background()); sErr == nil {
				t.Fatalf("Status(mode=%s) unexpectedly succeeded with %+v", mode, st)
			}
		}

		for _, mode := range []string{"null", "empty", "corrupt", "ok_false_no_code", "oversize"} {
			if err := os.WriteFile(modeFile, []byte(mode), 0o600); err != nil {
				t.Fatalf("write mode: %v", err)
			}
			if _, aErr := mgr.Act(context.Background(), ManagerActionRequest{
				TargetType: "model",
				TargetID:   "qwen3-embedding-0.6b",
				Action:     "remove",
			}); aErr == nil {
				t.Fatalf("Act(remove, mode=%s) unexpectedly succeeded", mode)
			}
		}
	})

	t.Run("OversizedJSONLLinePreservesTerminalTransferAndStructuredSettledError", func(t *testing.T) {
		prevAirgap := airgap.Enabled()
		_, _ = airgap.SetEnabled(false, "d4b-init", false)
		t.Cleanup(func() { _, _ = airgap.SetEnabled(prevAirgap, "d4b-restore", false) })

		modeFile := filepath.Join(t.TempDir(), "jsonl_mode.txt")
		script := "import json, pathlib, sys\n" +
			"if 'status' in sys.argv:\n" +
			"    sys.stdout.write(json.dumps({'schema':'lingersimplex.localmodels.multimodal.status','version':'1','engines':[],'models':[]}) + '\\n')\n" +
			"    sys.exit(0)\n" +
			"mode = pathlib.Path(" + strconv.Quote(modeFile) + ").read_text().strip()\n" +
			"if mode == 'oversize_then_complete':\n" +
			"    sys.stdout.write(json.dumps({'event':'progress','done_bytes':1024}) + '\\n')\n" +
			"    sys.stdout.flush()\n" +
			"    sys.stdout.write(json.dumps({'event':'progress','done_bytes':2048,'pad':'p'*300000}) + '\\n')\n" +
			"    sys.stdout.write(json.dumps({'event':'result','transfers':[{'host':'huggingface.co','bytes_received':65536,'status':'complete','estimated':False}]}) + '\\n')\n" +
			"    sys.stdout.flush()\n" +
			"    sys.exit(0)\n" +
			"sys.stdout.write(json.dumps({'event':'progress','done_bytes':512}) + '\\n')\n" +
			"sys.stdout.flush()\n" +
			"sys.stdout.write(json.dumps({'event':'error','code':'CHECKSUM_MISMATCH','message':'bad sha256'}) + '\\n')\n" +
			"sys.stdout.flush()\n" +
			"sys.exit(1)\n"

		modDir := writeHardeningMultimodalModule(t, script)
		ledger := &networkactivity.Ledger{}
		settledCh := make(chan error, 2)
		mgr, err := NewManager(ManagerConfig{
			StateDirectory:           t.TempDir(),
			PythonPath:               resolveArbiterTestPython3(t),
			ModuleDirectory:          modDir,
			AllowUnsupportedPlatform: true,
			ActivityLedger:           ledger,
			OnAsyncActionSettled: func(_ ManagerActionRequest, err error) {
				settledCh <- err
			},
		})
		if err != nil {
			t.Fatalf("NewManager: %v", err)
		}
		t.Cleanup(func() { _ = mgr.Close(context.Background()) })

		if err := os.WriteFile(modeFile, []byte("oversize_then_complete"), 0o600); err != nil {
			t.Fatalf("write modeFile: %v", err)
		}
		if _, err := mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "download",
		}); err != nil {
			t.Fatalf("Act(download 1): %v", err)
		}
		select {
		case sErr := <-settledCh:
			if sErr != nil {
				t.Fatalf("expected nil settledErr on complete download, got %v", sErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for download 1 settlement")
		}
		events := ledger.Snapshot("")
		if len(events) != 1 || events[0].State != "complete" || events[0].Received != 65536 || events[0].Estimated {
			t.Fatalf("expected exact complete 65536B transfer after oversized intermediate line, got %+v", events)
		}

		if err := os.WriteFile(modeFile, []byte("structured_error"), 0o600); err != nil {
			t.Fatalf("write modeFile: %v", err)
		}
		if _, err := mgr.Act(context.Background(), ManagerActionRequest{
			TargetType: "model",
			TargetID:   "qwen3-embedding-0.6b",
			Action:     "download",
		}); err != nil {
			t.Fatalf("Act(download 2): %v", err)
		}
		select {
		case sErr := <-settledCh:
			var mmErr *ManagerActionError
			if !errors.As(sErr, &mmErr) || mmErr.Code != "CHECKSUM_MISMATCH" || mmErr.Message != "bad sha256" {
				t.Fatalf("expected structured ManagerActionError(CHECKSUM_MISMATCH), got %T (%v)", sErr, sErr)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for download 2 settlement")
		}
	})
}

func TestHardeningD5ConfigureCommandExplicitRegionOverridesHostEnv(t *testing.T) {
	t.Setenv("SIMPLEX_REGION", "cn")

	seenRegionFile := filepath.Join(t.TempDir(), "seen_region.txt")
	script := "import json, os, pathlib, sys\n" +
		"pathlib.Path(" + strconv.Quote(seenRegionFile) + ").write_text(os.environ.get('SIMPLEX_REGION', ''))\n" +
		"sys.stdout.write(json.dumps({'schema':'lingersimplex.localmodels.multimodal.status','version':'1','engines':[],'models':[]}) + '\\n')\n"
	modDir := writeHardeningMultimodalModule(t, script)
	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		ModuleDirectory:          modDir,
		Region:                   "global",
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	if _, err := mgr.Status(context.Background()); err != nil {
		t.Fatalf("Status: %v", err)
	}
	gotRegion, err := os.ReadFile(seenRegionFile)
	if err != nil {
		t.Fatalf("read seenRegionFile: %v", err)
	}
	if string(gotRegion) != "global" {
		t.Fatalf("child SIMPLEX_REGION = %q, want explicit ManagerConfig.Region %q", string(gotRegion), "global")
	}
}

func TestHardeningD7ResolveModuleDirRecoversFromTransientErrorAndDeletedExtraction(t *testing.T) {
	t.Parallel()
	parent := t.TempDir()
	blockerFile := filepath.Join(parent, "state-blocker")
	if err := os.WriteFile(blockerFile, []byte("not-a-dir"), 0o600); err != nil {
		t.Fatalf("write blockerFile: %v", err)
	}

	mgr, err := NewManager(ManagerConfig{
		StateDirectory:           blockerFile,
		HomeDirectory:            t.TempDir(),
		PythonPath:               resolveArbiterTestPython3(t),
		AllowUnsupportedPlatform: true,
	})
	if err != nil {
		t.Fatalf("NewManager: %v", err)
	}
	t.Cleanup(func() { _ = mgr.Close(context.Background()) })

	// 1. Transient failure when stateDir cannot be created must NOT permanently brick Manager.
	if err := mgr.PrewarmExtracted(); err == nil {
		t.Fatal("expected PrewarmExtracted to fail while stateDir path is a regular file")
	}
	if err := os.Remove(blockerFile); err != nil {
		t.Fatalf("remove blockerFile: %v", err)
	}
	if err := mgr.PrewarmExtracted(); err != nil {
		t.Fatalf("PrewarmExtracted did not recover after transient error cleared: %v", err)
	}

	// 2. Deleting extracted package dir mid-session must transparently re-extract on next Status.
	extractedDir := filepath.Join(blockerFile, "localmodels-multimodal-pkg")
	if err := os.RemoveAll(extractedDir); err != nil {
		t.Fatalf("RemoveAll(extractedDir): %v", err)
	}
	st, err := mgr.Status(context.Background())
	if err != nil || len(st.Engines) == 0 {
		t.Fatalf("Status after extracted package dir removal failed to self-heal: err=%v engines=%d", err, len(st.Engines))
	}
	var raw map[string]any
	if data, mErr := json.Marshal(st); mErr != nil || json.Unmarshal(data, &raw) != nil {
		t.Fatalf("marshal status: %v", mErr)
	}
}
