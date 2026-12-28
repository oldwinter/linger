package clitools

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

type command struct {
	path, searchPath string
	args             []string
	env              []string
	captureStderr    bool
}

func (r recipe) mutation(action, installer string) command {
	if installer == "brew" {
		args := []string{action}
		if r.cask {
			args = append(args, "--cask")
		}
		return command{args: append(args, r.brew), env: []string{"HOMEBREW_NO_AUTO_UPDATE=1", "HOMEBREW_NO_ENV_HINTS=1", "NONINTERACTIVE=1", "CI=1"}}
	}
	pkg := r.npm
	if action == "upgrade" {
		action = "install"
		pkg += "@latest"
	}
	args := []string{action, "-g", "--no-audit", "--no-fund"}
	if !r.allowLifecycleScripts {
		args = append(args, "--ignore-scripts")
	}
	return command{args: append(args, pkg), env: []string{"CI=1"}}
}

func find(path, name string) string {
	if name == "obsidian" && runtime.GOOS == "darwin" {
		if p, err := exec.LookPath("/Applications/Obsidian.app/Contents/MacOS/obsidian-cli"); err == nil {
			return p
		}
	}
	for _, dir := range filepath.SplitList(path) {
		if !filepath.IsAbs(dir) {
			continue
		}
		if p, err := exec.LookPath(filepath.Join(dir, name)); err == nil {
			return p
		}
	}
	return ""
}

// Do not propagate Daemon credentials, arbitrary startup options or workspace
// configuration to package scripts. Resolve executables against absolute bins.
func (c command) run(ctx context.Context, out, stderr io.Writer) (int, error) {
	cmd := exec.CommandContext(ctx, c.path, c.args...)
	cmd.Dir, _ = os.UserHomeDir()
	cmd.Env = []string{"PATH=" + c.searchPath, "NO_COLOR=1", "GH_NO_UPDATE_NOTIFIER=1", "HOMEBREW_NO_ANALYTICS=1", "NO_UPDATE_NOTIFIER=1", "WRANGLER_SEND_METRICS=false", "VERCEL_TELEMETRY_DISABLED=1", "NETLIFY_DISABLE_TELEMETRY=1", "npm_config_update_notifier=false"}
	for _, key := range []string{"HOME", "USER", "LOGNAME", "LANG", "TMPDIR", "TMP", "TEMP", "SystemRoot", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "PATHEXT", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "NPM_CONFIG_PREFIX", "npm_config_prefix"} {
		if value, ok := os.LookupEnv(key); ok {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
	cmd.Env = append(cmd.Env, c.env...)
	cmd.Stdout = out
	cmd.Stderr = stderr
	process.Prepare(cmd)
	err := runCommand(ctx, cmd)
	if err == nil {
		return 0, nil
	}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		return exitErr.ExitCode(), err
	}
	return -1, err
}

// Bound a partial line as well as the retained tail. Drop an oversized line
// entirely so a split credential cannot appear as a new, unlabelled line.
type lineWriter struct {
	pending  []byte
	overflow bool
	emit     func(string)
}

func (w *lineWriter) Write(data []byte) (int, error) {
	n := len(data)
	for len(data) > 0 {
		line, rest, found := bytes.Cut(data, []byte{'\n'})
		if len(w.pending)+len(line) > 64<<10 {
			w.overflow = true
		}
		if !w.overflow {
			w.pending = append(w.pending, line...)
		}
		if found {
			w.flush()
		}
		data = rest
	}
	return n, nil
}
func (w *lineWriter) flush() {
	if w.overflow {
		w.emit("[line omitted]")
	} else if len(w.pending) > 0 {
		w.emit(redact.Text(strings.TrimSpace(string(w.pending))))
	}
	clear(w.pending)
	w.pending = w.pending[:0]
	w.overflow = false
}

func probeWriter(b *strings.Builder) *lineWriter {
	return &lineWriter{emit: func(line string) {
		if b.Len()+len(line) < 128<<10 {
			b.WriteString(line)
			b.WriteByte('\n')
		}
	}}
}

func probeCommand(ctx context.Context, c command) (string, error) {
	var out, diagnostics strings.Builder
	stdout, diagnosticWriter := probeWriter(&out), probeWriter(&diagnostics)
	stderr := io.Discard
	if c.captureStderr {
		stderr = diagnosticWriter
	}
	_, err := c.run(ctx, stdout, stderr)
	stdout.flush()
	// Keep parser diagnostics separate from successful JSON responses.
	if err != nil && c.captureStderr {
		diagnosticWriter.flush()
		return strings.TrimSpace(out.String() + "\n" + diagnostics.String()), err
	}
	return strings.TrimSpace(out.String()), err
}

func blocked(kind, host string) bool {
	if !airgap.Enabled() {
		return false
	}
	networkactivity.Device.RecordBlockedWithReason(networkactivity.Scope{}, networkactivity.SourceCLITools, kind, host, networkactivity.ReasonBlockedByAirgap)
	return true
}
func record(kind, host string, err error) {
	state := "complete"
	if err != nil {
		state = "failed"
	}
	networkactivity.Device.RecordTransfer(networkactivity.Scope{}, networkactivity.SourceCLITools, kind, host, 0, 0, true, state)
}
func packageHost(installer string) string {
	if installer == "npm" {
		return "registry.npmjs.org"
	}
	return "formulae.brew.sh"
}
