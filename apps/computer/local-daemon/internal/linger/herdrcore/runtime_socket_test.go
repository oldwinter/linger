//go:build !windows

package herdrcore

import (
	"net"
	"os"
	"path/filepath"
	"testing"
)

func TestRuntimeSocketDiscovery(t *testing.T) {
	run, err := os.MkdirTemp("", "grid")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(run)
	env := map[string]string{"XDG_RUNTIME_DIR": run, "XDG_STATE_HOME": run, "HC_SESSION": "grid"}
	socket := filepath.Join(run, "herdr-core", "grid.sock")
	legacy := filepath.Join(run, "herdr-core", "grid", "grid.sock")
	if got := SocketPath(env); got != legacy {
		t.Fatalf("expected state path, got %q", got)
	}
	if err := os.Mkdir(filepath.Dir(socket), 0o700); err != nil {
		t.Fatal(err)
	}
	l, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	if err := os.Chmod(socket, 0o600); err != nil {
		t.Fatal(err)
	}
	if got := SocketPath(env); got != socket {
		t.Fatalf("expected runtime path, got %q", got)
	}
	env["PATH"] = run
	if err := os.WriteFile(filepath.Join(run, "hc"), nil, 0o700); err != nil {
		t.Fatal(err)
	}
	if got, ok := Locate(env); !ok || got.Socket != socket || got.stateSocket != legacy {
		t.Fatalf("expected separate runtime and state paths, got %+v", got)
	}
	env["HC_SOCKET"] = legacy
	if got := SocketPath(env); got != legacy {
		t.Fatalf("explicit path was ignored: %q", got)
	}
}
