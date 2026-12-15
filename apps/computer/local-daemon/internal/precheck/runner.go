package precheck

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	// DefaultTimeout is the default execution timeout for one Daemon-sandboxed
	// Routine precheck command.
	DefaultTimeout = 15 * time.Second
	// MaxTimeout is the hard upper bound enforced by the Daemon for one Routine
	// precheck command.
	MaxTimeout = 30 * time.Second
	// MaxOutputBytes caps combined stdout/stderr captured across a precheck run.
	MaxOutputBytes = 16 << 10 // 16 KiB
	// MaxDetailBytes caps the single-line failure detail stored on the Routine.
	MaxDetailBytes = 1024

	truncatedTag   = " ... (truncated)"
	pipeDrainGrace = 100 * time.Millisecond
	killDrainGrace = 200 * time.Millisecond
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

// Request describes one read-only Routine precheck execution inside an
// authorized WorkspaceGrant directory.
type Request struct {
	Command       string
	GrantRoot     string
	Timeout       time.Duration
	TeamHubCLIBin string
	// BaseEnv overrides os.Environ for deterministic testing.
	BaseEnv func() []string
}

// Result reports the bounded outcome of running a Routine precheck command.
type Result struct {
	Passed           bool
	ExitCode         int
	Output           string
	Truncated        bool
	Detail           string
	RejectedByPolicy bool
	TimedOut         bool
	DurationMs       uint64
}

// Run validates req.Command against the strict read-only lexical policy and
// WorkspaceGrant confinement, then executes each clause directly without
// invoking a shell.
func Run(ctx context.Context, req Request) (Result, error) {
	startedAt := time.Now()
	durationMs := func() uint64 {
		ms := time.Since(startedAt).Milliseconds()
		if ms < 0 {
			return 0
		}
		return uint64(ms)
	}

	timeout := req.Timeout
	if timeout <= 0 {
		timeout = DefaultTimeout
	}
	if timeout > MaxTimeout {
		timeout = MaxTimeout
	}

	resolvedRoot, rootErr := resolveGrantRoot(req.GrantRoot)
	if rootErr != nil {
		return Result{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           clampString("precheck workspace unavailable: "+rootErr.Error(), MaxDetailBytes),
			DurationMs:       durationMs(),
		}, nil
	}

	clauses, parseErr := ParseAndValidate(req.Command, resolvedRoot)
	if parseErr != nil {
		return Result{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           clampString("precheck rejected by read-only policy: "+parseErr.Error(), MaxDetailBytes),
			DurationMs:       durationMs(),
		}, nil
	}
	if runtimeErr := validatePrecheckRuntimeConstraints(clauses, resolvedRoot); runtimeErr != nil {
		return Result{
			Passed:           false,
			ExitCode:         -1,
			RejectedByPolicy: true,
			Detail:           clampString("precheck rejected by read-only policy: "+runtimeErr.Error(), MaxDetailBytes),
			DurationMs:       durationMs(),
		}, nil
	}

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	baseEnvFn := req.BaseEnv
	if baseEnvFn == nil {
		baseEnvFn = os.Environ
	}
	procEnv := buildProcessEnv(baseEnvFn(), req.TeamHubCLIBin)

	outBuf := &limitedBuffer{limit: MaxOutputBytes}
	lastExitCode := 0

	for _, clause := range clauses {
		switch clause.Op {
		case ChainAnd:
			if lastExitCode != 0 {
				continue
			}
		case ChainOr:
			if lastExitCode == 0 {
				continue
			}
		}

		exitCode, timedOut, canceled, execErr := executeClause(runCtx, ctx, clause, resolvedRoot, procEnv, outBuf)
		if canceled {
			return Result{
				Passed:     false,
				ExitCode:   -1,
				Detail:     "precheck canceled",
				DurationMs: durationMs(),
			}, ctx.Err()
		}
		if timedOut {
			raw := outBuf.Bytes()
			trunc := outBuf.Truncated()
			prefix := fmt.Sprintf("precheck timed out after %s", timeout)
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				prefix = "precheck timed out"
			}
			return Result{
				Passed:     false,
				ExitCode:   -1,
				Output:     sanitizeOutput(raw, trunc),
				Truncated:  trunc,
				Detail:     formatFailureDetail(prefix, raw, trunc),
				TimedOut:   true,
				DurationMs: durationMs(),
			}, nil
		}
		if execErr != nil {
			raw := outBuf.Bytes()
			trunc := outBuf.Truncated()
			return Result{
				Passed:     false,
				ExitCode:   -1,
				Output:     sanitizeOutput(raw, trunc),
				Truncated:  trunc,
				Detail:     formatFailureDetail("precheck failed to execute: "+execErr.Error(), raw, trunc),
				DurationMs: durationMs(),
			}, nil
		}
		lastExitCode = exitCode
	}

	raw := outBuf.Bytes()
	trunc := outBuf.Truncated()
	output := sanitizeOutput(raw, trunc)
	if lastExitCode == 0 {
		return Result{
			Passed:     true,
			ExitCode:   0,
			Output:     output,
			Truncated:  trunc,
			DurationMs: durationMs(),
		}, nil
	}

	cleaned := sanitizeDetailText(raw)
	var detail string
	if cleaned != "" || trunc {
		detail = formatFailureDetail(fmt.Sprintf("exit %d", lastExitCode), raw, trunc)
	} else {
		detail = fmt.Sprintf("precheck exited with status %d", lastExitCode)
	}
	return Result{
		Passed:     false,
		ExitCode:   lastExitCode,
		Output:     output,
		Truncated:  trunc,
		Detail:     detail,
		DurationMs: durationMs(),
	}, nil
}

