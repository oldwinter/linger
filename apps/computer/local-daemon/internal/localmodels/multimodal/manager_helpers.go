package multimodal

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os"
	"os/exec"
	"runtime"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/secguard-go/airgap"
	"github.com/simplexai-labs/linger/secguard-go/networkactivity"
)

const (
	defaultManagerPipeDrainTimeout   = time.Second
	defaultManagerPostKillWaitBudget = 2 * time.Second
	maxManagerAsyncJSONLLineBytes    = 2 << 20

	winErrorAccessDenied     = syscall.Errno(5)
	winErrorSharingViolation = syscall.Errno(32)
)

var windowsStagingCleanupRetryDelays = []time.Duration{
	15 * time.Millisecond,
	30 * time.Millisecond,
	60 * time.Millisecond,
	120 * time.Millisecond,
	200 * time.Millisecond,
}

func isTransientWindowsFSErrorForOS(goos string, err error) bool {
	if goos != "windows" || err == nil {
		return false
	}
	var errno syscall.Errno
	if errors.As(err, &errno) {
		return errno == winErrorAccessDenied || errno == winErrorSharingViolation
	}
	return false
}

func removeAllWithRetry(
	path string,
	removeFn func(string) error,
	isRetryable func(error) bool,
	delays []time.Duration,
	sleepFn func(time.Duration),
) error {
	for attempt := 0; ; attempt++ {
		err := removeFn(path)
		if err == nil {
			return nil
		}
		if !isRetryable(err) || attempt >= len(delays) {
			return err
		}
		sleepFn(delays[attempt])
	}
}

func removeAllWithPlatformRetry(path string) error {
	return removeAllWithRetry(
		path,
		os.RemoveAll,
		func(err error) bool {
			return isTransientWindowsFSErrorForOS(runtime.GOOS, err)
		},
		windowsStagingCleanupRetryDelays,
		time.Sleep,
	)
}

func errManagerClosed() *ManagerActionError {
	return &ManagerActionError{
		Code:    "MANAGER_CLOSED",
		Message: "Multimodal manager is shutting down.",
	}
}

func (m *Manager) isClosed() bool {
	if m == nil {
		return true
	}
	m.mu.Lock()
	closed := m.closed
	m.mu.Unlock()
	return closed
}

func (j *activeChildJob) signalGroup(sig syscall.Signal) {
	if j == nil {
		return
	}
	j.reapMu.Lock()
	if j.released || j.cmd == nil {
		j.reapMu.Unlock()
		return
	}
	cmd := j.cmd
	canRawGroup := !j.waitEntered
	if canRawGroup {
		_ = signalMultimodalGroup(cmd, sig)
	}
	j.reapMu.Unlock()

	_ = process.Signal(cmd, sig)
	if sig == syscall.SIGKILL {
		_ = process.ReapLaunchLineage(cmd, 500*time.Millisecond)
	}
}

func (j *activeChildJob) enterWait(forceKillBeforeWait bool) {
	if j == nil {
		return
	}
	j.reapMu.Lock()
	if !j.waitEntered && forceKillBeforeWait && j.cmd != nil {
		_ = signalMultimodalGroup(j.cmd, syscall.SIGKILL)
	}
	j.waitEntered = true
	cmd := j.cmd
	j.reapMu.Unlock()

	if forceKillBeforeWait && cmd != nil {
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = process.ReapLaunchLineage(cmd, 500*time.Millisecond)
	}
}

func (j *activeChildJob) finishWaitAndReap(forceKill bool) {
	if j == nil {
		return
	}
	j.reapMu.Lock()
	cmd := j.cmd
	j.released = true
	j.reapMu.Unlock()
	if cmd == nil {
		return
	}
	if forceKill {
		_ = process.Signal(cmd, syscall.SIGKILL)
	}
	_ = process.ReapLaunchLineage(cmd, defaultManagerPostKillWaitBudget)
	_ = process.WaitEmpty(cmd, defaultManagerPostKillWaitBudget)
	process.Release(cmd)
}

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

func (m *Manager) killRemainingActiveJobs() {
	m.mu.Lock()
	remaining := make([]*activeChildJob, 0, len(m.activeJobs))
	for job := range m.activeJobs {
		remaining = append(remaining, job)
	}
	m.mu.Unlock()
	for _, job := range remaining {
		job.signalGroup(syscall.SIGKILL)
	}
}

