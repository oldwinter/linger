package native

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/google/uuid"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

const (
	acpTermWait  = time.Second
	acpGroupWait = 3 * time.Second
	acpPipeDrain = time.Second

	antigravityTermWait  = acpTermWait
	antigravityGroupWait = acpGroupWait
	antigravityPipeDrain = acpPipeDrain
)

var (
	acpExitWait         = 3 * time.Second
	antigravityExitWait = 3 * time.Second
)

var (
	errACPProcessBusy         = errors.New("ACP process is not idle")
	errAntigravityProcessBusy = errACPProcessBusy
)

type acpFrameHandler interface {
	handle(acpFrame)
}

// acpTreeCheck replaces the process-tree emptiness check in tests.
var acpTreeCheck atomic.Pointer[func(*exec.Cmd, time.Duration) bool]

func acpTreeGone(cmd *exec.Cmd, budget time.Duration) bool {
	if check := acpTreeCheck.Load(); check != nil {
		return (*check)(cmd, budget)
	}
	return process.WaitEmpty(cmd, budget)
}

func antigravityTreeGone(cmd *exec.Cmd, budget time.Duration) bool {
	return acpTreeGone(cmd, budget)
}

// acpProcess is one ACP child process and its JSON-RPC stdio connection.
// Stderr is drained into a bounded tail buffer so diagnostics survive early
// exits without blocking the child or leaking onto the protocol pipe.
type acpProcess struct {
	res        residency
	cmd        *exec.Cmd
	pid        int
	stdin      *os.File
	stdout     *os.File
	stderrRead *os.File
	stderr     *errorTail
	stderrDone chan struct{}
	pipeReader *acpPipeReader
	conn       *acpConn
	exited     chan struct{}
	waitErr    error
	signaled   atomic.Bool
	// cancel ends the process context, which outlives every caller.
	cancel      context.CancelFunc
	caps        acpCapabilities
	shape       *acpShape
	agyShape    *antigravityShape
	runtimeHome string
	lineageOpID string
	workDir     string
	front       *mcpFront
	hookEP      acpHooks
	hookID      string
	storeRoot   string
	releaseTemp func() error
	releaseOnce sync.Once
	fixedHandle func(acpFrame)

	mu                sync.Mutex
	turn              acpFrameHandler
	sessionID         string
	sessionConfig     acpSession
	sessionMCPServers []any
	transcriptPath    string
	systemPromptHash  string
	defaultModel      string
	defaultEffort     string
	offeredModels     []string
	offeredModelPairs []string
	effort            antigravityEffortSelector
	appliedModel      string
	appliedEffort     string
	explicitModelSet  bool
	explicitEffortSet bool
}

// startACP launches an Antigravity `agy acp` process with extraArgs.
func startACP(inv Invocation, dir string, logger *slog.Logger, handle func(acpFrame), extraArgs ...string) (*acpProcess, error) {
	return startACPProcess(inv, append([]string{"acp"}, extraArgs...), dir, "antigravity", "Antigravity", antigravityHookProcessEnv, logger, handle)
}

// startACPProcess launches an ACP server process with exact argv args in dir.
// When handle is non-nil it receives every notification and agent request;
// otherwise frames dispatch to the currently bound turn.
func startACPProcess(
	inv Invocation,
	args []string,
	dir string,
	providerID string,
	displayName string,
	hookProcessEnv string,
	logger *slog.Logger,
	handle func(acpFrame),
) (*acpProcess, error) {
	if strings.TrimSpace(providerID) == "" {
		providerID = "acp"
	}
	if strings.TrimSpace(displayName) == "" {
		displayName = "ACP"
	}
	stdinRead, stdinWrite, err := os.Pipe()
	if err != nil {
		return nil, err
	}
	stdoutRead, stdoutWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		return nil, err
	}
	stderrRead, stderrWrite, err := os.Pipe()
	if err != nil {
		_ = stdinRead.Close()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		_ = stdoutWrite.Close()
		return nil, err
	}
	procCtx, cancel := context.WithCancel(context.Background())
	cmd := ownedCommand(procCtx, inv, args...)
	cmd.Dir = dir
	hookID := ""
	if hookProcessEnv != "" {
		// Native subagents inherit the process environment but have separate conversation IDs.
		hookID = uuid.NewString()
		cmd.Env = append(cmd.Environ(), hookProcessEnv+"="+hookID)
	}
	cmd.WaitDelay = acpPipeDrain
	cmd.Stdin, cmd.Stdout, cmd.Stderr = stdinRead, stdoutWrite, stderrWrite
	startErr := process.Start(cmd)
	_ = stdinRead.Close()
	_ = stdoutWrite.Close()
	_ = stderrWrite.Close()
	if startErr != nil {
		cancel()
		_ = stdinWrite.Close()
		_ = stdoutRead.Close()
		_ = stderrRead.Close()
		return nil, fmt.Errorf("%s could not be started: %w", displayName, ExplainExecError(startErr))
	}
	if logger != nil {
		logRuntimeLaunch(logger, providerID, "acp", cmd)
	}
	p := &acpProcess{
		cmd:         cmd,
		hookID:      hookID,
		pid:         cmd.Process.Pid,
		stdin:       stdinWrite,
		stdout:      stdoutRead,
		stderrRead:  stderrRead,
		stderr:      newErrorTail(nil, defaultStderrTail),
		stderrDone:  make(chan struct{}),
		pipeReader:  newACPPipeReader(stdoutRead),
		exited:      make(chan struct{}),
		cancel:      cancel,
		lineageOpID: lineageOpIDFromEnvSlice(inv.Env),
		workDir:     dir,
		fixedHandle: handle,
	}
	p.conn = newACPConnWithLabel(stdinWrite, p.handleFrame, displayName, p.abortWrite)
	go func() {
		p.waitErr = process.Wait(cmd)
		close(p.exited)
	}()
	go func() {
		p.conn.serve(p.pipeReader)
		p.pipeReader.markClosed()
	}()
	go func() {
		defer close(p.stderrDone)
		_, _ = io.Copy(p.stderr, p.stderrRead)
		_ = p.stderrRead.Close()
	}()
	return p, nil
}

