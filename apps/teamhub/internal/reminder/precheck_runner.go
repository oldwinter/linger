package reminder

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"
)

const (
	// DefaultPrecheckTimeout is the default execution timeout for one Routine
	// precheck command when no explicit timeout is configured.
	DefaultPrecheckTimeout = 15 * time.Second
	// MaxPrecheckTimeout is the hard upper bound on one Routine precheck
	// command execution.
	MaxPrecheckTimeout = 60 * time.Second

	maxPrecheckOutputBytes = 4 << 10 // 4 KiB
	precheckTruncatedTag   = " ... (truncated)"
	precheckPipeDrainGrace = 100 * time.Millisecond
	precheckKillDrainGrace = 200 * time.Millisecond
)

var ansiCSIRe = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)

var precheckProxyKeys = map[string]struct{}{
	"HTTP_PROXY":  {},
	"HTTPS_PROXY": {},
	"http_proxy":  {},
	"https_proxy": {},
}

var precheckNoProxyKeys = map[string]struct{}{
	"NO_PROXY": {},
	"no_proxy": {},
}

// PrecheckRunnerConfig configures the controlled shell-backed Routine precheck
// runner.
type PrecheckRunnerConfig struct {
	// Enabled controls whether precheck commands may execute. When false, the
	// runner fails closed without spawning any subprocess.
	Enabled bool
	// Timeout bounds each precheck command execution. Non-positive values
	// default to DefaultPrecheckTimeout; values above MaxPrecheckTimeout are
	// clamped to MaxPrecheckTimeout.
	Timeout time.Duration
	// WorkDir optionally confines server-side precheck filesystem and git
	// operands (git, jq file arguments, ls, stat, and file-probing test/[
	// expressions) to this directory. When set, only commands accepted by the
	// structured read-only parser may execute and any other command fails closed
	// with RejectedByPolicy without falling back to a shell. When empty,
	// filesystem-reading and git precheck operations fail closed with
	// RejectedByPolicy.
	WorkDir string
	// BaseEnv supplies the host environment pairs to filter through the strict
	// allowlist. Defaults to os.Environ when nil.
	BaseEnv func() []string
}

// NewPrecheckRunner constructs a controlled PrecheckRunner that executes a
// Routine's single-line precheck_command inside an isolated process group with
// bounded output capture and a strictly allowlisted environment.
func NewPrecheckRunner(cfg PrecheckRunnerConfig) PrecheckRunner {
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = DefaultPrecheckTimeout
	}
	if timeout > MaxPrecheckTimeout {
		timeout = MaxPrecheckTimeout
	}
	baseEnv := cfg.BaseEnv
	if baseEnv == nil {
		baseEnv = os.Environ
	}
	enabled := cfg.Enabled
	confinedWorkDir := cfg.WorkDir

	return func(ctx context.Context, routine Reminder) (PrecheckResult, error) {
		if !enabled {
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   "precheck execution is disabled",
			}, nil
		}
		if routine.PrecheckCommand == nil {
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   "precheck command is empty",
			}, nil
		}
		normalized, err := normalizeStoredPrecheckCommand(routine.PrecheckCommand)
		if err != nil || normalized == nil {
			//nolint:nilerr // invalid precheck commands record skipped_precheck instead of returning a scheduler error
			return PrecheckResult{
				Passed:   false,
				ExitCode: -1,
				Detail:   "precheck command is invalid",
			}, nil
		}
		return runPrecheckCommandWithWorkDir(ctx, *normalized, timeout, baseEnv(), confinedWorkDir)
	}
}

func runPrecheckCommandWithWorkDir(ctx context.Context, command string, timeout time.Duration, hostVars []string, confinedWorkDir string) (PrecheckResult, error) {
	trimmedWorkDir := strings.TrimSpace(confinedWorkDir)
	if confinedWorkDir != "" && trimmedWorkDir == "" {
		return PrecheckResult{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           "precheck command rejected by read-only policy",
		}, nil
	}
	procVars, workDir := buildPrecheckProcessVars(hostVars)
	if clauses, err := parsePrecheckClauses(command); err == nil {
		return runValidatedPrecheckClauses(ctx, clauses, timeout, procVars, workDir, trimmedWorkDir)
	}
	if trimmedWorkDir != "" {
		return PrecheckResult{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           "precheck command rejected by read-only policy",
		}, nil
	}
	if hasUnsafeRawPrecheckProgramInvocation(command) {
		return PrecheckResult{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           "precheck command rejected by read-only policy",
		}, nil
	}
	return runRawShellPrecheckCommand(ctx, command, timeout, procVars, workDir)
}

