package localmodels

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/testgorace"
)

func withFakeGoRace(env map[string]string) map[string]string {
	return testgorace.WithMap(env)
}

func withFakeGoRaceSlice(env []string) []string {
	return testgorace.WithSlice(env)
}

func isFakeOMLXAddrInUseErr(err error) bool {
	if err == nil {
		return false
	}
	const wsaeAddrInUse = syscall.Errno(10048)
	return errors.Is(err, syscall.EADDRINUSE) || errors.Is(err, wsaeAddrInUse)
}

// runFakeOMLXServer is the test binary re-exec mode for a managed oMLX
// process (LINGER_FAKE_OMLX_SERVER=1): it serves just enough of the oMLX
// loopback API on --port for backend snapshot/load/unload/health flows.
func runFakeOMLXServer(args []string) int {
	if codeStr := strings.TrimSpace(os.Getenv("LINGER_FAKE_OMLX_PREBIND_EXIT_CODE")); codeStr != "" {
		if code, err := strconv.Atoi(codeStr); err == nil {
			return code
		}
	}
	port := 0
	argAPIKey := ""
	for i, arg := range args {
		if arg == "--port" && i+1 < len(args) {
			port, _ = strconv.Atoi(args[i+1])
		}
		if arg == "--api-key" && i+1 < len(args) {
			argAPIKey = strings.TrimSpace(args[i+1])
		}
	}
	if port <= 0 {
		return 2
	}
	expectedAPIKey := strings.TrimSpace(os.Getenv("LINGER_FAKE_OMLX_API_KEY"))
	if expectedAPIKey == "" {
		expectedAPIKey = argAPIKey
	}
	checkAuth := func(w http.ResponseWriter, r *http.Request, allowEmpty bool) bool {
		if expectedAPIKey == "" {
			return true
		}
		got := strings.TrimSpace(r.Header.Get("Authorization"))
		if got == "" && allowEmpty {
			return true
		}
		if got != "Bearer "+expectedAPIKey {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte(`{"detail":"unauthorized"}`))
			return false
		}
		return true
	}
	type fakeModel struct {
		loaded  bool
		loading bool
		hidden  bool
	}
	modelIDs := []string{"fake/Model-Q4"}
	if os.Getenv("LINGER_FAKE_OMLX_TWO_MODELS") == "1" {
		modelIDs = []string{"fake/Model-A", "fake/Model-B"}
	} else if customID := strings.TrimSpace(os.Getenv("LINGER_FAKE_OMLX_MODEL_ID")); customID != "" {
		modelIDs = []string{customID}
	}
	holdMode := os.Getenv("LINGER_FAKE_OMLX_HOLD_LOAD")
	healthDelay := time.Duration(0)
	if v := os.Getenv("LINGER_FAKE_OMLX_HEALTH_DELAY_MS"); v != "" {
		if ms, err := strconv.Atoi(v); err == nil {
			healthDelay = time.Duration(ms) * time.Millisecond
		}
	}
	startedAt := time.Now()
	var mu sync.Mutex
	models := make(map[string]*fakeModel, len(modelIDs))
	for _, id := range modelIDs {
		models[id] = &fakeModel{loaded: true}
	}
	health503 := false
	loadPosts := 0
	unloadPosts := 0
	settingsGets := 0
	var settingsPuts []map[string]any
	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r, true) {
			return
		}
		mu.Lock()
		unhealthy := health503 || time.Since(startedAt) < healthDelay
		mu.Unlock()
		if unhealthy {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	})
	mux.HandleFunc("/__control__/health", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		health503 = r.URL.Query().Get("state") == "503"
		mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/__control__/state", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		posts := loadPosts
		unloads := unloadPosts
		mu.Unlock()
		_, _ = fmt.Fprintf(w, `{"load_posts":%d,"unload_posts":%d}`, posts, unloads)
	})
	settingsMode := strings.TrimSpace(os.Getenv("LINGER_FAKE_OMLX_SETTINGS_MODE"))
	var settingsRequests atomic.Int32
	mux.HandleFunc("/__control__/settings", func(w http.ResponseWriter, r *http.Request) {
		reqNum := settingsRequests.Add(1)
		switch settingsMode {
		case "status_503":
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"detail":"settings unavailable"}`))
			return
		case "transient_503_once":
			if reqNum == 1 {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"detail":"transient settings unavailable"}`))
				return
			}
		case "malformed_json":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"pid":`))
			return
		case "delayed_body_200":
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusOK)
			if flusher, ok := w.(http.Flusher); ok {
				flusher.Flush()
			}
			select {
			case <-r.Context().Done():
			case <-time.After(5 * time.Second):
			}
			return
		case "wrong_key":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"pid":          os.Getpid(),
				"instance_key": "wrong-child-instance-key",
			})
			return
		case "bogus_pid_matching_key":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"pid":          2147483647,
				"instance_key": expectedAPIKey,
			})
			return
		}
		mu.Lock()
		gets := settingsGets
		putsCopy := make([]map[string]any, len(settingsPuts))
		copy(putsCopy, settingsPuts)
		mu.Unlock()
		_ = json.NewEncoder(w).Encode(map[string]any{
			"pid":           os.Getpid(),
			"instance_key":  expectedAPIKey,
			"settings_gets": gets,
			"settings_puts": putsCopy,
		})
	})
	mux.HandleFunc("/__control__/release-load", func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		for _, m := range models {
			m.loading = false
			m.loaded = true
			m.hidden = false
		}
		mu.Unlock()
		_, _ = w.Write([]byte(`{}`))
	})
	mux.HandleFunc("/admin/api/activity", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r, true) {
			return
		}
		_, _ = w.Write([]byte(`{"waiting":0,"prefilling":0,"generating":0,"active_requests":0,"completed_requests":0,"total_generated_tokens":0}`))
	})
	mux.HandleFunc("/v1/models/status", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r, true) {
			return
		}
		mu.Lock()
		var sb strings.Builder
		sb.WriteString(`{"models":[`)
		first := true
		for _, id := range modelIDs {
			m := models[id]
			if m.hidden {
				continue
			}
			if !first {
				sb.WriteString(",")
			}
			first = false
			_, _ = fmt.Fprintf(&sb, `{"id":%q,"loaded":%t,"is_loading":%t,"memory_bytes":1048576,"context_length":32768}`, id, m.loaded, m.loading)
		}
		sb.WriteString(`]}`)
		body := sb.String()
		mu.Unlock()
		_, _ = w.Write([]byte(body))
	})
	mux.HandleFunc("/v1/models", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r, false) {
			return
		}
		var sb strings.Builder
		sb.WriteString(`{"data":[`)
		for i, id := range modelIDs {
			if i > 0 {
				sb.WriteString(",")
			}
			_, _ = fmt.Fprintf(&sb, `{"id":%q}`, id)
		}
		sb.WriteString(`]}`)
		_, _ = w.Write([]byte(sb.String()))
	})
	mux.HandleFunc("/admin/api/models/", func(w http.ResponseWriter, r *http.Request) {
		if !checkAuth(w, r, false) {
			return
		}
		if strings.HasSuffix(r.URL.Path, "/settings") {
			w.Header().Set("Content-Type", "application/json")
			if r.Method == http.MethodGet {
				mu.Lock()
				settingsGets++
				mu.Unlock()
				_, _ = w.Write([]byte(`{"turboquant_kv_enabled":false}`))
				return
			}
			if r.Method == http.MethodPut {
				if os.Getenv("LINGER_FAKE_OMLX_SETTINGS_PUT_500") == "1" {
					w.WriteHeader(http.StatusInternalServerError)
					_, _ = w.Write([]byte(`{"detail":"settings put error"}`))
					return
				}
				var patch map[string]any
				_ = json.NewDecoder(r.Body).Decode(&patch)
				mu.Lock()
				settingsPuts = append(settingsPuts, patch)
				mu.Unlock()
				_, _ = w.Write([]byte(`{"ok":true}`))
				return
			}
		}
		served := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/admin/api/models/"), "/load")
		served = strings.TrimSuffix(served, "/unload")
		mu.Lock()
		m, ok := models[served]
		status := http.StatusOK
		if ok {
			if strings.HasSuffix(r.URL.Path, "/load") {
				loadPosts++
				if holdMode == "1" {
					m.loaded = false
					m.loading = true
					status = http.StatusAccepted
				} else if holdMode == "2" {
					// Queued: reports loaded:false and not loading, yet the
					// accepted operation still commits later on release.
					m.loaded = false
					m.loading = false
					status = http.StatusAccepted
				} else if holdMode == "3" {
					// Queued and omitted from status entirely until release.
					m.loaded = false
					m.loading = false
					m.hidden = true
					status = http.StatusAccepted
				} else {
					m.loaded = true
					m.loading = false
				}
			}
			if strings.HasSuffix(r.URL.Path, "/unload") {
				unloadPosts++
				m.loaded = false
				m.loading = false
				m.hidden = false
			}
		}
		mu.Unlock()
		if status != http.StatusOK {
			w.WriteHeader(status)
		}
		_, _ = w.Write([]byte(`{}`))
	})
	var sigDelay time.Duration
	if delayMS := os.Getenv("LINGER_FAKE_OMLX_SIGINT_DELAY_MS"); delayMS != "" {
		if ms, err := strconv.Atoi(delayMS); err == nil && ms > 0 {
			sigDelay = time.Duration(ms) * time.Millisecond
		}
	}
	// Explicitly trap SIGINT/SIGTERM so runners inheriting SIG_IGN for SIGINT
	// still exit promptly on graceful Stop/Close instead of waiting out the
	// 10s shutdown grace window.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)
	go func() {
		<-sigCh
		if sigDelay > 0 {
			time.Sleep(sigDelay)
		}
		os.Exit(0)
	}()
	bindStatusFile := strings.TrimSpace(os.Getenv("FAKE_OMLX_BIND_STATUS_FILE"))
	writeBindStatus := func(status string) {
		if bindStatusFile == "" {
			return
		}
		tmp := bindStatusFile + ".tmp"
		data := []byte(status + "\n")
		if err := os.WriteFile(tmp, data, 0o600); err == nil {
			if err := os.Rename(tmp, bindStatusFile); err == nil {
				return
			}
			_ = os.Remove(tmp)
		}
		_ = os.WriteFile(bindStatusFile, data, 0o600)
	}
	if preListenMS := strings.TrimSpace(os.Getenv("LINGER_FAKE_OMLX_PRELISTEN_DELAY_MS")); preListenMS != "" {
		if ms, err := strconv.Atoi(preListenMS); err == nil && ms > 0 {
			time.Sleep(time.Duration(ms) * time.Millisecond)
		}
	}
	addr := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		if isFakeOMLXAddrInUseErr(err) {
			writeBindStatus("addr_in_use:" + err.Error())
		} else {
			writeBindStatus("listen_err:" + err.Error())
		}
		return 1
	}
	writeBindStatus(fmt.Sprintf("listening:%d", os.Getpid()))
	server := &http.Server{Addr: addr, Handler: mux}
	if err := server.Serve(ln); err != nil {
		return 1
	}
	return 0
}

var (
	activeLoopbackPortsMu sync.Mutex
	activeLoopbackPorts   = make(map[int]struct{})
	fakeOMLXKeySeq        atomic.Uint64
)

func newFakeOMLXAPIKey() string {
	var buf [16]byte
	if _, err := rand.Read(buf[:]); err == nil {
		return "fake-omlx-" + hex.EncodeToString(buf[:])
	}
	return fmt.Sprintf("fake-omlx-%d-%d-%d", os.Getpid(), fakeOMLXKeySeq.Add(1), time.Now().UnixNano())
}

func reserveLoopbackPort(t *testing.T) (int, func()) {
	t.Helper()
	var rejected []net.Listener
	defer func() {
		for _, ln := range rejected {
			_ = ln.Close()
		}
	}()
	const maxAttempts = 64
	for range maxAttempts {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen free port: %v", err)
		}
		port := listener.Addr().(*net.TCPAddr).Port
		activeLoopbackPortsMu.Lock()
		_, inUse := activeLoopbackPorts[port]
		if !inUse {
			activeLoopbackPorts[port] = struct{}{}
			activeLoopbackPortsMu.Unlock()
			_ = listener.Close()
			var releaseOnce sync.Once
			release := func() {
				releaseOnce.Do(func() {
					activeLoopbackPortsMu.Lock()
					delete(activeLoopbackPorts, port)
					activeLoopbackPortsMu.Unlock()
				})
			}
			t.Cleanup(release)
			return port, release
		}
		activeLoopbackPortsMu.Unlock()
		// Keep duplicate listeners bound until retry finishes so the kernel
		// assigns a distinct ephemeral port on the next Listen call.
		rejected = append(rejected, listener)
	}
	t.Fatalf("allocate unique free loopback port after %d attempts", maxAttempts)
	return 0, func() {}
}

func freeLoopbackPort(t *testing.T) int {
	t.Helper()
	port, _ := reserveLoopbackPort(t)
	return port
}

func readFakeOMLXBindStatus(path string) string {
	if strings.TrimSpace(path) == "" {
		return ""
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(data))
}

func formatFakeOMLXProcessExit(cmd *exec.Cmd) string {
	if cmd == nil {
		return "exit_code=unknown(exited_before_pid_capture)"
	}
	if cmd.ProcessState == nil {
		return "exit_code=unknown"
	}
	return fmt.Sprintf("exit_code=%d(%s)", cmd.ProcessState.ExitCode(), cmd.ProcessState.String())
}

type fakeOMLXSettingsProbe struct {
	pid         int
	instanceKey string
	statusCode  int
	validJSON   bool
	probeErr    string
	err         error
}

func fakeOMLXSettingsIdentity(ctx context.Context, baseURL string) fakeOMLXSettingsProbe {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/__control__/settings", nil)
	if err != nil {
		return fakeOMLXSettingsProbe{probeErr: fmt.Sprintf("build_request: %v", err), err: err}
	}
	tr := &http.Transport{
		Proxy:             nil,
		DisableKeepAlives: true,
	}
	defer tr.CloseIdleConnections()
	client := &http.Client{
		Transport: tr,
	}
	resp, err := client.Do(req)
	if err != nil {
		return fakeOMLXSettingsProbe{probeErr: fmt.Sprintf("http_do: %v", err), err: err}
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fakeOMLXSettingsProbe{
			statusCode: resp.StatusCode,
			probeErr:   fmt.Sprintf("http_status=%d", resp.StatusCode),
		}
	}
	var payload struct {
		PID         int    `json:"pid"`
		InstanceKey string `json:"instance_key"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&payload); err != nil {
		return fakeOMLXSettingsProbe{
			statusCode: resp.StatusCode,
			probeErr:   fmt.Sprintf("decode_json status=%d: %v", resp.StatusCode, err),
			err:        err,
		}
	}
	return fakeOMLXSettingsProbe{
		pid:         payload.PID,
		instanceKey: payload.InstanceKey,
		statusCode:  resp.StatusCode,
		validJSON:   true,
	}
}

