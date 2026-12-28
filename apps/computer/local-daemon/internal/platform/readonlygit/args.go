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

// Prepare enumerates repo-local filter and diff drivers once for the target
// worktree and allowlisted globalArgs (--no-pager, --literal-pathspecs, and
// -C <dir>), failing closed on any other global option or dangling -C.
func Prepare(ctx context.Context, dir string, env, globalArgs []string) (*Prepared, error) {
	if err := validateGlobalArgs(globalArgs); err != nil {
		return nil, err
	}
	prefix := []string{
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
	prefix = append(prefix, globalArgs...)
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
	if p == nil {
		return nil, errors.New("prepared readonlygit configuration is nil")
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

func validateSubcommandArgs(subcommandArgs []string) (string, error) {
	if len(subcommandArgs) == 0 {
		return "", errors.New("missing git subcommand")
	}
	sub := subcommandArgs[0]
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
