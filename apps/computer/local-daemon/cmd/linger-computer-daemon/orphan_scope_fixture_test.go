//go:build linger_daemon_fixture && (darwin || linux)

package main

import (
	"io"
	"os"
	"os/exec"
	"strconv"
	"syscall"
	"testing"
	"time"

	daemonproc "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// The fixture binary uses the production startup and shutdown paths. Two
// children have identical daemon and operation tags, only one is registered.
func TestFixtureDaemonOrphanHygiene(t *testing.T) {
	if os.Getenv("LINGERX_TEST_LINEAGE_HELPER") == "pipe" {
		time.AfterFunc(30*time.Second, func() { os.Exit(2) })
		_, _ = os.Stdout.Write([]byte{1})
		_, _ = io.Copy(os.Stdout, os.Stdin)
		os.Exit(0)
	}
	dir := t.TempDir()
	daemonproc.SetLineageRegistryDir(dir)
	t.Cleanup(func() { daemonproc.SetLineageRegistryDir("") })
	empty := daemonReapScopes()
	if len(daemonproc.SnapshotTrackedLineageEntries()) != 0 || len(empty) != 1 || empty[0] == nil || empty[0](os.Getpid(), "unknown") {
		t.Fatal("an empty registry must admit no process")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	const op = "fixture-shutdown"
	start := func(instance string, owner int) (*exec.Cmd, func()) {
		cmd := exec.Command(exe, "-test.run=^TestFixtureDaemonOrphanHygiene$")
		cmd.Env = []string{"LINGERX_TEST_LINEAGE_HELPER=pipe", daemonproc.EnvManaged + "=1",
			daemonproc.EnvDaemonInstance + "=" + instance,
			daemonproc.EnvDaemonPID + "=" + strconv.Itoa(owner), daemonproc.EnvOperationID + "=" + op}
		in, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		out, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() {
			_ = in.Close()
			if cmd.ProcessState == nil {
				_ = cmd.Wait()
			}
		})
		if _, err := io.ReadFull(out, make([]byte, 1)); err != nil {
			t.Fatal(err)
		}
		return cmd, func() {
			if _, err := in.Write([]byte{2}); err != nil {
				t.Fatal(err)
			}
			var pong [1]byte
			if _, err := io.ReadFull(out, pong[:]); err != nil || pong[0] != 2 {
				t.Fatal("unregistered child was stopped")
			}
		}
	}
	// A different, already exited owner would qualify for stale reaping
	// during both scans without the additional registry boundary.
	prior := exec.Command(exe, "-test.run=^$")
	prior.Env = []string{}
	if err := prior.Run(); err != nil {
		t.Fatal(err)
	}
	_, pingStale := start("fixture-prior", prior.Process.Pid)
	outside, ping := start(daemonproc.CurrentDaemonInstanceID(), os.Getpid())
	shutdown := setupDaemonOrphanHygiene(dir)
	ping()
	pingStale()
	target, _ := start(daemonproc.CurrentDaemonInstanceID(), os.Getpid())
	daemonproc.TrackOperationProcess(op, target.Process.Pid)
	entries := daemonproc.SnapshotTrackedLineageEntries()
	if len(entries) != 1 || entries[0].PID != target.Process.Pid || entries[0].StartToken == "" {
		t.Fatal("missing private registration")
	}
	scope := daemonReapScopes()[0]
	if empty[0](target.Process.Pid, entries[0].StartToken) || !scope(target.Process.Pid, entries[0].StartToken) ||
		scope(target.Process.Pid, "wrong") || scope(outside.Process.Pid, entries[0].StartToken) {
		t.Fatal("registry scope did not pin both birth and PID")
	}
	shutdown()
	if err := target.Wait(); err == nil || !target.ProcessState.Sys().(syscall.WaitStatus).Signaled() {
		t.Fatal("registered child survived shutdown")
	}
	ping()
	pingStale()
}