func waitFakeManagedOMLXReady(
	backend *OMLXBackend,
	cmd *exec.Cmd,
	expectedPID int,
	expectedKey string,
	bindStatusFile string,
	timeout time.Duration,
	probeTimeout time.Duration,
	postBindFaultWindow time.Duration,
) (ready bool, collision bool, running bool, cause string) {
	if probeTimeout <= 0 {
		probeTimeout = 500 * time.Millisecond
	}
	deadline := time.Now().Add(timeout)
	var faultDeadline time.Time
	activeDeadline := func() time.Time {
		if !faultDeadline.IsZero() && faultDeadline.Before(deadline) {
			return faultDeadline
		}
		return deadline
	}
	lastProbeCause := ""
	for {
		if !backend.Running() {
			// Read bindStatus strictly AFTER observing !backend.Running() so
			// child writeBindStatus -> exit -> Wait -> running=false happens-before.
			bindStatus := readFakeOMLXBindStatus(bindStatusFile)
			exitDiag := formatFakeOMLXProcessExit(cmd)
			if strings.HasPrefix(bindStatus, "addr_in_use:") {
				return false, true, false, fmt.Sprintf("child_exited %s bind_status=%q", exitDiag, bindStatus)
			}
			return false, false, false, fmt.Sprintf("child_exited %s bind_status=%q", exitDiag, bindStatus)
		}
		bindStatus := readFakeOMLXBindStatus(bindStatusFile)
		if expectedPID <= 0 {
			return false, false, true, fmt.Sprintf("missing_child_pid bind_status=%q", bindStatus)
		}
		if strings.HasPrefix(bindStatus, "addr_in_use:") {
			// Child positively recorded typed EADDRINUSE/WSAEADDRINUSE and is
			// exiting; avoid stalling on a non-HTTP listener while waiting for exit.
			if time.Now().After(deadline) {
				return false, false, backend.Running(), fmt.Sprintf("addr_in_use_exit_timeout bind_status=%q", bindStatus)
			}
			time.Sleep(10 * time.Millisecond)
			continue
		}
		if strings.HasPrefix(bindStatus, "listen_err:") {
			return false, false, backend.Running(), fmt.Sprintf("child_listen_error bind_status=%q", bindStatus)
		}

		ownListening := bindStatus == fmt.Sprintf("listening:%d", expectedPID)
		remaining := time.Until(activeDeadline())
		if remaining <= 0 {
			return false, false, backend.Running(), fmt.Sprintf(
				"readiness_timeout last_probe=%q bind_status=%q",
				lastProbeCause, readFakeOMLXBindStatus(bindStatusFile),
			)
		}
		reqTimeout := min(probeTimeout, remaining)
		probeCtx, cancel := context.WithTimeout(context.Background(), reqTimeout)
		probe := fakeOMLXSettingsIdentity(probeCtx, backend.BaseURL())
		cancel()
		currentBindStatus := readFakeOMLXBindStatus(bindStatusFile)
		if currentBindStatus == fmt.Sprintf("listening:%d", expectedPID) {
			ownListening = true
		}

		switch {
		case probe.validJSON && probe.pid > 0 && probe.pid != expectedPID:
			keyMatch := expectedKey != "" && probe.instanceKey == expectedKey
			if ownListening || keyMatch {
				// Either our child already bound port or the response carries our
				// per-instance key with a bogus PID: fail immediately, never retry.
				return false, false, backend.Running(), fmt.Sprintf(
					"identity_pid_mismatch status=%d got_pid=%d expected_pid=%d key_match=%t bind_status=%q",
					probe.statusCode, probe.pid, expectedPID, keyMatch, currentBindStatus,
				)
			}
			// Never guess collision from a probe PID alone: keep polling this
			// attempt so our child either exits with typed addr_in_use: or fails
			// cleanly on deadline with collision=false.
			lastProbeCause = fmt.Sprintf(
				"identity_pid_mismatch status=%d got_pid=%d expected_pid=%d key_match=false bind_status=%q",
				probe.statusCode, probe.pid, expectedPID, currentBindStatus,
			)
		case probe.validJSON && probe.pid == expectedPID:
			keyMatch := expectedKey == "" || probe.instanceKey == expectedKey
			if !keyMatch {
				// Our own child answered with a mismatched key; never retry.
				return false, false, backend.Running(), fmt.Sprintf(
					"identity_key_mismatch status=%d got_pid=%d expected_pid=%d key_match=false bind_status=%q",
					probe.statusCode, probe.pid, expectedPID, currentBindStatus,
				)
			}
			healthTimeout := min(time.Second, max(time.Until(activeDeadline()), 50*time.Millisecond))
			healthCtx, healthCancel := context.WithTimeout(context.Background(), healthTimeout)
			healthy := backend.Healthy(healthCtx)
			healthCancel()
			if healthy {
				if !backend.Running() {
					exitDiag := formatFakeOMLXProcessExit(cmd)
					return false, false, false, fmt.Sprintf("child_exited_after_healthy %s bind_status=%q", exitDiag, readFakeOMLXBindStatus(bindStatusFile))
				}
				return true, false, true, ""
			}
			lastProbeCause = "health_not_ready"
		case probe.validJSON:
			// Valid JSON without a positive distinct PID: do not declare collision.
			lastProbeCause = fmt.Sprintf("settings_invalid_pid status=%d got_pid=%d", probe.statusCode, probe.pid)
		default:
			// Non-200 HTTP, malformed JSON, incomplete/timed-out body, or dial
			// error while child is running: stay on this attempt without restarting.
			// Preserve an earlier meaningful HTTP/JSON probe cause if a
			// deadline-truncated final dial timed out before receiving headers.
			if probe.statusCode != 0 || lastProbeCause == "" || !errors.Is(probe.err, context.DeadlineExceeded) {
				lastProbeCause = probe.probeErr
			}
		}

		// When a short fault-observation window is configured, start it only
		// after our own bound child has served its first HTTP response so slow
		// process startup under load never times out with connection refused.
		if postBindFaultWindow > 0 && faultDeadline.IsZero() && ownListening && probe.statusCode != 0 {
			faultDeadline = time.Now().Add(postBindFaultWindow)
		}

		if time.Now().After(activeDeadline()) {
			return false, false, backend.Running(), fmt.Sprintf(
				"readiness_timeout last_probe=%q bind_status=%q",
				lastProbeCause, readFakeOMLXBindStatus(bindStatusFile),
			)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

type fakeManagedOMLXStartOptions struct {
	extraEnv            map[string]string
	nextPort            func() (int, func())
	readinessTimeout    time.Duration
	probeTimeout        time.Duration
	postBindFaultWindow time.Duration
	statusDir           string
	onRetry             func(attempt int, port int, cause string)
}

func startFakeManagedOMLXBackendEnv(t *testing.T, extraEnv map[string]string) *OMLXBackend {
	t.Helper()
	backend, err := tryStartFakeManagedOMLXBackendEnvWithOptions(t, fakeManagedOMLXStartOptions{
		extraEnv: extraEnv,
		nextPort: func() (int, func()) {
			return reserveLoopbackPort(t)
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	return backend
}

func tryStartFakeManagedOMLXBackendEnvWithOptions(t *testing.T, opts fakeManagedOMLXStartOptions) (*OMLXBackend, error) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		return nil, fmt.Errorf("os.Executable: %w", err)
	}
	nextPort := opts.nextPort
	if nextPort == nil {
		nextPort = func() (int, func()) {
			return reserveLoopbackPort(t)
		}
	}
	readinessTimeout := opts.readinessTimeout
	if readinessTimeout <= 0 {
		readinessTimeout = 20 * time.Second
	}
	probeTimeout := opts.probeTimeout
	if probeTimeout <= 0 {
		probeTimeout = 500 * time.Millisecond
	}
	statusDir := opts.statusDir
	if strings.TrimSpace(statusDir) == "" {
		statusDir = t.TempDir()
	}
	apiKey := newFakeOMLXAPIKey()
	if v, ok := opts.extraEnv["LINGER_FAKE_OMLX_API_KEY"]; ok {
		apiKey = strings.TrimSpace(v)
	}
	const maxStartAttempts = 3
	for attempt := 1; attempt <= maxStartAttempts; attempt++ {
		port, releasePort := nextPort()
		releaseAttemptPort := func() {
			if releasePort != nil {
				releasePort()
			}
		}
		backend, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       exe,
			BasePath:         t.TempDir(),
			ModelDir:         t.TempDir(),
			Host:             "127.0.0.1",
			Port:             port,
			APIKey:           apiKey,
			NoHFCache:        true,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			releaseAttemptPort()
			return nil, fmt.Errorf("NewOMLXBackend (attempt=%d port=%d): %w", attempt, port, err)
		}
		backend.readyPollInterval = 10 * time.Millisecond
		backend.loadPollInterval = 20 * time.Millisecond
		bindStatusFile := filepath.Join(statusDir, fmt.Sprintf("fake-omlx-bind-status-attempt-%d.txt", attempt))
		cleanupStatusFile := func() {
			_ = os.Remove(bindStatusFile)
			_ = os.Remove(bindStatusFile + ".tmp")
		}
		env := map[string]string{"LINGER_FAKE_OMLX_SERVER": "1", "PATH": os.Getenv("PATH")}
		if apiKey != "" {
			env["LINGER_FAKE_OMLX_API_KEY"] = apiKey
		}
		for k, v := range opts.extraEnv {
			env[k] = v
		}
		env["FAKE_OMLX_BIND_STATUS_FILE"] = bindStatusFile
		if err := backend.Start(context.Background(), withFakeGoRace(env)); err != nil {
			_ = backend.Close(context.Background())
			cleanupStatusFile()
			releaseAttemptPort()
			return nil, fmt.Errorf("backend.Start (attempt=%d port=%d): %w", attempt, port, err)
		}
		backend.mu.Lock()
		cmd := backend.cmd
		expectedPID := 0
		if cmd != nil && cmd.Process != nil {
			expectedPID = cmd.Process.Pid
		}
		backend.mu.Unlock()
		ready, collision, running, cause := waitFakeManagedOMLXReady(backend, cmd, expectedPID, apiKey, bindStatusFile, readinessTimeout, probeTimeout, opts.postBindFaultWindow)
		if ready {
			t.Cleanup(func() {
				_ = backend.Close(context.Background())
				cleanupStatusFile()
				releaseAttemptPort()
			})
			return backend, nil
		}
		_ = backend.Close(context.Background())
		cleanupStatusFile()
		releaseAttemptPort()
		if !collision || attempt == maxStartAttempts {
			return nil, fmt.Errorf(
				"fake managed omlx failed readiness (attempt=%d port=%d pid=%d running=%t collision=%t cause=%s)",
				attempt, port, expectedPID, running, collision, cause,
			)
		}
		if opts.onRetry != nil {
			opts.onRetry(attempt, port, cause)
		}
	}
	return nil, errors.New("unreachable fake managed omlx start loop")
}

func startFakeManagedOMLXBackend(t *testing.T) *OMLXBackend {
	t.Helper()
	return startFakeManagedOMLXBackendEnv(t, nil)
}

func TestFreeLoopbackPortAndFakeOMLXInstanceIsolation(t *testing.T) {
	t.Parallel()
	t.Run("freeLoopbackPort_reserves_unique_ports_until_cleanup", func(t *testing.T) {
		seen := make(map[int]struct{}, 32)
		for range 32 {
			p := freeLoopbackPort(t)
			if _, dup := seen[p]; dup {
				t.Fatalf("freeLoopbackPort returned duplicate active port %d", p)
			}
			seen[p] = struct{}{}
			activeLoopbackPortsMu.Lock()
			_, tracked := activeLoopbackPorts[p]
			activeLoopbackPortsMu.Unlock()
			if !tracked {
				t.Fatalf("port %d missing from activeLoopbackPorts", p)
			}
		}
	})

	t.Run("startFakeManagedOMLXBackendEnv_retries_past_foreign_listener_and_enforces_token", func(t *testing.T) {
		peer := startFakeManagedOMLXBackendEnv(t, map[string]string{"GORACE": "atexit_sleep_ms=0"})
		peerPort := peer.Config().Port

		var calls atomic.Int32
		var retryCauses []string
		b, err := tryStartFakeManagedOMLXBackendEnvWithOptions(t, fakeManagedOMLXStartOptions{
			extraEnv: map[string]string{"GORACE": "atexit_sleep_ms=0"},
			nextPort: func() (int, func()) {
				if calls.Add(1) == 1 {
					return peerPort, nil
				}
				return reserveLoopbackPort(t)
			},
			onRetry: func(attempt int, port int, cause string) {
				retryCauses = append(retryCauses, fmt.Sprintf("attempt=%d port=%d cause=%s", attempt, port, cause))
			},
		})
		if err != nil {
			t.Fatalf("expected retry past foreign HTTP listener via typed addr_in_use to succeed, got: %v", err)
		}
		if got := calls.Load(); got != 2 {
			t.Fatalf("startup port allocation attempts = %d, want 2 (retry past colliding peer)", got)
		}
		if len(retryCauses) != 1 || !strings.Contains(retryCauses[0], "addr_in_use:") {
			t.Fatalf("retry causes = %v, want single typed addr_in_use: retry", retryCauses)
		}
		if b.Config().Port == peerPort {
			t.Fatalf("backend kept colliding peer port %d", peerPort)
		}
		b.mu.Lock()
		ownPID := 0
		if b.cmd != nil && b.cmd.Process != nil {
			ownPID = b.cmd.Process.Pid
		}
		ownKey := b.apiKey
		b.mu.Unlock()
		if ownPID <= 0 || ownKey == "" {
			t.Fatalf("unexpected backend identity: pid=%d key=%q", ownPID, ownKey)
		}
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		probe := fakeOMLXSettingsIdentity(ctx, b.BaseURL())
		if !probe.validJSON || probe.pid != ownPID || probe.instanceKey != ownKey {
			t.Fatalf("settings identity = %+v, want (pid=%d key=%q validJSON=true)",
				probe, ownPID, ownKey)
		}

		// A mismatched bearer token must be rejected with HTTP 401 so a colliding
		// backend instance cannot mistake this server for its own.
		tr := &http.Transport{Proxy: nil, DisableKeepAlives: true}
		defer tr.CloseIdleConnections()
		client := &http.Client{Timeout: 2 * time.Second, Transport: tr}
		for _, path := range []string{"/health", "/admin/api/activity", "/v1/models/status", "/v1/models", "/admin/api/models/fake%2FModel-Q4/unload"} {
			method := http.MethodGet
			if strings.HasSuffix(path, "/unload") {
				method = http.MethodPost
			}
			req, err := http.NewRequestWithContext(ctx, method, b.BaseURL()+path, nil)
			if err != nil {
				t.Fatalf("build request %s: %v", path, err)
			}
			req.Header.Set("Authorization", "Bearer wrong-instance-key")
			resp, err := client.Do(req)
			if err != nil {
				t.Fatalf("request %s: %v", path, err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("%s %s with wrong bearer token status = %d, want 401", method, path, resp.StatusCode)
			}
		}
	})

	t.Run("unrelated_prebind_child_exit_fails_fast_without_retry_and_releases_port", func(t *testing.T) {
		statusDir := t.TempDir()
		var calls atomic.Int32
		var triedPort int
		b, err := tryStartFakeManagedOMLXBackendEnvWithOptions(t, fakeManagedOMLXStartOptions{
			extraEnv: map[string]string{
				"LINGER_FAKE_OMLX_PREBIND_EXIT_CODE": "42",
				"GORACE":                             "atexit_sleep_ms=0",
			},
			statusDir: statusDir,
			nextPort: func() (int, func()) {
				calls.Add(1)
				p, release := reserveLoopbackPort(t)
				triedPort = p
				return p, release
			},
		})
		if b != nil {
			_ = b.Close(context.Background())
			t.Fatal("expected nil backend on unrelated pre-bind child exit 42")
		}
		if err == nil {
			t.Fatal("expected error on unrelated pre-bind child exit 42")
		}
		if got := calls.Load(); got != 1 {
			t.Fatalf("startup attempts = %d, want 1 (must not retry unrelated pre-bind exit)", got)
		}
		msg := err.Error()
		for _, want := range []string{
			"attempt=1",
			fmt.Sprintf("port=%d", triedPort),
			"pid=",
			"running=false",
			"collision=false",
			"cause=child_exited",
		} {
			if !strings.Contains(msg, want) {
				t.Fatalf("failure diagnostic = %q, missing %q", msg, want)
			}
		}
		activeLoopbackPortsMu.Lock()
		_, stillReserved := activeLoopbackPorts[triedPort]
		activeLoopbackPortsMu.Unlock()
		if stillReserved {
			t.Fatalf("port %d remained reserved in activeLoopbackPorts after fatal attempt 1 failure", triedPort)
		}
		entries, readErr := os.ReadDir(statusDir)
		if readErr != nil {
			t.Fatalf("ReadDir(statusDir): %v", readErr)
		}
		if len(entries) != 0 {
			t.Fatalf("statusDir leaked %d file(s) after failure", len(entries))
		}
	})

	t.Run("confirmed_addr_in_use_raw_tcp_listener_retries_and_succeeds", func(t *testing.T) {
		rawLn, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("listen raw tcp blocker: %v", err)
		}
		defer func() { _ = rawLn.Close() }()
		blockedPort := rawLn.Addr().(*net.TCPAddr).Port

		var calls atomic.Int32
		var retryCauses []string
		b, err := tryStartFakeManagedOMLXBackendEnvWithOptions(t, fakeManagedOMLXStartOptions{
			extraEnv: map[string]string{"GORACE": "atexit_sleep_ms=0"},
			nextPort: func() (int, func()) {
				if calls.Add(1) == 1 {
					return blockedPort, nil
				}
				return reserveLoopbackPort(t)
			},
			onRetry: func(attempt int, port int, cause string) {
				retryCauses = append(retryCauses, fmt.Sprintf("attempt=%d port=%d cause=%s", attempt, port, cause))
			},
		})
		if err != nil {
			t.Fatalf("expected retry past raw TCP EADDRINUSE blocker to succeed, got: %v", err)
		}
		if got := calls.Load(); got != 2 {
			t.Fatalf("startup attempts = %d, want 2 (retry past confirmed addr_in_use)", got)
		}
		if len(retryCauses) != 1 || !strings.Contains(retryCauses[0], "addr_in_use:") {
			t.Fatalf("retry causes = %v, want single typed addr_in_use: retry", retryCauses)
		}
		if b.Config().Port == blockedPort {
			t.Fatalf("backend kept raw-TCP-occupied port %d", blockedPort)
		}
		b.mu.Lock()
		ownPID := 0
		if b.cmd != nil && b.cmd.Process != nil {
			ownPID = b.cmd.Process.Pid
		}
		ownKey := b.apiKey
		b.mu.Unlock()
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		probe := fakeOMLXSettingsIdentity(ctx, b.BaseURL())
		if !probe.validJSON || probe.pid != ownPID || probe.instanceKey != ownKey {
			t.Fatalf("settings identity = %+v, want (pid=%d key=%q validJSON=true)",
				probe, ownPID, ownKey)
		}
	})

	t.Run("own_listening_child_failures_never_retry_and_cleanup_cleanly", func(t *testing.T) {
		t.Run("transient_503_recovers_on_same_child_attempt_1", func(t *testing.T) {
			t.Parallel()
			var calls atomic.Int32
			b, err := tryStartFakeManagedOMLXBackendEnvWithOptions(t, fakeManagedOMLXStartOptions{
				extraEnv: map[string]string{
					"LINGER_FAKE_OMLX_SETTINGS_MODE": "transient_503_once",
					"GORACE":                         "atexit_sleep_ms=0",
				},
				readinessTimeout: 20 * time.Second,
				probeTimeout:     300 * time.Millisecond,
				nextPort: func() (int, func()) {
					calls.Add(1)
					return reserveLoopbackPort(t)
				},
			})
			if err != nil {
				t.Fatalf("expected transient 503 on own bound child to recover without retry, got: %v", err)
			}
			if b == nil {
				t.Fatal("expected non-nil backend")
			}
			if got := calls.Load(); got != 1 {
				t.Fatalf("startup attempts = %d, want 1 (must recover on same child)", got)
			}
		})

		for _, tc := range []struct {
			name                string
			mode                string
			preListenDelayMS    string
			missingStatusDir    bool
			postBindFaultWindow time.Duration
			wantSubstrs         []string
		}{
			{
				name:                "http_503",
				mode:                "status_503",
				postBindFaultWindow: 400 * time.Millisecond,
				wantSubstrs: []string{
					"attempt=1",
					"running=true",
					"collision=false",
					"cause=readiness_timeout",
					`last_probe="http_status=503"`,
					`bind_status="listening:`,
				},
			},
			{
				name:                "delayed_startup_http_503",
				mode:                "status_503",
				preListenDelayMS:    "1600",
				postBindFaultWindow: 400 * time.Millisecond,
				wantSubstrs: []string{
					"attempt=1",
					"running=true",
					"collision=false",
					"cause=readiness_timeout",
					`last_probe="http_status=503"`,
					`bind_status="listening:`,
				},
			},
			{
				name:                "malformed_json",
				mode:                "malformed_json",
				postBindFaultWindow: 400 * time.Millisecond,
				wantSubstrs: []string{
					"attempt=1",
					"running=true",
					"collision=false",
					"cause=readiness_timeout",
					"decode_json status=200:",
					`bind_status="listening:`,
				},
			},
			{
				name:                "flushed_200_delayed_body",
				mode:                "delayed_body_200",
				postBindFaultWindow: 400 * time.Millisecond,
				wantSubstrs: []string{
					"attempt=1",
					"running=true",
					"collision=false",
					"cause=readiness_timeout",
					"decode_json status=200:",
					"context deadline exceeded",
					`bind_status="listening:`,
				},
			},
			{
				name: "same_pid_wrong_key",
				mode: "wrong_key",
				wantSubstrs: []string{
					"attempt=1",
					"running=true",
					"collision=false",
					"cause=identity_key_mismatch",
					"got_pid=",
					"expected_pid=",
					"key_match=false",
					`bind_status="listening:`,
				},
			},
			{
				name:             "missing_status_dir_matching_key_bogus_pid",
				mode:             "bogus_pid_matching_key",
				missingStatusDir: true,
				wantSubstrs: []string{
					"attempt=1",
					"running=true",
					"collision=false",
					"cause=identity_pid_mismatch",
					"got_pid=2147483647",
					"expected_pid=",
					"key_match=true",
					`bind_status=""`,
				},
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				statusDir := t.TempDir()
				if tc.missingStatusDir {
					statusDir = filepath.Join(statusDir, "missing-parent", "unwritable-child")
				}
				extraEnv := map[string]string{
					"LINGER_FAKE_OMLX_SETTINGS_MODE": tc.mode,
					"GORACE":                         "atexit_sleep_ms=0",
				}
				if tc.preListenDelayMS != "" {
					extraEnv["LINGER_FAKE_OMLX_PRELISTEN_DELAY_MS"] = tc.preListenDelayMS
				}
				var calls atomic.Int32
				var triedPort int
				b, err := tryStartFakeManagedOMLXBackendEnvWithOptions(t, fakeManagedOMLXStartOptions{
					extraEnv:            extraEnv,
					readinessTimeout:    20 * time.Second,
					probeTimeout:        300 * time.Millisecond,
					postBindFaultWindow: tc.postBindFaultWindow,
					statusDir:           statusDir,
					nextPort: func() (int, func()) {
						calls.Add(1)
						p, release := reserveLoopbackPort(t)
						triedPort = p
						return p, release
					},
				})
				if b != nil {
					_ = b.Close(context.Background())
					t.Fatalf("%s unexpectedly returned live backend", tc.name)
				}
				if err == nil {
					t.Fatalf("%s unexpectedly succeeded", tc.name)
				}
				if got := calls.Load(); got != 1 {
					t.Fatalf("%s startup attempts = %d, want 1 (must never restart own bound child)", tc.name, got)
				}
				msg := err.Error()
				if !strings.Contains(msg, fmt.Sprintf("port=%d", triedPort)) || !strings.Contains(msg, "pid=") {
					t.Fatalf("%s error = %q, missing port=%d or pid=", tc.name, msg, triedPort)
				}
				for _, want := range tc.wantSubstrs {
					if !strings.Contains(msg, want) {
						t.Fatalf("%s error = %q, missing %q", tc.name, msg, want)
					}
				}
				// Verify port reservation, status file, and bound socket were all cleaned up.
				activeLoopbackPortsMu.Lock()
				_, stillReserved := activeLoopbackPorts[triedPort]
				activeLoopbackPortsMu.Unlock()
				if stillReserved {
					t.Fatalf("%s leaked port %d in activeLoopbackPorts", tc.name, triedPort)
				}
				if tc.missingStatusDir {
					if _, statErr := os.Stat(statusDir); !errors.Is(statErr, os.ErrNotExist) {
						t.Fatalf("%s unexpected statusDir stat err = %v, want os.ErrNotExist", tc.name, statErr)
					}
				} else {
					entries, readErr := os.ReadDir(statusDir)
					if readErr != nil {
						t.Fatalf("%s ReadDir(statusDir): %v", tc.name, readErr)
					}
					if len(entries) != 0 {
						t.Fatalf("%s leaked %d status file(s)", tc.name, len(entries))
					}
				}
				if conn, dialErr := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", triedPort), 200*time.Millisecond); dialErr == nil {
					_ = conn.Close()
					t.Fatalf("%s leaked listening socket on port %d after failure", tc.name, triedPort)
				}
			})
		}
	})

	t.Run("missing_pid_and_addr_in_use_classifier_controls", func(t *testing.T) {
		b, err := NewOMLXBackend(OMLXConfig{
			BinaryPath:       "/nonexistent/omlx",
			BasePath:         t.TempDir(),
			ModelDir:         t.TempDir(),
			Host:             "127.0.0.1",
			Port:             freeLoopbackPort(t),
			NoHFCache:        true,
			TotalMemoryBytes: 24 << 30,
		})
		if err != nil {
			t.Fatalf("NewOMLXBackend: %v", err)
		}
		// Simulate running backend with missing PID (expectedPID == 0): must never report collision=true.
		b.mu.Lock()
		b.running = true
		b.mu.Unlock()
		ready, collision, running, cause := waitFakeManagedOMLXReady(b, nil, 0, "k", filepath.Join(t.TempDir(), "missing.txt"), time.Second, 200*time.Millisecond, 0)
		if ready || collision || !running || !strings.Contains(cause, "missing_child_pid") {
			t.Fatalf("missing PID result = (ready=%t collision=%t running=%t cause=%q), want (false, false, true, missing_child_pid)",
				ready, collision, running, cause)
		}
		// Simulate exited backend without addr_in_use status: must never report collision=true.
		b.mu.Lock()
		b.running = false
		b.mu.Unlock()
		ready, collision, running, cause = waitFakeManagedOMLXReady(b, nil, 12345, "k", filepath.Join(t.TempDir(), "empty.txt"), time.Second, 200*time.Millisecond, 0)
		if ready || collision || running || !strings.Contains(cause, "child_exited") {
			t.Fatalf("exited without addr_in_use result = (ready=%t collision=%t running=%t cause=%q), want (false, false, false, child_exited)",
				ready, collision, running, cause)
		}

		for _, tc := range []struct {
			name string
			err  error
			want bool
		}{
			{name: "nil_err", err: nil, want: false},
			{name: "posix_eaddrinuse", err: syscall.EADDRINUSE, want: true},
			{name: "wrapped_posix_eaddrinuse", err: fmt.Errorf("listen tcp: %w", syscall.EADDRINUSE), want: true},
			{name: "windows_wsaeaddrinuse", err: syscall.Errno(10048), want: true},
			{name: "wrapped_windows_wsaeaddrinuse", err: fmt.Errorf("listen tcp: %w", syscall.Errno(10048)), want: true},
			{name: "prose_wrapped_eacces_rejected", err: fmt.Errorf("address already in use ruled out: %w", syscall.EACCES), want: false},
			{name: "untyped_text_address_already_in_use_rejected", err: errors.New("listen tcp 127.0.0.1:9999: bind: address already in use"), want: false},
			{name: "untyped_text_windows_socket_usage_rejected", err: errors.New("listen tcp 127.0.0.1:9999: bind: Only one usage of each socket address (protocol/network address/port) is normally permitted."), want: false},
			{name: "permission_denied", err: syscall.EACCES, want: false},
			{name: "unrelated_error", err: errors.New("listen tcp: permission denied"), want: false},
		} {
			if got := isFakeOMLXAddrInUseErr(tc.err); got != tc.want {
				t.Fatalf("isFakeOMLXAddrInUseErr(%s) = %t, want %t", tc.name, got, tc.want)
			}
		}
	})
}

// P2-2: duration + jitter saturates instead of wrapping negative.
func TestCrashAutoRestartBackoffSaturatesAtMaxInt64(t *testing.T) {
	t.Parallel()
	mgr := newCrashAutoRestartManager()
	mgr.policy.BaseBackoff = time.Duration(math.MaxInt64)
	mgr.policy.MaxBackoff = time.Duration(math.MaxInt64)
	mgr.policy.MaxJitter = time.Second
	mgr.policy.JitterFunc = func(time.Duration) time.Duration { return time.Second }
	got := mgr.computeBackoff(1)
	if got != time.Duration(math.MaxInt64) {
		t.Fatalf("saturated backoff = %v, want MaxInt64", got)
	}
	if got < 0 {
		t.Fatalf("backoff wrapped negative: %v", got)
	}
}

// P1-3: fatal/ambiguous triggers never schedule; a positively transient
// crash still does.
func TestCrashAutoRestartFatalAndAmbiguousTriggersNeverSchedule(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name   string
		detail string
	}{
		{name: "oom_killer", detail: "killed by OOM killer"},
		{name: "insufficient_vram", detail: "insufficient VRAM"},
		{name: "model_file_missing", detail: "model file missing"},
		{name: "invalid_startup_config", detail: "invalid startup config"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)
			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", tc.detail))
			lib.Refresh(context.Background())
			if timers.count() != 0 {
				t.Fatalf("trigger %q scheduled %d restarts, want 0 (fail-closed)", tc.detail, timers.count())
			}
			if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
				t.Fatalf("fatal/ambiguous trigger %q left model armed: %+v", tc.detail, st)
			}
		})
	}
	t.Run("positive_transient_still_schedules", func(t *testing.T) {
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine process exited unexpectedly"))
		lib.Refresh(context.Background())
		tm := timers.waitNext(t)
		if tm.duration != 2*time.Second {
			t.Fatalf("backoff = %v, want 2s", tm.duration)
		}
	})
}

