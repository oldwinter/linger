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

// Args accepts only validated commands. Use the same environment and -C chain
// for enumeration and execution, including worktree config and local includes.
func Args(ctx context.Context, dir string, env, args []string) ([]string, error) {
	i := 0
globals:
	for i < len(args) {
		switch args[i] {
		case "--no-pager", "--literal-pathspecs":
			i++
		case "-C":
			i += 2
		default:
			break globals
		}
	}
	if i >= len(args) {
		return nil, errors.New("missing git subcommand")
	}
	sub := args[i]
	for _, arg := range args[i+1:] {
		if arg == "--" {
			break
		}
		if ForbiddenFlag(sub, arg) {
			return nil, errors.New("unsafe read-only git flag")
		}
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
	prefix = append(prefix, args[:i]...)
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
	prefix = append(prefix, sub)
	switch sub {
	case "diff", "log", "show":
		prefix = append(prefix, "--no-ext-diff", "--no-textconv")
	case "blame":
		prefix = append(prefix, "--no-textconv")
	}
	return append(prefix, args[i+1:]...), nil
}

type configNames struct{ names strings.Builder }

func (b *configNames) Write(p []byte) (int, error) {
	if b.names.Len()+len(p) > 1<<20 {
		return 0, errors.New("too many git configuration keys")
	}
	return b.names.Write(p)
}