func executeClause(
	runCtx, parentCtx context.Context,
	clause Clause,
	workDir string,
	procEnv []string,
	outBuf *limitedBuffer,
) (exitCode int, timedOut, canceled bool, execErr error) {
	if runCtx.Err() != nil {
		if errors.Is(parentCtx.Err(), context.Canceled) {
			return -1, false, true, nil
		}
		return -1, true, false, nil
	}

	switch clause.Program {
	case "true":
		return 0, false, false, nil
	case "false":
		return 1, false, false, nil
	case "test":
		if evalTestExpression(clause.Args, workDir) {
			return 0, false, false, nil
		}
		return 1, false, false, nil
	case "[":
		if evalTestExpression(clause.Args[:len(clause.Args)-1], workDir) {
			return 0, false, false, nil
		}
		return 1, false, false, nil
	}

	r, w, err := os.Pipe()
	if err != nil {
		return -1, false, false, fmt.Errorf("initialize precheck pipe: %w", err)
	}
	var closeReadOnce sync.Once
	closeRead := func() {
		closeReadOnce.Do(func() {
			_ = r.Close()
		})
	}
	defer closeRead()

	cmd := exec.Command(clause.Program, clause.Args...)
	cmd.Dir = workDir
	cmd.Env = procEnv
	cmd.Stdin = nil
	cmd.Stdout = w
	switch clause.Stderr {
	case StderrDiscard:
		cmd.Stderr = io.Discard
	case StderrToStdout, StderrDefault:
		cmd.Stderr = w
	}

	if err := process.Start(cmd); err != nil {
		_ = w.Close()
		return -1, false, false, err
	}
	defer process.Release(cmd)
	_ = w.Close()

	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		buf := make([]byte, 4096)
		for {
			n, readErr := r.Read(buf)
			if n > 0 {
				_, _ = outBuf.Write(buf[:n])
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
	select {
	case waitErr = <-waitDone:
		drainTimer := time.NewTimer(pipeDrainGrace)
		select {
		case <-readDone:
			drainTimer.Stop()
		case <-drainTimer.C:
			_ = process.Signal(cmd, syscall.SIGKILL)
			killTimer := time.NewTimer(killDrainGrace)
			select {
			case <-readDone:
				killTimer.Stop()
			case <-killTimer.C:
				closeRead()
				<-readDone
			}
		}
	case <-runCtx.Done():
		if errors.Is(parentCtx.Err(), context.Canceled) {
			canceled = true
		} else {
			timedOut = true
		}
		_ = process.Signal(cmd, syscall.SIGKILL)
		<-waitDone
		drainTimer := time.NewTimer(killDrainGrace)
		select {
		case <-readDone:
			drainTimer.Stop()
		case <-drainTimer.C:
			closeRead()
			<-readDone
		}
		return -1, timedOut, canceled, nil
	}

	if waitErr == nil {
		return 0, false, false, nil
	}
	var exitErr *exec.ExitError
	if errors.As(waitErr, &exitErr) {
		return exitErr.ExitCode(), false, false, nil
	}
	return -1, false, false, waitErr
}

// evalTestExpression evaluates validated POSIX test / [ expressions directly in
// Go against workDir so behavior is identical on macOS, Linux, and Windows.
func evalTestExpression(args []string, workDir string) bool {
	if len(args) == 0 {
		return false
	}
	negate := false
	if args[0] == "!" {
		negate = true
		args = args[1:]
	}
	result := evalPositiveTestExpression(args, workDir)
	if negate {
		return !result
	}
	return result
}

func evalPositiveTestExpression(args []string, workDir string) bool {
	switch len(args) {
	case 1:
		return args[0] != ""
	case 2:
		op, operand := args[0], args[1]
		switch op {
		case "-n":
			return operand != ""
		case "-z":
			return operand == ""
		}
		target, err := ConfinePath(workDir, operand)
		if err != nil {
			return false
		}
		switch op {
		case "-e":
			_, err := os.Stat(target)
			return err == nil
		case "-f":
			info, err := os.Stat(target)
			return err == nil && info.Mode().IsRegular()
		case "-d":
			info, err := os.Stat(target)
			return err == nil && info.IsDir()
		case "-s":
			info, err := os.Stat(target)
			return err == nil && info.Size() > 0
		case "-r":
			f, err := os.Open(target)
			if err != nil {
				return false
			}
			_ = f.Close()
			return true
		case "-w":
			info, err := os.Stat(target)
			return err == nil && info.Mode().Perm()&0o222 != 0
		case "-x":
			info, err := os.Stat(target)
			return err == nil && info.Mode().Perm()&0o111 != 0
		case "-L", "-h":
			info, err := os.Lstat(target)
			return err == nil && info.Mode()&os.ModeSymlink != 0
		}
	case 3:
		left, op, right := args[0], args[1], args[2]
		switch op {
		case "=", "==":
			return left == right
		case "!=":
			return left != right
		case "-eq", "-ne", "-lt", "-le", "-gt", "-ge":
			l, errL := strconv.ParseInt(left, 10, 64)
			r, errR := strconv.ParseInt(right, 10, 64)
			if errL != nil || errR != nil {
				return false
			}
			switch op {
			case "-eq":
				return l == r
			case "-ne":
				return l != r
			case "-lt":
				return l < r
			case "-le":
				return l <= r
			case "-gt":
				return l > r
			case "-ge":
				return l >= r
			}
		case "-nt", "-ot":
			lt, errL := ConfinePath(workDir, left)
			rt, errR := ConfinePath(workDir, right)
			if errL != nil || errR != nil {
				return false
			}
			li, errL := os.Stat(lt)
			ri, errR := os.Stat(rt)
			if errL != nil || errR != nil {
				return false
			}
			if op == "-nt" {
				return li.ModTime().After(ri.ModTime())
			}
			return li.ModTime().Before(ri.ModTime())
		}
	}
	return false
}

func validatePrecheckRuntimeConstraints(clauses []Clause, resolvedRoot string) error {
	for _, clause := range clauses {
		if clause.Program != "git" {
			continue
		}
		inv, ok, reason := permission.ValidateReadOnlyGitInWorkspace(clause.Args, resolvedRoot)
		if !ok {
			return errors.New(reason)
		}
		if inv.Subcommand != "diff" {
			continue
		}
		targetDir := resolvedRoot
		for _, dir := range inv.GlobalCDirs {
			candidate := dir
			if !filepath.IsAbs(dir) {
				candidate = filepath.Join(targetDir, dir)
			}
			confined, err := ConfinePath(resolvedRoot, candidate)
			if err != nil {
				return fmt.Errorf("git -C path rejected: %w", err)
			}
			targetDir = confined
		}
		if !isInsideGitRepository(targetDir) {
			return errors.New("git diff requires a git repository (implicit --no-index is forbidden)")
		}
	}
	return nil
}

func isInsideGitRepository(dir string) bool {
	cur := filepath.Clean(dir)
	for {
		if _, err := os.Stat(filepath.Join(cur, ".git")); err == nil {
			return true
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			return false
		}
		cur = parent
	}
}

type limitedBuffer struct {
	mu        sync.Mutex
	buf       bytes.Buffer
	limit     int
	truncated bool
}

func (b *limitedBuffer) Write(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	b.mu.Lock()
	defer b.mu.Unlock()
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

func (b *limitedBuffer) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := make([]byte, b.buf.Len())
	copy(out, b.buf.Bytes())
	return out
}

func (b *limitedBuffer) Truncated() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.truncated
}

// sanitizeOutput cleans captured command output while preserving newlines for
// fenced LLM context, strictly bounded to MaxOutputBytes.
func sanitizeOutput(raw []byte, truncated bool) string {
	if len(raw) == 0 {
		return ""
	}
	text := trimIncompleteTrailingUTF8(raw)
	text = strings.ToValidUTF8(text, "")
	text = ansiCSIRe.ReplaceAllString(text, "")
	var b strings.Builder
	b.Grow(len(text))
	for _, r := range text {
		switch {
		case r == '\r':
			continue
		case r == '\n' || r == '\t':
			b.WriteRune(r)
		case unicode.IsControl(r):
			continue
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(b.String())
	if truncated && cleaned != "" {
		maxBase := MaxOutputBytes - len(truncatedTag)
		return clampString(cleaned, maxBase) + truncatedTag
	}
	return clampString(cleaned, MaxOutputBytes)
}

func sanitizeDetailText(raw []byte) string {
	if len(raw) == 0 {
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
	return strings.TrimSpace(b.String())
}

func formatFailureDetail(prefix string, raw []byte, truncated bool) string {
	cleaned := sanitizeDetailText(raw)
	if cleaned == "" && !truncated {
		return clampString(prefix, MaxDetailBytes)
	}
	head := prefix + ": "
	if cleaned == "" {
		return clampString(head+strings.TrimSpace(truncatedTag), MaxDetailBytes)
	}
	budget := MaxDetailBytes - len(head)
	if truncated {
		budget -= len(truncatedTag)
	}
	if budget <= 0 {
		return clampString(prefix, MaxDetailBytes)
	}
	body := clampString(cleaned, budget)
	if truncated {
		return head + body + truncatedTag
	}
	return head + body
}

func trimIncompleteTrailingUTF8(raw []byte) string {
	end := len(raw)
	for end > 0 && end > len(raw)-utf8.UTFMax && !utf8.Valid(raw[:end]) {
		end--
	}
	return string(raw[:end])
}

func clampString(text string, maxBytes int) string {
	if maxBytes <= 0 || len(text) <= maxBytes {
		return text
	}
	cut := maxBytes
	for cut > 0 && !utf8.RuneStart(text[cut]) {
		cut--
	}
	return strings.TrimSpace(text[:cut])
}

func buildProcessEnv(hostVars []string, teamHubCLIBin string) []string {
	kept := make(map[string]string, 16)
	var hostPath string

	for _, entry := range hostVars {
		key, val, ok := strings.Cut(entry, "=")
		if !ok || key == "" || strings.ContainsRune(key, '\x00') || strings.ContainsRune(val, '\x00') {
			continue
		}
		canonical, allowed := matchAllowedEnvKey(key)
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
	}

	if normalizedPath := normalizeEnvPath(hostPath, teamHubCLIBin); normalizedPath != "" {
		kept["PATH"] = normalizedPath
	}
	kept["GIT_TERMINAL_PROMPT"] = "0"

	keys := make([]string, 0, len(kept))
	for k := range kept {
		keys = append(keys, k)
	}
	sort.Strings(keys)

	result := make([]string, 0, len(keys))
	for _, k := range keys {
		result = append(result, k+"="+kept[k])
	}
	return result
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
