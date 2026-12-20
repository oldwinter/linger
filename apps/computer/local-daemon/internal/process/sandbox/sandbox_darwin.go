//go:build darwin

package sandbox

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
)

const macOSSandboxExecPath = "/usr/bin/sandbox-exec"

var (
	darwinProbeOnce sync.Once
	darwinProbeCaps Capabilities
)

// Probe detects whether macOS Seatbelt (sandbox-exec) is operational in the
// current execution environment and caches the result.
func Probe() Capabilities {
	darwinProbeOnce.Do(func() {
		darwinProbeCaps = probeDarwinSeatbelt()
	})
	return darwinProbeCaps
}

func probeDarwinSeatbelt() Capabilities {
	if info, err := os.Stat(macOSSandboxExecPath); err != nil || info.IsDir() {
		return Capabilities{
			Available:      false,
			Backend:        BackendNone,
			DegradedReason: "macOS sandbox-exec binary is unavailable",
		}
	}
	cmd := exec.Command(macOSSandboxExecPath, "-p", "(version 1)(allow default)", "/usr/bin/true")
	if out, err := cmd.CombinedOutput(); err != nil {
		return Capabilities{
			Available:      false,
			Backend:        BackendNone,
			DegradedReason: fmt.Sprintf("macOS sandbox-exec probe failed: %v (%s)", err, strings.TrimSpace(string(out))),
		}
	}
	return Capabilities{
		Available:         true,
		Backend:           BackendSeatbelt,
		SupportsWrapCmd:   true,
		SupportsApplySelf: false,
	}
}

// BuildSeatbeltProfile compiles Policy into a macOS Seatbelt SBPL profile.
// Seatbelt evaluates rules in last-match-wins order. This profile starts from
// deny default and places credential and control-plane denies after any broad
// ancestor grants so a child cannot recover access through a parent rule.
func BuildSeatbeltProfile(policy Policy) (string, error) {
	if err := policy.Validate(); err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString("(version 1)\n")
	b.WriteString("(deny default)\n")

	// A process needs read access to system runtime files and the exact path
	// ancestors leading to each explicitly scoped workspace or executable. No
	// broad user-home or private-data subtree is granted here.
	for _, root := range []string{"/", "/usr", "/System", "/Library", "/private", "/private/var", "/private/etc", "/var", "/etc", "/dev", "/bin", "/sbin"} {
		fmt.Fprintf(&b, "(allow file-read* (literal %q))\n", sbplEscape(root))
	}
	for _, root := range []string{"/usr", "/System", "/Library", "/private/var", "/private/etc", "/var", "/etc", "/dev", "/bin", "/sbin"} {
		fmt.Fprintf(&b, "(allow file-read* (subpath %q))\n", sbplEscape(root))
	}
	for _, p := range expandDarwinPaths(append(append(
		append([]string(nil), policy.ReadablePaths...), policy.ReadOnlyPaths...), policy.WritablePaths...)) {
		for _, ancestor := range pathAncestors(p) {
			fmt.Fprintf(&b, "(allow file-read* (literal %q))\n", sbplEscape(ancestor))
		}
		fmt.Fprintf(&b, "(allow file-read* (subpath %q))\n", sbplEscape(p))
	}

	if policy.ReadOnlySweep {
		// Keep the sweep invariant explicit for auditing. Specific writable
		// paths and standard descriptors below are restored by last-match-wins
		// rules.
		b.WriteString("(deny file-write*)\n")
	}

	// Stdout, stderr and the null device are needed by all child processes.
	b.WriteString("(allow file-read* file-write* (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/stdout\") (literal \"/dev/stderr\") (subpath \"/dev/fd\"))\n")
	// Runtime libraries and SQLite use metadata checks, file search, ioctls and
	// executable mappings. These operations do not grant a path by themselves.
	// The explicit file-read and file-write path rules above still decide which
	// objects can be accessed.
	b.WriteString("(allow file-ioctl file-search file-read-metadata file-map-executable)\n")
	for _, p := range expandDarwinPaths(policy.WritablePaths) {
		fmt.Fprintf(&b, "(allow file-write* (subpath %q) (literal %q))\n", sbplEscape(p), sbplEscape(p))
	}

	// The target and shell tools are selected by trusted Daemon composition and
	// may live in a per-operation temporary directory. The previous profile used
	// allow default, which also allowed process execution everywhere. Keep that
	// existing process capability while constraining filesystem and socket access
	// below.
	b.WriteString("(allow process-exec)\n")
	b.WriteString("(allow process-fork)\n")
	b.WriteString("(allow process-info*)\n")
	// CoreFoundation preferences and the runtime's local system services use
	// Mach service lookup during startup. Keep this limited to service lookup
	// and leave filesystem, network, and Unix socket capabilities path-scoped.
	b.WriteString("(allow mach-lookup)\n")
	b.WriteString("(allow ipc-posix-shm*)\n")
	b.WriteString("(allow network-outbound (remote unix-socket))\n")
	b.WriteString("(allow sysctl-read)\n")
	b.WriteString("(allow signal (target self))\n")
	if policy.AllowNetworkOutbound {
		b.WriteString("(allow network-outbound)\n")
	}

	// Read-only paths are writable-denied even when they are also ancestors of
	// an explicitly writable directory. Sensitive paths are denied last so a
	// credential subtree can never inherit a parent read grant.
	for _, p := range expandDarwinPaths(policy.ReadOnlyPaths) {
		fmt.Fprintf(&b, "(deny file-write* (subpath %q) (literal %q))\n", sbplEscape(p), sbplEscape(p))
	}

	// Host sensitive credential paths: deny read, write, and Unix socket access.
	for _, p := range expandDarwinPaths(policy.DeniedPaths) {
		fmt.Fprintf(&b, "(deny file-read* file-write* (subpath %q))\n", sbplEscape(p))
		fmt.Fprintf(&b, "(deny file-read* file-write* (literal %q))\n", sbplEscape(p))
		fmt.Fprintf(&b, "(deny network-outbound (remote unix-socket (subpath %q)))\n", sbplEscape(p))
		fmt.Fprintf(&b, "(deny network-outbound (remote unix-socket (literal %q)))\n", sbplEscape(p))
	}

	// Denied control-plane Unix domain sockets: block outbound connect, bind,
	// and filesystem access.
	for _, p := range expandDarwinPaths(policy.DeniedUnixSockets) {
		fmt.Fprintf(&b, "(deny file-read* file-write* (literal %q))\n", sbplEscape(p))
		fmt.Fprintf(&b, "(deny network-outbound (remote unix-socket (literal %q)))\n", sbplEscape(p))
		fmt.Fprintf(&b, "(deny network-bind (local unix-socket (literal %q)))\n", sbplEscape(p))
	}

	return b.String(), nil
}