func (p *acpProcess) sanitizedStderr() string {
	if p == nil || p.stderr == nil {
		return ""
	}
	return sanitizeAntigravityStderr(p.stderr.Tail())
}

func (p *acpProcess) resetStderr() {
	if p != nil && p.stderr != nil {
		p.stderr.Reset()
	}
}

func (p *acpProcess) drainStdout(ctx context.Context) {
	if p == nil || p.pipeReader == nil {
		return
	}
	p.pipeReader.Drain(ctx)
}

func (p *acpProcess) handleFrame(frame acpFrame) {
	if p.fixedHandle != nil {
		p.fixedHandle(frame)
		return
	}
	p.mu.Lock()
	turn := p.turn
	p.mu.Unlock()
	if turn != nil {
		turn.handle(frame)
		return
	}
	if len(frame.ID) > 0 {
		_ = p.conn.respondError(frame.ID, -32601, "no active turn")
	}
}

func (p *acpProcess) bind(t acpFrameHandler) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.turn != nil || p.res.isStopping() {
		return errACPProcessBusy
	}
	p.turn = t
	return nil
}

func (p *acpProcess) unbind(t acpFrameHandler) {
	p.mu.Lock()
	if p.turn == t {
		p.turn = nil
	}
	p.mu.Unlock()
}

func (p *acpProcess) residency() *residency { return &p.res }
func (p *acpProcess) residentPID() int      { return p.pid }

func (p *acpProcess) residentAttrs() []any {
	p.mu.Lock()
	session := p.sessionID
	p.mu.Unlock()
	return []any{"pid", p.pid, "session_id", session}
}

// Unblock the pipe immediately. The resident table still owns tree cleanup.
func (p *acpProcess) abortWrite() {
	p.res.stopping.Store(true)
	p.cancel()
	_ = p.stdin.Close()
}

func (p *acpProcess) alive() bool {
	return !p.res.isStopping() && !acpDone(p.conn.closed) && !acpDone(p.exited)
}

func acpDone(ch <-chan struct{}) bool {
	select {
	case <-ch:
		return true
	default:
		return false
	}
}

// stop is the table-serialized stop of the whole process tree.
func (p *acpProcess) stop() bool {
	return p.res.stop(p.stopTree)
}

// stopTree closes stdin and escalates until the process tree is gone. A
// confirmed exit releases everything the process owns; otherwise only the
// resident front closes so survivors cannot reach a finished Run's endpoints.
func (p *acpProcess) stopTree() bool {
	go func() { _ = p.stdin.Close() }()
	// During daemon shutdown, skip the 3s stdin-EOF wait and send SIGTERM
	// directly so shutdown completes inside the Desktop stop grace window.
	exited := false
	if !isFastShutdown() {
		exitWait := acpExitWait
		if antigravityExitWait < exitWait {
			exitWait = antigravityExitWait
		}
		exited = acpWait(p.exited, exitWait)
	}
	if !exited {
		p.signaled.Store(true)
		_ = process.Signal(p.cmd, syscall.SIGTERM)
		if !acpWait(p.exited, acpTermWait) {
			_ = process.Signal(p.cmd, syscall.SIGKILL)
			go func() { _ = p.stdout.Close() }()
			<-p.exited
		}
	}
	if !acpTreeGone(p.cmd, 100*time.Millisecond) {
		p.signaled.Store(true)
		_ = process.Signal(p.cmd, syscall.SIGKILL)
	}
	confirmed := acpTreeGone(p.cmd, acpGroupWait)
	if p.lineageOpID != "" {
		_ = process.ReapOperationLineage(p.lineageOpID, p.workDir)
	}
	if !acpWait(p.conn.closed, acpPipeDrain) {
		go func() { _ = p.stdout.Close() }()
	}
	if p.stderrDone != nil && !acpWait(p.stderrDone, acpPipeDrain) {
		go func() { _ = p.stderrRead.Close() }()
	}
	if !confirmed {
		p.front.Close()
		return false
	}
	p.release()
	return true
}

func (p *acpProcess) release() {
	p.releaseOnce.Do(func() {
		p.front.Close()
		if p.cancel != nil {
			p.cancel()
		}
		process.Release(p.cmd)
		if p.releaseTemp != nil {
			_ = p.releaseTemp()
		}
	})
}

func acpWait(done <-chan struct{}, budget time.Duration) bool {
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}
