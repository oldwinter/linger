package multimodal

import (
	"bytes"
	"context"
	"io"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

func (m *Manager) beginSyncCall(ctx context.Context, timeout time.Duration) (context.Context, func(), error) {
	if m == nil {
		return nil, nil, &ManagerActionError{
			Code:    "MANAGER_UNAVAILABLE",
			Message: "Multimodal package manager is not configured on this computer.",
		}
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, nil, errManagerClosed()
	}
	m.syncInFlight++
	closeCh := m.closeCh
	m.mu.Unlock()

	var (
		callCtx context.Context
		cancel  context.CancelFunc
	)
	if timeout > 0 {
		callCtx, cancel = context.WithTimeout(ctx, timeout)
	} else {
		callCtx, cancel = context.WithCancel(ctx)
	}
	stopWatch := make(chan struct{})
	go func() {
		select {
		case <-closeCh:
			cancel()
		case <-callCtx.Done():
		case <-stopWatch:
		}
	}()

	var once sync.Once
	release := func() {
		once.Do(func() {
			close(stopWatch)
			cancel()
			m.mu.Lock()
			m.syncInFlight--
			if m.syncInFlight == 0 && m.syncZeroCh != nil {
				close(m.syncZeroCh)
				m.syncZeroCh = nil
			}
			m.mu.Unlock()
		})
	}
	return callCtx, release, nil
}

func (m *Manager) waitSyncInFlightBounded(budget time.Duration) {
	m.mu.Lock()
	if m.syncInFlight == 0 {
		m.mu.Unlock()
		return
	}
	if m.syncZeroCh == nil {
		m.syncZeroCh = make(chan struct{})
	}
	waitCh := m.syncZeroCh
	m.mu.Unlock()
	m.waitChannelBounded(waitCh, budget)
}

type syncDetachableWriter struct {
	mu       sync.Mutex
	dst      io.Writer
	detached bool
}

func (w *syncDetachableWriter) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.detached || w.dst == nil {
		return len(p), nil
	}
	return w.dst.Write(p)
}

func (w *syncDetachableWriter) detach() {
	w.mu.Lock()
	w.detached = true
	w.dst = nil
	w.mu.Unlock()
}

type syncCommandResult struct {
	stdout    []byte
	stderr    string
	truncated bool
	runErr    error
}

func (m *Manager) runManagedSyncCommand(
	ctx context.Context,
	timeout time.Duration,
	args []string,
) (syncCommandResult, error) {
	callCtx, release, err := m.beginSyncCall(ctx, timeout)
	if err != nil {
		return syncCommandResult{}, err
	}
	defer release()

	cmd, buildErr := m.buildCommand(callCtx, args)
	if buildErr != nil {
		return syncCommandResult{}, buildErr
	}
	var stdout bytes.Buffer
	stdoutWriter := &limitedWriter{buf: &stdout, limit: maxManagerStdoutBytes}
	var stderr boundedOutputBuffer
	stderr.limit = maxCapturedCLIOutputBytes
	safeStdout := &syncDetachableWriter{dst: stdoutWriter}
	safeStderr := &syncDetachableWriter{dst: &stderr}
	cmd.Stdout = safeStdout
	cmd.Stderr = safeStderr

	if startErr := process.Start(cmd); startErr != nil {
		if m.isClosed() {
			return syncCommandResult{}, errManagerClosed()
		}
		return syncCommandResult{runErr: startErr}, nil
	}

	var waitErr error
	waitDone := make(chan struct{})
	go func() {
		waitErr = process.Wait(cmd)
		close(waitDone)
	}()

	var runErr error
	select {
	case <-waitDone:
		runErr = waitErr
		safeStdout.detach()
		safeStderr.detach()
		process.Release(cmd)
	case <-callCtx.Done():
		_ = process.Signal(cmd, syscall.SIGTERM)
		exited := false
		select {
		case <-waitDone:
			exited = true
		case <-time.After(200 * time.Millisecond):
		}
		if !exited {
			_ = process.Signal(cmd, syscall.SIGKILL)
			_ = process.ReapLaunchLineage(cmd, defaultManagerPostKillWaitBudget)
			select {
			case <-waitDone:
				exited = true
			case <-time.After(defaultManagerPostKillWaitBudget):
			}
		}
		safeStdout.detach()
		safeStderr.detach()
		if exited {
			_ = process.ReapLaunchLineage(cmd, 500*time.Millisecond)
			_ = process.WaitEmpty(cmd, 500*time.Millisecond)
			process.Release(cmd)
		} else {
			go func() {
				<-waitDone
				_ = process.ReapLaunchLineage(cmd, defaultManagerPostKillWaitBudget)
				_ = process.WaitEmpty(cmd, defaultManagerPostKillWaitBudget)
				process.Release(cmd)
			}()
		}
		if m.isClosed() {
			return syncCommandResult{}, errManagerClosed()
		}
		runErr = callCtx.Err()
	}

	if runErr != nil && m.isClosed() {
		return syncCommandResult{}, errManagerClosed()
	}
	return syncCommandResult{
		stdout:    bytes.TrimSpace(stdout.Bytes()),
		stderr:    stderr.String(),
		truncated: stdoutWriter.truncated,
		runErr:    runErr,
	}, nil
}