func pathAncestors(path string) []string {
	clean := filepath.Clean(path)
	var out []string
	for current := clean; current != "." && current != string(filepath.Separator); current = filepath.Dir(current) {
		out = append(out, current)
	}
	out = append(out, string(filepath.Separator))
	for left, right := 0, len(out)-1; left < right; left, right = left+1, right-1 {
		out[left], out[right] = out[right], out[left]
	}
	return out
}

// WrapCommand constructs an exec.Cmd running name with args under macOS
// Seatbelt enforcing policy.
func WrapCommand(ctx context.Context, policy Policy, name string, args ...string) (*exec.Cmd, error) {
	caps := Probe()
	if !caps.Available {
		return nil, fmt.Errorf("%w: %s", ErrSandboxUnavailable, caps.DegradedReason)
	}
	resolvedBin, err := exec.LookPath(name)
	if err != nil {
		return nil, err
	}
	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		return nil, err
	}
	wrappedArgs := make([]string, 0, 4+len(args))
	wrappedArgs = append(wrappedArgs, "-p", profile, "--", resolvedBin)
	wrappedArgs = append(wrappedArgs, args...)
	return exec.CommandContext(ctx, macOSSandboxExecPath, wrappedArgs...), nil
}

// ApplyCurrentProcess is unsupported on macOS because Seatbelt profiles are
// applied at exec time via WrapCommand.
func ApplyCurrentProcess(_ Policy) error {
	return ErrApplySelfUnsupported
}

// ExecSandboxed is unsupported on macOS; callers use WrapCommand.
func ExecSandboxed(_ Policy, _ string, _ []string, _ []string) error {
	return ErrApplySelfUnsupported
}

func expandDarwinPaths(paths []string) []string {
	seen := make(map[string]struct{}, len(paths)*2)
	out := make([]string, 0, len(paths)*2)
	add := func(p string) {
		clean := filepath.Clean(p)
		if _, exists := seen[clean]; exists {
			return
		}
		seen[clean] = struct{}{}
		out = append(out, clean)
	}
	for _, raw := range paths {
		clean := filepath.Clean(raw)
		resolved := resolvePathPreserveMissing(clean)
		add(resolved)
		if resolved != clean {
			add(clean)
		}
	}
	return out
}

func applyPlatform(cmd *exec.Cmd, policy Policy, _ ApplyOptions) (Applied, error) {
	caps := Probe()
	if !caps.Available || caps.Backend != BackendSeatbelt {
		return Applied{
			Enforced:       false,
			Backend:        BackendNone,
			FallbackReason: caps.DegradedReason,
		}, nil
	}
	targetPath, targetArgs, err := resolveCommandPath(cmd)
	if err != nil {
		return Applied{}, err
	}
	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		return Applied{}, err
	}
	wrappedArgs := make([]string, 0, 5+len(targetArgs))
	wrappedArgs = append(wrappedArgs, macOSSandboxExecPath, "-p", profile, "--", targetPath)
	wrappedArgs = append(wrappedArgs, targetArgs...)
	cmd.Path = macOSSandboxExecPath
	cmd.Args = wrappedArgs
	return Applied{
		Enforced: true,
		Backend:  BackendSeatbelt,
	}, nil
}

func runHelperPlatform(_ Policy, _ string, _ []string) int {
	return 2
}

func sbplEscape(path string) string {
	// fmt %q already escapes backslashes and double quotes for SBPL strings,
	// so return cleaned path directly (Validate already forbids CR/LF/NUL).
	return path
}