// P1-3 through the legacy status parser boundary.
func TestCrashAutoRestartFatalDetailViaLegacyStatusNeverSchedules(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)
	lib.Refresh(context.Background())
	fake.write("status.json", status(failedRow(testModel, "HEALTH_CHECK_FAILED", "killed by OOM killer")))
	lib.Refresh(context.Background())
	if timers.count() != 0 {
		t.Fatalf("legacy OOM-killer trigger scheduled %d restarts, want 0", timers.count())
	}
}

// P1-2: UnloadAllLoaded and UnloadIdleModels disarm a crashed model's
// pending restart before loaded-only filtering.
func TestCrashAutoRestartBulkAndIdleUnloadDisarmCrashedPending(t *testing.T) {
	t.Parallel()
	setup := func(t *testing.T) (*Library, *fakeCrashBackend, *fakeCrashTimerFactory) {
		t.Helper()
		clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
		timers := newFakeCrashTimerFactory()
		backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
		lib := newBackendCrashLibrary(t, backend, clock, timers)
		lib.Refresh(context.Background())
		backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
		lib.Refresh(context.Background())
		if !lib.CrashAutoRestartStatus(testModel).PendingRestart {
			t.Fatal("precondition: crash restart not pending")
		}
		return lib, backend, timers
	}
	assertDisarmed := func(t *testing.T, lib *Library, backend *fakeCrashBackend, timers *fakeCrashTimerFactory) {
		t.Helper()
		st := lib.CrashAutoRestartStatus(testModel)
		if st.PendingRestart || st.DesiredLoaded {
			t.Fatalf("model still armed after bulk/idle unload: %+v", st)
		}
		// Fire every created timer; nothing may load afterwards.
		for _, tm := range timers.timers {
			tm.Fire(time.Now())
		}
		time.Sleep(50 * time.Millisecond)
		if got := backend.LoadCallCount(); got != 0 {
			t.Fatalf("ghost load after bulk/idle unload: loads=%d", got)
		}
	}

	t.Run("UnloadAllLoaded", func(t *testing.T) {
		lib, backend, timers := setup(t)
		lib.UnloadAllLoaded(context.Background())
		assertDisarmed(t, lib, backend, timers)
	})
	t.Run("UnloadIdleModels_target", func(t *testing.T) {
		lib, backend, timers := setup(t)
		lib.UnloadIdleModels(context.Background(), testModel)
		assertDisarmed(t, lib, backend, timers)
	})
	t.Run("UnloadIdleModels_bulk", func(t *testing.T) {
		lib, backend, timers := setup(t)
		lib.UnloadIdleModels(context.Background(), "")
		assertDisarmed(t, lib, backend, timers)
	})
}