func runRawShellPrecheckWithHostEnv(ctx context.Context, command string, timeout time.Duration, hostVars []string) (PrecheckResult, error) {
	procVars, workDir := buildPrecheckProcessVars(hostVars)
	return runRawShellPrecheckCommand(ctx, command, timeout, procVars, workDir)
}

func runRawShellPrecheckCommand(ctx context.Context, command string, timeout time.Duration, procVars []string, workDir string) (PrecheckResult, error) {
	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	r, w, err := os.Pipe()
	if err != nil {
		return PrecheckResult{
			Passed:   false,
			ExitCode: -1,
			Detail:   sanitizePrecheckDetail([]byte("failed to initialize precheck pipe: "+err.Error()), false),
		}, nil
	}
	var closeReadOnce sync.Once
	closeRead := func() {
		closeReadOnce.Do(func() {
			_ = r.Close()
		})
	}
	defer closeRead()

	cmd := buildPrecheckCommand(command)
	cmd.Env = procVars
	if workDir != "" {
		cmd.Dir = workDir
	}
	cmd.Stdin = nil
	cmd.Stdout = w
	cmd.Stderr = w

	if err := cmd.Start(); err != nil {
		_ = w.Close()
		return PrecheckResult{
			Passed:   false,
			ExitCode: -1,
			Detail:   sanitizePrecheckDetail([]byte("failed to start precheck: "+err.Error()), false),
		}, nil
	}
	// Close the parent's write end immediately so EOF triggers as soon as the
	// subprocess tree exits.
	_ = w.Close()

	out := &limitedPrecheckBuffer{limit: maxPrecheckOutputBytes}
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 4096)
		for {
			n, readErr := r.Read(buf)
			if n > 0 {
				_, _ = out.Write(buf[:n])
			}
			if readErr != nil {
				return
			}
		}
	}()

	waitDone := make(chan error, 1)
	go func() {
		waitDone <- cmd.Wait()
	}()

	var waitErr error
	timedOut := false
	canceled := false

	select {
	case waitErr = <-waitDone:
		// Wait briefly for the output reader to observe EOF. If a lingering
		// descendant still holds the write end open, terminate the process
		// group and close the read pipe so we never leak descriptors or
		// background children.
		drainTimer := time.NewTimer(precheckPipeDrainGrace)
		select {
		case <-readDone:
			drainTimer.Stop()
		case <-drainTimer.C:
			killProcessGroup(cmd.Process)
			killTimer := time.NewTimer(precheckKillDrainGrace)
			select {
			case <-readDone:
				killTimer.Stop()
			case <-killTimer.C:
				closeRead()
				<-readDone
			}
		}
	case <-runCtx.Done():
		if errors.Is(runCtx.Err(), context.DeadlineExceeded) {
			timedOut = true
		} else if errors.Is(ctx.Err(), context.Canceled) {
			canceled = true
		}
		killProcessGroup(cmd.Process)
		waitErr = <-waitDone
		drainTimer := time.NewTimer(precheckKillDrainGrace)
		select {
		case <-readDone:
			drainTimer.Stop()
		case <-drainTimer.C:
			closeRead()
			<-readDone
		}
	}

	rawOut := out.Bytes()
	truncated := out.Truncated()
	if timedOut {
		prefix := fmt.Sprintf("precheck timed out after %s", timeout)
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			prefix = "precheck timed out"
		}
		detail := formatPrecheckDetail(prefix, rawOut, truncated)
		return PrecheckResult{
			Passed:   false,
			ExitCode: -1,
			Detail:   detail,
		}, nil
	}
	if canceled {
		return PrecheckResult{
			Passed:   false,
			ExitCode: -1,
			Detail:   "precheck canceled",
		}, ctx.Err()
	}
	if waitErr == nil {
		return PrecheckResult{
			Passed:   true,
			ExitCode: 0,
		}, nil
	}

	exitCode := -1
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		exitCode = exitErr.ExitCode()
	}
	cleaned := sanitizePrecheckDetail(rawOut, false)
	var detail string
	if cleaned != "" || truncated {
		detail = formatPrecheckDetail(fmt.Sprintf("exit %d", exitCode), rawOut, truncated)
	} else if exitCode >= 0 {
		detail = fmt.Sprintf("precheck exited with status %d", exitCode)
	} else {
		detail = sanitizePrecheckDetail([]byte("precheck failed: "+waitErr.Error()), false)
	}
	return PrecheckResult{
		Passed:   false,
		ExitCode: exitCode,
		Detail:   detail,
	}, nil
}

// limitedPrecheckBuffer captures up to limit bytes and discards the rest while
// reporting truncation, keeping memory strictly bounded under noisy output.
type limitedPrecheckBuffer struct {
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *limitedPrecheckBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	remaining := b.limit - b.buf.Len()
	if remaining <= 0 {
		b.truncated = true
		return len(p), nil
	}
	if len(p) > remaining {
		_, _ = b.buf.Write(p[:remaining])
		b.truncated = true
		return len(p), nil
	}
	_, _ = b.buf.Write(p)
	return len(p), nil
}

