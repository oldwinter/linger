//go:build unix

package plugins

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

// spawnSeparateSessionSleepSnippet returns POSIX shell code that launches
// /bin/sleep 30 in a brand-new session/PGID (detached from the parent PGID)
// and writes the spawned sleep PID to "$1". Works on both Linux (setsid) and
// macOS/Darwin (perl POSIX::setsid or python3 os.setsid).
const spawnSeparateSessionSleepSnippet = `
spawn_detached_sleep() {
  pid_file="$1"
  if command -v setsid >/dev/null 2>&1; then
    setsid /bin/sleep 30 >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  elif command -v perl >/dev/null 2>&1; then
    perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' /bin/sleep 30 >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  else
    python3 -c 'import os; os.setsid(); os.execv("/bin/sleep", ["/bin/sleep", "30"])' >/dev/null 2>&1 </dev/null &
    echo $! > "$pid_file"
  fi
}
`

type unixTrackedHelper struct {
	pid        int
	birthStamp string
	exited     atomic.Bool
}

func readUnixProcessIdentity(pid int) (stamp string, comm string, alive bool) {
	if pid <= 1 {
		return "", "", false
	}
	out, err := exec.Command("ps", "-o", "lstart=,comm=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return "", "", false
	}
	line := strings.TrimSpace(string(out))
	if line == "" {
		return "", "", false
	}
	fields := strings.Fields(line)
	if len(fields) < 2 {
		return line, line, true
	}
	// lstart is 5 whitespace-separated fields (e.g. "Mon Dec 28 17:00:00 2026"); comm follows.
	if len(fields) >= 6 {
		return strings.Join(fields[:5], " "), strings.Join(fields[5:], " "), true
	}
	return line, fields[len(fields)-1], true
}

func trackDetachedHelperForCleanup(t *testing.T, pid int) *unixTrackedHelper {
	t.Helper()
	stamp, _, _ := readUnixProcessIdentity(pid)
	h := &unixTrackedHelper{pid: pid, birthStamp: stamp}
	t.Cleanup(func() {
		if h.exited.Load() {
			return
		}
		curStamp, curComm, alive := readUnixProcessIdentity(h.pid)
		if !alive {
			return
		}
		if h.birthStamp != "" && curStamp != h.birthStamp {
			return
		}
		if h.birthStamp == "" {
			base := filepath.Base(curComm)
			if base != "sleep" && !strings.HasPrefix(base, "perl") && !strings.HasPrefix(base, "python") {
				return
			}
		}
		_ = syscall.Kill(h.pid, syscall.SIGKILL)
	})
	return h
}

func (h *unixTrackedHelper) isAlive() bool {
	if h.pid <= 1 {
		return false
	}
	if err := syscall.Kill(h.pid, 0); err != nil {
		return false
	}
	if h.birthStamp != "" {
		curStamp, _, alive := readUnixProcessIdentity(h.pid)
		if !alive || curStamp != h.birthStamp {
			return false
		}
	}
	return true
}

func (h *unixTrackedHelper) assertExited(t *testing.T, label string) {
	t.Helper()
	for deadline := time.Now().Add(2 * time.Second); h.isAlive(); {
		if time.Now().After(deadline) {
			t.Fatalf("separate-session sleep (pid=%d) survived %s", h.pid, label)
		}
		time.Sleep(10 * time.Millisecond)
	}
	h.exited.Store(true)
}

func TestStdioSeparateSessionDescendantReapedOnDisableCloseAndInitFailure(t *testing.T) {
	for _, mode := range []string{"disable", "close", "init_failure"} {
		t.Run(mode, func(t *testing.T) {
			root := t.TempDir()
			put := func(name, content string) {
				t.Helper()
				if err := os.WriteFile(filepath.Join(root, name), []byte(content), 0o700); err != nil {
					t.Fatal(err)
				}
			}
			put("sample.json", `{"id":"sample","name":"Sample","connectors":[{"id":"chat","name":"Chat","transport":"stdio","command":"demo"}]}`)
			put("demo", `#!/bin/sh
`+spawnSeparateSessionSleepSnippet+`
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   if test -f "$HOME/fail-init"; then
     spawn_detached_sleep "$HOME/detached_pid"
     /bin/sleep 0.5
     echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"init failed"}}'
     exit 1
   fi
   echo '{"jsonrpc":"2.0","id":1,"result":{"capabilities":{"experimental":{"io.linger/authorization":{"state":"required"}},"tools":{}}}}' ;;
  *'"tools/list"'*)
   echo '{"jsonrpc":"2.0","id":2,"error":{"code":-32000,"message":"locked","data":{"code":"authentication_required"}}}' ;;
  *'"io.linger/authorize"'*)
   spawn_detached_sleep "$HOME/detached_pid"
   while true; do /bin/sleep 1; done ;;
 esac
done
`)
			m := NewManager(Options{
				ComputerID:       "test-computer",
				StateDirectory:   filepath.Join(root, "state"),
				PluginsDirectory: root,
				Environment: func() map[string]string {
					return map[string]string{"HOME": root, "PATH": root + ":" + os.Getenv("PATH")}
				},
			})
			defer m.Close()
			ctx := t.Context()
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: LocalPolicyPluginID, AllowUnverified: boolPtrForTest(true)}); err != nil {
				t.Fatal(err)
			}
			fp := consent(t, m, "sample")
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(true), Fingerprint: fp}); err != nil {
				t.Fatal(err)
			}
			if mode == "init_failure" {
				put("fail-init", "")
			}
			if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", AuthorizeConnector: "chat", Fingerprint: fp}); err != nil {
				t.Fatal(err)
			}
			var detached *unixTrackedHelper
			for deadline := time.Now().Add(3 * time.Second); ; {
				data, _ := os.ReadFile(filepath.Join(root, "detached_pid"))
				if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil && pid > 0 {
					detached = trackDetachedHelperForCleanup(t, pid)
					break
				}
				if time.Now().After(deadline) {
					t.Fatal("separate-session sleep helper never started")
				}
				time.Sleep(10 * time.Millisecond)
			}

			switch mode {
			case "disable":
				time.Sleep(500 * time.Millisecond)
				if _, err := m.Configure(ctx, ConfigureInput{PluginID: "sample", Enabled: boolPtrForTest(false), Fingerprint: fp}); err != nil {
					t.Fatalf("disable failed: %v", err)
				}
			case "close":
				time.Sleep(500 * time.Millisecond)
				m.Close()
			case "init_failure":
				for deadline := time.Now().Add(5 * time.Second); ; {
					m.writeMu.Lock()
					job := m.authorizations[connectorKey{"sample", "chat"}]
					failed := job != nil && job.failed
					draining := len(m.drainingAuths)
					m.writeMu.Unlock()
					if failed && draining == 0 {
						break
					}
					if time.Now().After(deadline) {
						t.Fatalf("failed-init authorization did not settle (failed=%v draining=%d)", failed, draining)
					}
					time.Sleep(20 * time.Millisecond)
				}
			}

			detached.assertExited(t, mode)
			m.writeMu.Lock()
			draining := len(m.drainingAuths)
			m.writeMu.Unlock()
			if draining != 0 {
				t.Fatalf("expected drainingAuths=0 after %s, got %d", mode, draining)
			}
		})
	}
}

