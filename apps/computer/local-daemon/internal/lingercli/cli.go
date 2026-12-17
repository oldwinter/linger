// Package lingercli implements the local `linger` (and `lingerx` alias) CLI.
// It is dispatched both via argv[0] multi-call from linger-computer-daemon and
// from the standalone cmd/linger entrypoint.
package lingercli

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/signal"
	"slices"
	"strings"
	"syscall"

	ltransport "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/transport"
)

// Runtime carries I/O streams, environment, and injectable clients for CLI execution.
type Runtime struct {
	Stdin      io.Reader
	Stdout     io.Writer
	Stderr     io.Writer
	Env        map[string]string
	Registry   *Registry
	Control    ControlCaller
	HTTPClient *http.Client
	OpenURI    func(ctx context.Context, uri string) error
	Version    string
}

// DefaultRuntime constructs a Runtime bound to the current OS process.
func DefaultRuntime(env map[string]string) *Runtime {
	if env == nil {
		env = ProcessEnvironment()
	}
	stateDir := ResolveStateDirectory(env)
	return &Runtime{
		Stdin:    os.Stdin,
		Stdout:   os.Stdout,
		Stderr:   os.Stderr,
		Env:      env,
		Registry: DefaultRegistry(),
		Control:  &SocketControlClient{StateDirectory: stateDir},
		OpenURI:  openExternalURI,
		Version:  ltransport.ReleaseVersion,
	}
}

// RunMain executes the CLI with OS signal cancellation and returns an exit code.
func RunMain(args []string) int {
	ctx, stop := signal.NotifyContext(
		context.Background(),
		os.Interrupt,
		syscall.SIGTERM,
	)
	defer stop()
	return Run(ctx, args, DefaultRuntime(nil))
}

// ProcessEnvironment returns the process environment as a map.
func ProcessEnvironment() map[string]string {
	out := make(map[string]string)
	for _, entry := range os.Environ() {
		key, val, ok := strings.Cut(entry, "=")
		if ok {
			out[key] = val
		}
	}
	return out
}

// ShouldDispatchArgv0 reports whether argv[0] selects the linger CLI multi-call mode.
func ShouldDispatchArgv0(argv0 string) bool {
	normalized := strings.ReplaceAll(strings.TrimSpace(argv0), "\\", "/")
	if idx := strings.LastIndex(normalized, "/"); idx >= 0 {
		normalized = normalized[idx+1:]
	}
	base := strings.ToLower(normalized)
	base = strings.TrimSuffix(base, ".exe")
	return base == "linger" || base == "lingerx"
}

// Run executes the linger CLI and returns a POSIX exit code.
func Run(ctx context.Context, args []string, rt *Runtime) int {
	if rt == nil {
		rt = DefaultRuntime(nil)
	}
	if rt.Stdout == nil {
		rt.Stdout = os.Stdout
	}
	if rt.Stderr == nil {
		rt.Stderr = os.Stderr
	}
	if rt.Registry == nil {
		rt.Registry = DefaultRegistry()
	}
	if rt.Control == nil {
		rt.Control = &SocketControlClient{StateDirectory: ResolveStateDirectory(rt.Env)}
	}
	if rt.OpenURI == nil {
		rt.OpenURI = openExternalURI
	}
	if rt.Version == "" {
		rt.Version = ltransport.ReleaseVersion
	}

	if len(args) == 0 {
		printRootUsage(rt)
		return 0
	}
	name, rest := splitCommand(args)
	switch name {
	case "-h", "--help", "help":
		for _, arg := range rest {
			if arg == "--json" {
				continue
			}
			if arg == "--" {
				break
			}
			if cmd, ok := rt.Registry.Lookup(arg); ok {
				_, _ = fmt.Fprintln(rt.Stdout, cmd.Usage())
				return 0
			}
			break
		}
		printRootUsage(rt)
		return 0
	case "-v", "--version", "version":
		_, _ = fmt.Fprintf(rt.Stdout, "linger %s\n", rt.Version)
		return 0
	}

	cmd, ok := rt.Registry.Lookup(name)
	if !ok {
		message := fmt.Sprintf("Unknown command %q. Run 'linger --help' for usage.", name)
		if hasJSONFlag(rest) {
			failCLI(rt, true, "UNKNOWN_COMMAND", message)
		} else {
			_, _ = fmt.Fprintln(rt.Stderr, message)
		}
		return 2
	}
	return cmd.Run(ctx, rt, rest)
}

