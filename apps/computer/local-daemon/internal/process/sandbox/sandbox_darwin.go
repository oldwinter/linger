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
// deny default so filesystem writes remain strictly scoped to WritablePaths
// (matching Codex's externalSandbox contract), allows non-sensitive host reads
// (matching Linux Landlock so bundled CLIs, Xcode, Homebrew, and toolchains
// remain usable), and places ReadOnlyPaths and DeniedPaths denies last so a
// child cannot recover access through an earlier grant.
func BuildSeatbeltProfile(policy Policy) (string, error) {
	if err := policy.Validate(); err != nil {
		return "", err
	}
	var b strings.Builder
	b.WriteString("(version 1)\n")
	b.WriteString("(deny default)\n")

	// Allow reading non-sensitive host paths (system libraries, Homebrew,
	// Xcode, bundled teamhub/node runtimes, and user repos). Sensitive host
	// credential directories and control-plane sockets are explicitly denied
	// last below.
	b.WriteString("(allow file-read*)\n")

	if policy.ReadOnlySweep {
		// Keep the sweep invariant explicit for auditing. Specific writable
		// paths and standard descriptors below are restored by last-match-wins
		// rules.
		b.WriteString("(deny file-write*)\n")
	}

	// Stdout, stderr, null, and pseudo-terminal devices are needed by child
	// runtimes and their shell tools (for example Antigravity's run_command and
	// Codex interactive commands allocate PTYs via /dev/ptmx and /dev/ttys*).
	b.WriteString("(allow pseudo-tty)\n")
	b.WriteString("(allow file-read* file-write* (literal \"/dev/null\") (literal \"/dev/zero\") (literal \"/dev/tty\") (literal \"/dev/ptmx\") (literal \"/dev/stdout\") (literal \"/dev/stderr\") (subpath \"/dev/fd\") (regex #\"^/dev/ttys[0-9]+$\"))\n")
	// Runtime libraries and SQLite use metadata checks, file search, ioctls and
	// executable mappings. These operations do not grant a path by themselves.
	// The explicit file-read and file-write path rules above still decide which
	// objects can be accessed.
	b.WriteString("(allow file-ioctl file-search file-read-metadata file-map-executable)\n")
	expandedWritable := expandDarwinPaths(policy.WritablePaths)
	for _, p := range expandedWritable {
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
	// Local IPC and runtime language servers (such as Antigravity's ACP backend)
	// bind ephemeral localhost TCP ports and accept local client connections.
	// macOS Seatbelt SBPL only accepts "localhost" or "*" as the host token
	// (evaluating "localhost" against host-owned addresses), so scoping bind and
	// inbound to (local tcp "localhost:*") is the narrowest TCP rule Seatbelt
	// supports while keeping UDP and Unix domain socket binds denied. Allow
	// loopback TCP outbound as well so local IPC still works when general egress
	// is disabled.
	b.WriteString("(allow network-bind (local tcp \"localhost:*\"))\n")
	b.WriteString("(allow network-inbound (local tcp \"localhost:*\"))\n")
	b.WriteString("(allow network-outbound (remote tcp \"localhost:*\"))\n")
	b.WriteString("(allow sysctl-read)\n")
	// Child runtimes (Antigravity, Claude, Codex, Pi, DeepSeek) and their
	// shell/test tools fork subprocesses and process groups and must be able to
	// cancel, time out, and reap their own descendants without EPERM orphan
	// leaks. (target same-sandbox) mirrors Apple's application.sb and permits
	// signaling only self and descendants inside this exact sandbox instance
	// while keeping signals to host processes outside the sandbox EPERM-denied.
	b.WriteString("(allow signal (target same-sandbox))\n")
	if policy.AllowNetworkOutbound {
		b.WriteString("(allow network-outbound)\n")
	}

	// Read-only paths are writable-denied even when they are also ancestors of
	// an explicitly writable directory. Pin any writable ancestor directory of a
	// read-only entry against rename, unlink, rmdir, or swap so a child cannot
	// move a parent directory aside and symlink a controlled directory in its
	// place while still permitting normal sibling writes inside that directory.
	// Sensitive paths are denied last so a credential subtree can never inherit
	// a parent read grant.
	expandedReadOnly := expandDarwinPaths(policy.ReadOnlyPaths)
	for _, anc := range readOnlyWritableAncestors(expandedWritable, expandedReadOnly) {
		fmt.Fprintf(&b, "(deny file-write-unlink file-write-create (literal %q))\n", sbplEscape(anc))
	}
	for _, p := range expandedReadOnly {
		fmt.Fprintf(&b, "(deny file-write* (subpath %q) (literal %q))\n", sbplEscape(p), sbplEscape(p))
	}
	// Codex opens installation_id with O_RDWR|O_CREAT even for a valid ID.
	// Grant data only on the validated canonical leaf. Do not expand aliases
	// or override the credential and control-plane denies below.
	if id := policy.installationID; id != nil {
		fmt.Fprintf(&b, "(allow file-write-data (literal %q))\n", sbplEscape(id.path))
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

func readOnlyWritableAncestors(writablePaths, readOnlyPaths []string) []string {
	if len(writablePaths) == 0 || len(readOnlyPaths) == 0 {
		return nil
	}
	isWithinWritable := func(candidate string) bool {
		for _, w := range writablePaths {
			if w == "" || w == "/" {
				continue
			}
			if candidate == w || strings.HasPrefix(candidate, w+"/") {
				return true
			}
		}
		return false
	}
	seen := make(map[string]struct{})
	var ancestors []string
	for _, ro := range readOnlyPaths {
		cur := filepath.Dir(filepath.Clean(ro))
		for cur != "" && cur != "/" {
			if isWithinWritable(cur) {
				if _, exists := seen[cur]; !exists {
					seen[cur] = struct{}{}
					ancestors = append(ancestors, cur)
				}
			}
			parent := filepath.Dir(cur)
			if parent == cur {
				break
			}
			cur = parent
		}
	}
	return ancestors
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