func TestStartStdioMCPSessionInitFailureReapsSeparateSessionDescendant(t *testing.T) {
	for _, tc := range []struct {
		name      string
		preSleep  string
		postSleep string
	}{
		{name: "standard_500ms", preSleep: "", postSleep: "/bin/sleep 0.5\n"},
		{name: "post_idle_415ms_then_170ms_exit", preSleep: "/bin/sleep 0.415\n", postSleep: "/bin/sleep 0.170\n"},
		{name: "fast_4ms_wrapper", preSleep: "", postSleep: "/bin/sleep 0.004\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			scriptPath := filepath.Join(root, "fail-server")
			script := "#!/bin/sh\n" + spawnSeparateSessionSleepSnippet + `
while IFS= read -r line; do
 case "$line" in
  *'"initialize"'*)
   ` + tc.preSleep + `spawn_detached_sleep "$HOME/detached_pid"
   ` + tc.postSleep + `echo '{"jsonrpc":"2.0","id":1,"error":{"code":-32000,"message":"boom"}}'
   exit 1 ;;
 esac
done
`
			if err := os.WriteFile(scriptPath, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			env := map[string]string{"HOME": root, "PATH": os.Getenv("PATH")}
			if session, err := startStdioMCPSession(t.Context(), scriptPath, nil, env); err == nil || session != nil {
				t.Fatalf("expected init failure, got session=%v err=%v", session, err)
			}
			data, err := os.ReadFile(filepath.Join(root, "detached_pid"))
			if err != nil {
				t.Fatalf("detached sleep pid file missing: %v", err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil || pid <= 1 {
				t.Fatalf("invalid pid %q: %v", string(data), err)
			}
			helper := trackDetachedHelperForCleanup(t, pid)
			helper.assertExited(t, "failed stdio initialize ("+tc.name+")")
			time.Sleep(300 * time.Millisecond)
			if helper.isAlive() {
				t.Fatalf("separate-session sleep (pid=%d) still alive at +300ms after %s", pid, tc.name)
			}
		})
	}
}

func TestVersionProbeReapsSeparateGroupHelper(t *testing.T) {
	for _, tc := range []struct {
		name      string
		preSleep  string
		postSleep string
	}{
		{name: "standard_150ms", preSleep: "", postSleep: "/bin/sleep 0.15\n"},
		{name: "post_idle_415ms_then_170ms_exit", preSleep: "/bin/sleep 0.415\n", postSleep: "/bin/sleep 0.170\n"},
		{name: "fast_4ms_wrapper", preSleep: "", postSleep: "/bin/sleep 0.004\n"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			launcher := filepath.Join(dir, "launcher")
			ready := filepath.Join(dir, "detached_pid")
			script := "#!/bin/sh\n[ \"$1\" = --version ] || exit 2\n" +
				spawnSeparateSessionSleepSnippet +
				tc.preSleep +
				"spawn_detached_sleep \"$READY\"\n" +
				tc.postSleep +
				"echo version\n"
			if err := os.WriteFile(launcher, []byte(script), 0o700); err != nil {
				t.Fatal(err)
			}
			start := time.Now()
			got := probeExecutableVersion(t.Context(), launcher, map[string]string{
				"READY": ready,
				"PATH":  os.Getenv("PATH"),
			})
			if got != "version" {
				t.Fatalf("probeExecutableVersion(%s) = %q, want %q", tc.name, got, "version")
			}
			if elapsed := time.Since(start); elapsed > defaultVersionTimeout+time.Second {
				t.Fatalf("version probe (%s) exceeded bound: %v", tc.name, elapsed)
			}
			rawPID, err := os.ReadFile(ready)
			if err != nil {
				t.Fatal("launcher did not start separate-group child", err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(rawPID)))
			if err != nil || pid <= 1 {
				t.Fatalf("invalid child pid %q: %v", string(rawPID), err)
			}
			helper := trackDetachedHelperForCleanup(t, pid)
			helper.assertExited(t, "version probe ("+tc.name+")")
			time.Sleep(300 * time.Millisecond)
			if helper.isAlive() {
				t.Fatalf("version probe (%s) left separate-group sleep helper (pid=%d) alive at +300ms", tc.name, pid)
			}
		})
	}
}