func printRootUsage(rt *Runtime) {
	_, _ = fmt.Fprintln(rt.Stdout, "LingerX local CLI — interact with Helpers, Obsidian Vaults, and local controls.")
	_, _ = fmt.Fprintln(rt.Stdout)
	_, _ = fmt.Fprintln(rt.Stdout, "Usage:")
	_, _ = fmt.Fprintln(rt.Stdout, "  linger <command> [arguments]")
	_, _ = fmt.Fprintln(rt.Stdout)
	_, _ = fmt.Fprintln(rt.Stdout, "Commands:")
	for _, cmd := range rt.Registry.All() {
		_, _ = fmt.Fprintf(rt.Stdout, "  %-10s %s\n", cmd.Name(), cmd.Summary())
	}
	_, _ = fmt.Fprintln(rt.Stdout)
	_, _ = fmt.Fprintln(rt.Stdout, "Run 'linger <command> --help' for details on a specific command.")
}

func writeJSON(w io.Writer, value any) int {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if err := enc.Encode(value); err != nil {
		return 1
	}
	return 0
}

func failCLI(rt *Runtime, asJSON bool, code, message string) int {
	if asJSON {
		_ = writeJSON(rt.Stdout, map[string]any{
			"ok": false,
			"error": map[string]string{
				"code":    code,
				"message": message,
			},
		})
		return 1
	}
	_, _ = fmt.Fprintf(rt.Stderr, "Error: %s\n", message)
	return 1
}

func failInvalidAgentRef(rt *Runtime, asJSON bool) int {
	return failCLI(
		rt,
		asJSON,
		"INVALID_ARGS",
		"agent identifier contains invalid control characters",
	)
}

func failOpenURI(rt *Runtime, asJSON bool, uri string, err error) int {
	return failCLI(
		rt,
		asJSON,
		"OPEN_FAILED",
		fmt.Sprintf("failed to open %s: %v", uri, err),
	)
}

func failUnexpectedArg(rt *Runtime, asJSON bool, arg string) int {
	return failCLI(rt, asJSON, "INVALID_ARGS", fmt.Sprintf("unexpected argument %q", arg))
}

// splitCommand passes a leading --json through to the argument parser, even
// when it precedes the command or subcommand, without consuming "--" as a
// command name. Never mutate the caller's argv.
func splitCommand(args []string) (string, []string) {
	for i, arg := range args {
		if arg == "--" {
			if i == 0 {
				return "--", args
			}
			return "--", slices.Concat(args[:1], args[i:])
		}
		if arg != "--json" {
			if i == 0 {
				return arg, args[1:]
			}
			return arg, slices.Concat(args[:1], args[i+1:])
		}
	}
	return "", args
}

// Check output mode before validation can fail. Only skip values consumed by
// this parser, so an unsupported flag cannot swallow a trailing --json.
func hasJSONFlag(args []string, valueFlags ...string) bool {
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--":
			return false
		case "--json":
			return true
		default:
			if slices.Contains(valueFlags, args[i]) {
				i++
			}
		}
	}
	return false
}

func hasHelpFlag(args []string, valueFlags ...string) bool {
	for i := 0; i < len(args); i++ {
		switch args[i] {
		case "--":
			return false
		case "-h", "--help":
			return true
		default:
			if slices.Contains(valueFlags, args[i]) {
				i++
			}
		}
	}
	return false
}
