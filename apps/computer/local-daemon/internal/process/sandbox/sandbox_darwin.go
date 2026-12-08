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
// Seatbelt evaluates rules in last-match-wins order, so explicit denies for
// managed read-only directories and sensitive host credential paths appear last.
func BuildSeatbeltProfile(policy Policy) (string, error) {
	if err := policy.Validate(); err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString("(version 1)\n")
	b.WriteString("(allow default)\n")

	if policy.ReadOnlySweep {
		b.WriteString("(deny file-write*)\n")
		b.WriteString("(allow file-write*\n")
		b.WriteString("  (literal \"/dev/null\")\n")
		b.WriteString("  (literal \"/dev/zero\")\n")
		b.WriteString("  (literal \"/dev/tty\")\n")
		b.WriteString("  (literal \"/dev/stdout\")\n")
		b.WriteString("  (literal \"/dev/stderr\")\n")
		b.WriteString("  (subpath \"/dev/fd\")\n")
		for _, p := range expandDarwinPaths(policy.WritablePaths) {
			fmt.Fprintf(&b, "  (subpath %q)\n  (literal %q)\n", sbplEscape(p), sbplEscape(p))
		}
		b.WriteString(")\n")
	}

	// Managed read-only paths: deny all write mutations (including chmod/unlink/rename).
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

// WrapCommand constructs an exec.Cmd running name with args under macOS
// Seatbelt enforcing policy.
func WrapCommand(ctx context.Context, policy Policy, name string, args ...string) (*exec.Cmd, error) {
	caps := Probe()
	if !caps.Available {
		return nil, fmt.Errorf("%w: %s", ErrSandboxUnavailable, caps.DegradedReason)
	}
	profile, err := BuildSeatbeltProfile(policy)
	if err != nil {
		return nil, err
	}
	resolvedBin, err := exec.LookPath(name)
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
