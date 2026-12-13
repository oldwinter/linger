//go:build linux

package sandbox

import (
	"os"
	"path/filepath"
	"slices"
	"testing"
)

func TestLinuxSandboxPoliciesDenyLegacyAntigravityAccountsDir(t *testing.T) {
	root := t.TempDir()
	stateDir := filepath.Join(root, "state")
	legacyAccountsDir := filepath.Join(stateDir, "antigravity-accounts")
	legacyCredsDir := filepath.Join(legacyAccountsDir, "credentials")
	runtimeHomesDir := filepath.Join(stateDir, "runtime-homes")
	wsDir := filepath.Join(root, "ws")
	opTemp := filepath.Join(root, "tmp")
	for _, dir := range []string{legacyCredsDir, runtimeHomesDir, wsDir, opTemp} {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	legacyCredFile := filepath.Join(legacyCredsDir, "agvacct_legacy.json")
	if err := os.WriteFile(legacyCredFile, []byte(`{"access_token":"fixture"}`), 0o600); err != nil {
		t.Fatal(err)
	}

	resolvedLegacyDir := resolvePathPreserveMissing(legacyAccountsDir)
	resolvedLegacyCred := resolvePathPreserveMissing(legacyCredFile)
	resolvedStateDir := resolvePathPreserveMissing(stateDir)
	resolvedRuntimeHomes := resolvePathPreserveMissing(runtimeHomesDir)

	for _, tc := range []struct {
		name   string
		policy Policy
	}{
		{
			name: "standard",
			policy: StandardPolicy(root, wsDir, opTemp).
				WithDesktopBridgeIsolation(stateDir, ""),
		},
		{
			name: "read_only_sweep",
			policy: ReadOnlySweepPolicy(root, wsDir, opTemp).
				WithDesktopBridgeIsolation(stateDir, ""),
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if !hasActiveBwrapRules(tc.policy) {
				t.Fatalf("hasActiveBwrapRules = false for %s with legacy antigravity-accounts dir", tc.name)
			}
			args := buildBwrapArgs(tc.policy, "/bin/true", nil)
			foundTmpfs := false
			for i := 0; i+1 < len(args); i++ {
				if args[i] == "--tmpfs" && args[i+1] == resolvedLegacyDir {
					foundTmpfs = true
					break
				}
			}
			if !foundTmpfs {
				t.Fatalf("buildBwrapArgs missing --tmpfs %q for %s: %q", resolvedLegacyDir, tc.name, args)
			}

			// Verify Landlock exclusion inputs exclude antigravity-accounts and its
			// credential children while expanding stateDir so runtime-homes stays allowed.
			denied := canonicalList(slices.Concat(tc.policy.DeniedPaths, tc.policy.DeniedUnixSockets))
			if !slices.Contains(denied, resolvedLegacyDir) {
				t.Fatalf("Landlock canonical denied list missing %q: %v", resolvedLegacyDir, denied)
			}
			if !isPathWithin(resolvedLegacyCred, resolvedLegacyDir) {
				t.Fatalf("expected %q to be within denied %q", resolvedLegacyCred, resolvedLegacyDir)
			}
			if !isStrictAncestor(resolvedStateDir, resolvedLegacyDir) {
				t.Fatalf("expected %q to be a strict ancestor of %q", resolvedStateDir, resolvedLegacyDir)
			}
			if isPathWithin(resolvedRuntimeHomes, resolvedLegacyDir) {
				t.Fatalf("sibling runtime-homes %q must not be excluded by %q", resolvedRuntimeHomes, resolvedLegacyDir)
			}
		})
	}
}