func (b *limitedPrecheckBuffer) Bytes() []byte {
	return b.buf.Bytes()
}

func (b *limitedPrecheckBuffer) Truncated() bool {
	return b.truncated
}

func formatPrecheckDetail(prefix string, raw []byte, truncated bool) string {
	cleaned := sanitizePrecheckDetail(raw, false)
	if cleaned == "" && !truncated {
		return clampPrecheckDetail(prefix, maxPrecheckOutputBytes)
	}
	head := prefix + ": "
	if cleaned == "" {
		return clampPrecheckDetail(head+strings.TrimSpace(precheckTruncatedTag), maxPrecheckOutputBytes)
	}
	budget := maxPrecheckOutputBytes - len(head)
	if truncated {
		budget -= len(precheckTruncatedTag)
	}
	if budget <= 0 {
		return clampPrecheckDetail(prefix, maxPrecheckOutputBytes)
	}
	body := clampPrecheckDetail(cleaned, budget)
	if truncated {
		return head + body + precheckTruncatedTag
	}
	return head + body
}

func sanitizePrecheckDetail(raw []byte, truncated bool) string {
	if len(raw) == 0 && !truncated {
		return ""
	}
	text := trimIncompleteTrailingUTF8(raw)
	text = strings.ToValidUTF8(text, "")
	text = ansiCSIRe.ReplaceAllString(text, "")

	var b strings.Builder
	b.Grow(len(text))
	lastSpace := true
	for _, r := range text {
		switch {
		case r == '\r' || r == '\n' || r == '\t' || r == ' ':
			if !lastSpace {
				b.WriteByte(' ')
				lastSpace = true
			}
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
			lastSpace = false
		}
	}
	cleaned := strings.TrimSpace(redactRunTextSecrets(b.String()))
	if truncated {
		if cleaned == "" {
			return strings.TrimSpace(precheckTruncatedTag)
		}
		maxBase := maxPrecheckOutputBytes - len(precheckTruncatedTag)
		cleaned = clampPrecheckDetail(cleaned, maxBase) + precheckTruncatedTag
	}
	return clampPrecheckDetail(cleaned, maxPrecheckOutputBytes)
}

func trimIncompleteTrailingUTF8(raw []byte) string {
	end := len(raw)
	for end > 0 && end > len(raw)-utf8.UTFMax && !utf8.Valid(raw[:end]) {
		end--
	}
	return string(raw[:end])
}

func clampPrecheckDetail(text string, maxBytes int) string {
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return strings.TrimSpace(text[:cut])
}

// buildPrecheckProcessVars builds a strictly allowlisted child environment so
// TeamHub secrets, database URLs, and LLM/cloud API keys are never exposed to
// precheck commands, while keeping standard CLI tools (gh, git, curl) usable.
func buildPrecheckProcessVars(hostVars []string) ([]string, string) {
	kept := make(map[string]string, 16)
	var hostPath string
	var homeDir string

	for _, entry := range hostVars {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || key == "" || strings.ContainsRune(key, '\x00') || strings.ContainsRune(val, '\x00') {
			continue
		}
		canonical, allowed := matchAllowedPrecheckKey(key)
		if !allowed {
			if _, isProxy := precheckProxyKeys[key]; isProxy {
				if isSafeProxyURL(val) {
					kept[key] = val
				}
				continue
			}
			if _, isNoProxy := precheckNoProxyKeys[key]; isNoProxy {
				kept[key] = val
			}
			continue
		}
		if canonical == "PATH" {
			hostPath = val
			continue
		}
		kept[canonical] = val
		if isPrecheckHomeKey(canonical) && val != "" {
			homeDir = val
		}
	}

	if normalizedPath := normalizePrecheckPath(hostPath); normalizedPath != "" {
		kept["PATH"] = normalizedPath
	}
	applyHardenedGitPrecheckEnv(kept)

	keys := make([]string, 0, len(kept))
	for k := range kept {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	result := make([]string, 0, len(keys))
	for _, k := range keys {
		result = append(result, k+"="+kept[k])
	}
	return result, resolvePrecheckWorkDir(homeDir)
}

func isSafeProxyURL(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || strings.Contains(trimmed, "@") {
		return false
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return false
	}
	return parsed.User == nil
}

func resolvePrecheckWorkDir(homeDir string) string {
	if homeDir != "" {
		if info, err := os.Stat(homeDir); err == nil && info.IsDir() {
			return homeDir
		}
	}
	tmp := os.TempDir()
	if info, err := os.Stat(tmp); err == nil && info.IsDir() {
		return tmp
	}
	return ""
}