// P1-2: backend-only Cancel/Remove disarm even with no legacy tool.
func TestCrashAutoRestartBackendOnlyCancelRemoveDisarm(t *testing.T) {
	t.Parallel()
	for _, actionName := range []string{ActionCancel, ActionRemove} {
		t.Run(actionName, func(t *testing.T) {
			clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
			timers := newFakeCrashTimerFactory()
			backend := newFakeCrashBackend(backendModelRow(testModel, "loaded", "", ""))
			lib := newBackendCrashLibrary(t, backend, clock, timers)
			lib.Refresh(context.Background())
			backend.SetModel(backendModelRow(testModel, "failed", "HEALTH_CHECK_FAILED", "engine crashed"))
			lib.Refresh(context.Background())
			tm := timers.waitNext(t)

			refusal, answered := lib.Act(context.Background(), Action{Name: actionName, Model: testModel}, soon())
			if !answered {
				t.Fatalf("%s unanswered", actionName)
			}
			if actionName == ActionCancel && refusal != nil {
				t.Fatalf("backend-only cancel refusal = %+v, want nil (accepted)", refusal)
			}
			if st := lib.CrashAutoRestartStatus(testModel); st.PendingRestart || st.DesiredLoaded {
				t.Fatalf("backend-only %s left model armed: %+v", actionName, st)
			}
			if !tm.Stopped() {
				t.Fatalf("backend-only %s did not stop pending timer", actionName)
			}
			clock.Advance(10 * time.Second)
			tm.Fire(clock.Now())
			time.Sleep(30 * time.Millisecond)
			if got := backend.LoadCallCount(); got != 0 {
				t.Fatalf("ghost load after backend-only %s: loads=%d", actionName, got)
			}
		})
	}
}

