// Package readonlygit prepares Git commands for inspecting untrusted worktrees.
package readonlygit

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// ForbiddenFlag is shared by the precheck validator and the fixed probes.
func ForbiddenFlag(subcommand, arg string) bool {
	name, _, _ := strings.Cut(arg, "=")
	if strings.HasPrefix(name, "--") && len(name) > 2 {
		// Git accepts unambiguous abbreviations of long options.
		matches := func(full, shortest string) bool {
			return len(name) >= len(shortest) && strings.HasPrefix(full, name)
		}
		return matches("--show-signature", "--show-s") || matches("--ext-diff", "--ext") ||
			matches("--textconv", "--textc") || subcommand == "status" && matches("--verbose", "--v")
	}
	return subcommand == "status" && strings.HasPrefix(arg, "-") && strings.Contains(arg, "v")
}

// Prepared holds the validated global prefix and driver overrides enumerated
// once for a Git worktree so multiple read-only subcommands avoid repeating
// configuration discovery.
type Prepared struct {
	prefix []string
}

func baseHardenedPrefix() []string {
	return []string{
		"--no-pager", "--no-optional-locks",
		"-c", "core.fsmonitor=false",
		"-c", "diff.external=",
		"-c", "core.pager=cat",
		"-c", "core.hooksPath=" + os.DevNull,
		"-c", "core.sshCommand=false",
		"-c", "credential.helper=",
		"-c", "protocol.ext.allow=never",
		"-c", "log.showSignature=false",
		"-c", "gpg.program=false",
		"-c", "gpg.ssh.program=false",
		"-c", "gpg.x509.program=false",
	}
}

// Prepare enumerates repo-local filter and diff drivers once for the target
// worktree and allowlisted globalArgs (--no-pager, --literal-pathspecs, and
// -C <dir>), failing closed on any other global option or dangling -C.
func Prepare(ctx context.Context, dir string, env, globalArgs []string) (*Prepared, error) {
	if err := validateGlobalArgs(globalArgs); err != nil {
		return nil, err
	}
	prefix := append(baseHardenedPrefix(), globalArgs...)
	// List names only. Unlike --get-regexp, an empty result still exits zero.
	query := append([]string(nil), prefix...)
	query = append(query, "config", "--includes", "--null", "--name-only", "--list")
	cmd := exec.CommandContext(ctx, "git", query...)
	var output configNames
	cmd.Dir, cmd.Env, cmd.Stdout = dir, env, &output
	if err := process.Run(ctx, cmd, 500*time.Millisecond); err != nil {
		return nil, fmt.Errorf("enumerate git configuration: %w", err)
	}
	for key := range strings.SplitSeq(output.names.String(), "\x00") {
		switch {
		case strings.HasPrefix(key, "filter."):
		case strings.HasPrefix(key, "diff.") && (strings.HasSuffix(key, ".textconv") || strings.HasSuffix(key, ".command")):
		default:
			continue
		}
		// A subsection containing '=' cannot be represented by -c key=value.
		if strings.ContainsAny(key, "=\r\n") {
			return nil, errors.New("invalid git driver name")
		}
		prefix = append(prefix, "-c", key+"=")
	}
	return &Prepared{prefix: prefix}, nil
}

// Args validates a read-only Git subcommand invocation and returns the hardened
// argument slice using this Prepared configuration prefix.
func (p *Prepared) Args(subcommandArgs []string) ([]string, error) {
	if p == nil || len(p.prefix) == 0 {
		return nil, errors.New("prepared readonlygit configuration is uninitialized")
	}
	sub, err := validateSubcommandArgs(subcommandArgs)
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, len(p.prefix)+len(subcommandArgs)+2)
	out = append(out, p.prefix...)
	out = append(out, sub)
	switch sub {
	case "diff", "log", "show":
		out = append(out, "--no-ext-diff", "--no-textconv")
	case "blame":
		out = append(out, "--no-textconv")
	}
	return append(out, subcommandArgs[1:]...), nil
}