func (m *Manager) waitChannelBounded(ch <-chan struct{}, budget time.Duration) {
	if budget <= 0 {
		return
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	select {
	case <-ch:
	case <-timer.C:
	}
}

func (m *Manager) acquireCustomRegistrySlot(ctx context.Context) (func(), error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if m.isClosed() {
		return nil, errManagerClosed()
	}
	select {
	case m.customSem <- struct{}{}:
		if m.isClosed() {
			<-m.customSem
			return nil, errManagerClosed()
		}
		var once sync.Once
		return func() {
			once.Do(func() { <-m.customSem })
		}, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	case <-m.closeCh:
		return nil, errManagerClosed()
	}
}

func (m *Manager) hasInFlightTarget(targetKey string) bool {
	if m == nil || targetKey == "" {
		return false
	}
	m.mu.Lock()
	_, exists := m.inFlightTargets[targetKey]
	m.mu.Unlock()
	return exists
}

func (m *Manager) abortAsyncJobAndWait(job *activeChildJob) {
	if job == nil {
		return
	}
	job.ctxCancelled.Store(true)
	job.signalGroup(syscall.SIGTERM)
	select {
	case <-job.done:
		return
	case <-time.After(200 * time.Millisecond):
	}
	job.signalGroup(syscall.SIGKILL)
	m.waitChannelBounded(job.done, defaultManagerPostKillWaitBudget)
}

func (m *Manager) abortTargetJobAndWait(targetKey string) bool {
	if m == nil || targetKey == "" {
		return false
	}
	m.mu.Lock()
	job := m.inFlightTargets[targetKey]
	m.mu.Unlock()
	if job == nil {
		return false
	}
	m.abortAsyncJobAndWait(job)
	return true
}

func (m *Manager) unregisterJob(job *activeChildJob) (func(ManagerActionRequest, error), bool) {
	m.mu.Lock()
	delete(m.activeJobs, job)
	if job.targetKey != "" && m.inFlightTargets[job.targetKey] == job {
		delete(m.inFlightTargets, job.targetKey)
	}
	onSettled := m.onAsyncActionSettled
	closed := m.closed
	m.mu.Unlock()
	return onSettled, closed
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

type asyncFirstAck struct {
	event    string
	targetID string
	code     string
	message  string
	eof      bool
}

func (m *Manager) watchAsyncJobStream(
	job *activeChildJob,
	cmd *exec.Cmd,
	stdoutPipe io.ReadCloser,
	initialTargetID string,
	ackCh chan<- asyncFirstAck,
	cleanStaging func(targetID, jobID string),
	logEvent string,
) {
	var settledErr error
	resolvedTargetID := initialTargetID
	defer func() {
		onSettled, closed := m.unregisterJob(job)
		close(job.done)
		if onSettled != nil && !closed && !job.ctxCancelled.Load() {
			onSettled(job.req, settledErr)
		}
	}()

	reader := bufio.NewReaderSize(stdoutPipe, 8192)
	sentAck := false
	recordedTransfers := false
	var (
		lastDoneBytes int64
		errorCode     string
		errorMessage  string
	)
	for {
		line, oversized, readErr := readBoundedJSONLLine(reader, maxManagerAsyncJSONLLineBytes)
		if !oversized && len(line) > 0 {
			var ev struct {
				Event            string   `json:"event"`
				TargetID         string   `json:"target_id"`
				Code             string   `json:"code"`
				Message          string   `json:"message"`
				SourceHost       string   `json:"source_host"`
				SourceHosts      []string `json:"source_hosts"`
				TransferredBytes int64    `json:"transferred_bytes"`
				DoneBytes        int64    `json:"done_bytes"`
				Estimated        bool     `json:"estimated"`
				Transfers        []struct {
					Host          string `json:"host"`
					BytesReceived int64  `json:"bytes_received"`
					Status        string `json:"status"`
					Estimated     bool   `json:"estimated"`
				} `json:"transfers"`
			}
			if jsonErr := json.Unmarshal(line, &ev); jsonErr == nil {
				if tid := strings.TrimSpace(ev.TargetID); tid != "" {
					resolvedTargetID = tid
				}
				if ev.Event == "error" && strings.TrimSpace(ev.Code) != "" {
					errorCode = strings.TrimSpace(ev.Code)
					errorMessage = strings.TrimSpace(ev.Message)
				}
				if ev.Event == "progress" && ev.DoneBytes > lastDoneBytes {
					lastDoneBytes = ev.DoneBytes
					job.lastDoneBytes.Store(ev.DoneBytes)
				}
				if !sentAck && ev.Event != "transfer_summary" {
					sentAck = true
					ackCh <- asyncFirstAck{
						event:    ev.Event,
						targetID: resolvedTargetID,
						code:     ev.Code,
						message:  ev.Message,
					}
				}
				if len(ev.Transfers) > 0 && !recordedTransfers {
					recordedTransfers = true
					for _, tr := range ev.Transfers {
						host := strings.TrimSpace(tr.Host)
						if host == "" {
							host = job.host
						}
						state := strings.ToLower(strings.TrimSpace(tr.Status))
						switch state {
						case "complete", "failed", "cancelled", "partial":
						case "aborted":
							state = "cancelled"
						default:
							if ev.Event == "result" {
								state = "complete"
							} else {
								state = "failed"
							}
						}
						if (job.airgapKilled.Load() || job.ctxCancelled.Load()) && state == "failed" {
							state = "cancelled"
						}
						m.activityLedger().RecordTransfer(
							networkactivity.Scope{},
							networkactivity.SourceModel,
							job.kind,
							host,
							0,
							max(tr.BytesReceived, 0),
							tr.Estimated,
							state,
						)
					}
				} else if ev.Event == "result" && !recordedTransfers && (ev.TransferredBytes > 0 || strings.TrimSpace(ev.SourceHost) != "") {
					recordedTransfers = true
					host := strings.TrimSpace(ev.SourceHost)
					if host == "" && len(ev.SourceHosts) > 0 {
						host = strings.TrimSpace(ev.SourceHosts[0])
					}
					if host == "" {
						host = job.host
					}
					m.activityLedger().RecordTransfer(
						networkactivity.Scope{},
						networkactivity.SourceModel,
						job.kind,
						host,
						0,
						max(ev.TransferredBytes, 0),
						ev.Estimated,
						"complete",
					)
				}
			}
		}
		if readErr != nil {
			break
		}
	}
	if !sentAck {
		ackCh <- asyncFirstAck{eof: true, targetID: resolvedTargetID}
	}
	_, _ = io.Copy(io.Discard, reader)

	aborted := job.airgapKilled.Load() || job.ctxCancelled.Load() || m.isClosed()
	job.enterWait(aborted)
	waitErr := process.Wait(cmd)
	aborted = aborted || job.airgapKilled.Load() || job.ctxCancelled.Load() || m.isClosed()
	job.finishWaitAndReap(aborted || waitErr != nil)

	if errorCode != "JOB_RUNNING" && (aborted || waitErr != nil) && cleanStaging != nil {
		cleanStaging(resolvedTargetID, job.jobID)
	}
	if !recordedTransfers && lastDoneBytes > 0 {
		state := "failed"
		if job.airgapKilled.Load() || job.ctxCancelled.Load() {
			state = "cancelled"
		} else if waitErr == nil && errorCode == "" {
			state = "complete"
		}
		m.activityLedger().RecordTransfer(
			networkactivity.Scope{},
			networkactivity.SourceModel,
			job.kind,
			job.host,
			0,
			lastDoneBytes,
			true,
			state,
		)
	}
	switch {
	case errorCode != "":
		settledErr = &ManagerActionError{Code: errorCode, Message: errorMessage}
	case job.airgapKilled.Load():
		settledErr = &ManagerActionError{
			Code:    airgap.ErrorCodeBlocked,
			Message: "Air-Gapped Mode was enabled while downloading; transfer aborted.",
		}
	case waitErr != nil:
		settledErr = waitErr
		slog.Debug(logEvent, "target_type", job.req.TargetType, "target_id", job.req.TargetID, "action", job.req.Action, "error", waitErr)
	}
}