// P1-2 read epoch: a Refresh paused mid-read across a suppression cannot
// rearm recovery from its stale loaded snapshot.
func TestCrashAutoRestartStaleLoadedRefreshCannotRearmAfterSuppress(t *testing.T) {
	t.Parallel()
	fake := newFakeTool(t)
	fake.write("status.json", status(model(testModel, "loaded")))
	gate := filepath.Join(fake.state, "status-wait")
	if err := os.WriteFile(gate, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.Remove(gate) })
	clock := newTestClock(time.Date(2026, 12, 22, 12, 0, 0, 0, time.UTC))
	timers := newFakeCrashTimerFactory()
	lib, _ := newCrashTestLibrary(t, fake, clock, timers)

	done := make(chan struct{})
	go func() {
		defer close(done)
		lib.Refresh(context.Background())
	}()
	entered := filepath.Join(fake.state, "status-entered")
	waitFor(t, "status read entered gate", func() bool {
		_, err := os.Stat(entered)
		return err == nil
	})
	lib.SuppressCrashAutoRestart(testModel, "explicit_unload")
	if err := os.Remove(gate); err != nil {
		t.Fatal(err)
	}
	<-done

	st := lib.CrashAutoRestartStatus(testModel)
	if st.DesiredLoaded {
		t.Fatalf("stale pre-suppression loaded observation rearmed recovery: %+v", st)
	}
	if timers.count() != 0 {
		t.Fatalf("stale observation scheduled %d restarts", timers.count())
	}
}
