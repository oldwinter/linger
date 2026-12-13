//go:build darwin

package sandbox

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestBuildSeatbeltProfileBlocksDesktopBridgeTokenAndUnixSocket(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	fallbackDir := filepath.Join(root, "lx-db-501-0123456789abcdef")
	for _, dir := range []string{stateDir, fallbackDir} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	sockPath := filepath.Join(fallbackDir, "desktop-bridge.sock")
	tokenPath := filepath.Join(fallbackDir, "desktop-bridge.token")

	policy := StandardPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp")).
		WithDesktopBridgeIsolation(stateDir, sockPath)
	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile: %v", err)
	}

	resolvedSock := resolvePathPreserveMissing(sockPath)
	resolvedToken := resolvePathPreserveMissing(tokenPath)
	resolvedColocatedSock := resolvePathPreserveMissing(filepath.Join(stateDir, "desktop-bridge.sock"))
	resolvedColocatedToken := resolvePathPreserveMissing(filepath.Join(stateDir, "desktop-bridge.token"))
	resolvedLegacyAccounts := resolvePathPreserveMissing(filepath.Join(stateDir, "antigravity-accounts"))

	for _, wantClause := range []string{
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedToken),
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedColocatedToken),
		fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedLegacyAccounts),
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedLegacyAccounts),
		fmt.Sprintf("(deny network-outbound (remote unix-socket (literal %q)))", resolvedSock),
		fmt.Sprintf("(deny network-bind (local unix-socket (literal %q)))", resolvedSock),
		fmt.Sprintf("(deny network-outbound (remote unix-socket (literal %q)))", resolvedColocatedSock),
	} {
		if !strings.Contains(profile, wantClause) {
			t.Fatalf("Seatbelt profile missing %s\nfull profile:\n%s", wantClause, profile)
		}
	}

	// ReadOnlySweepPolicy must also unconditionally deny legacy <stateDir>/antigravity-accounts.
	sweepPolicy := ReadOnlySweepPolicy(root, filepath.Join(root, "ws"), filepath.Join(root, "tmp")).
		WithDesktopBridgeIsolation(stateDir, "")
	sweepProfile, err := BuildSeatbeltProfile(sweepPolicy)
	if err != nil {
		t.Fatalf("BuildSeatbeltProfile(sweep): %v", err)
	}
	for _, wantClause := range []string{
		fmt.Sprintf("(deny file-read* file-write* (subpath %q))", resolvedLegacyAccounts),
		fmt.Sprintf("(deny file-read* file-write* (literal %q))", resolvedLegacyAccounts),
	} {
		if !strings.Contains(sweepProfile, wantClause) {
			t.Fatalf("ReadOnlySweep Seatbelt profile missing %s\nfull profile:\n%s", wantClause, sweepProfile)
		}
	}

	// Verify /usr/bin/sandbox-exec accepts the generated SBPL syntax (even when
	// nested Seatbelt rejects sandbox_apply with Operation not permitted, syntax
	// errors still report unbound variable / parse failures before apply).
	if _, statErr := os.Stat(macOSSandboxExecPath); statErr == nil {
		out, runErr := exec.Command(macOSSandboxExecPath, "-p", profile, "/usr/bin/true").CombinedOutput()
		if runErr != nil && !strings.Contains(string(out), "sandbox_apply: Operation not permitted") {
			t.Fatalf("sandbox-exec rejected generated SBPL profile: %v\noutput:\n%s\nprofile:\n%s", runErr, out, profile)
		}
	}
}