// IndexOnlyArgs validates a pure index-read Git command (currently only
// ls-files with index-only flags) and allowlisted globalArgs (--no-pager,
// --literal-pathspecs, and -C <dir>), returning the shared hardened prefix
// without running worktree driver discovery.
func IndexOnlyArgs(globalArgs []string, subcommand string, subArgs ...string) ([]string, error) {
	if err := validateGlobalArgs(globalArgs); err != nil {
		return nil, err
	}
	subcommandArgs := make([]string, 0, 1+len(subArgs))
	subcommandArgs = append(subcommandArgs, subcommand)
	subcommandArgs = append(subcommandArgs, subArgs...)
	sub, err := validateSubcommandArgs(subcommandArgs)
	if err != nil {
		return nil, err
	}
	if err := validateIndexOnlyCommand(sub, subArgs); err != nil {
		return nil, err
	}
	base := baseHardenedPrefix()
	out := make([]string, 0, len(base)+len(globalArgs)+len(subcommandArgs))
	out = append(out, base...)
	out = append(out, globalArgs...)
	out = append(out, subcommandArgs...)
	return out, nil
}

func validateIndexOnlyCommand(sub string, subArgs []string) error {
	if sub != "ls-files" {
		return fmt.Errorf("unsupported index-only read-only git subcommand %q", sub)
	}
	// Restrict ls-files flags to pure index-read options so callers cannot
	// trigger worktree clean filters (for example via -m or --modified).
	for _, arg := range subArgs {
		if arg == "--" {
			break
		}
		if !strings.HasPrefix(arg, "-") {
			continue
		}
		switch arg {
		case "-z", "-c", "--cached", "--full-name", "--deduplicate":
		default:
			return fmt.Errorf("unsupported index-only ls-files flag %q", arg)
		}
	}
	return nil
}

func validateSubcommandArgs(subcommandArgs []string) (string, error) {
	if len(subcommandArgs) == 0 {
		return "", errors.New("missing git subcommand")
	}
	sub := subcommandArgs[0]
	if strings.TrimSpace(sub) == "" {
		return "", errors.New("missing git subcommand")
	}
	if strings.HasPrefix(sub, "-") {
		return "", errors.New("unexpected git option before subcommand")
	}
	for _, arg := range subcommandArgs[1:] {
		if arg == "--" {
			break
		}
		if ForbiddenFlag(sub, arg) {
			return "", errors.New("unsafe read-only git flag")
		}
	}
	return sub, nil
}

func consumeGlobalArgs(args []string) (int, error) {
	i := 0
	for i < len(args) {
		switch args[i] {
		case "--no-pager", "--literal-pathspecs":
			i++
		case "-C":
			if i+1 >= len(args) {
				return 0, errors.New("missing -C directory")
			}
			i += 2
		default:
			return i, nil
		}
	}
	return i, nil
}

func validateGlobalArgs(globalArgs []string) error {
	consumed, err := consumeGlobalArgs(globalArgs)
	if err != nil {
		return err
	}
	if consumed != len(globalArgs) {
		return fmt.Errorf("unsupported read-only git global option %q", globalArgs[consumed])
	}
	return nil
}

// Args accepts only validated commands. Use the same environment and -C chain
// for enumeration and execution, including worktree config and local includes.
func Args(ctx context.Context, dir string, env, args []string) ([]string, error) {
	i, err := consumeGlobalArgs(args)
	if err != nil {
		return nil, err
	}
	if _, err := validateSubcommandArgs(args[i:]); err != nil {
		return nil, err
	}
	prepared, err := Prepare(ctx, dir, env, args[:i])
	if err != nil {
		return nil, err
	}
	return prepared.Args(args[i:])
}

type configNames struct{ names strings.Builder }

func (b *configNames) Write(p []byte) (int, error) {
	if b.names.Len()+len(p) > 1<<20 {
		return 0, errors.New("too many git configuration keys")
	}
	return b.names.Write(p)
}
