package dshplugins

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	defaultStdoutProbeTimeout = 20 * time.Second
	probeShutdownDrainTimeout = 5 * time.Second
	probeCleanupWaitTimeout   = 1 * time.Second
	maxProbeLineBytes         = 1024 * 1024
	maxProbeSampleRunes       = 160
	expectedACPProtocolVer    = 1
)

var errProbeLineTooLong = errors.New("output frame exceeded maximum probe size")

func readBoundedProbeLine(r *bufio.Reader, limit int) (string, error) {
	var buf []byte
	for {
		frag, err := r.ReadSlice('\n')
		if len(buf)+len(frag) > limit {
			return "", errProbeLineTooLong
		}
		buf = append(buf, frag...)
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if err != nil {
			return string(buf), err
		}
		return string(buf), nil
	}
}

// ProbeOptions configures an isolated one-shot ACP stdout purity self-check.
type ProbeOptions struct {
	DSHBinary              string
	DSHVersion             string
	ManagedProfileDir      string
	HostEnv                map[string]string
	TempBase               string
	Timeout                time.Duration
	RequireBridgeHandshake bool
	Now                    func() time.Time
}

type probeBridgeReadyParams struct {
	Package              string `json:"package"`
	BridgeVersion        string `json:"bridgeVersion"`
	ProtocolVersion      int    `json:"protocolVersion"`
	ReadOnlySweep        bool   `json:"readOnlySweep"`
	PreExecuteRegistered bool   `json:"preExecuteRegistered"`
	ToolsGuardRegistered bool   `json:"toolsGuardRegistered"`
	Nonce                string `json:"nonce"`
	Error                string `json:"error,omitempty"`
}

// ProbeProfileStdoutPurity launches a one-shot isolated DeepSeek Harness ACP
// process against a staged candidate `linger-acp` profile and strictly verifies:
//  1. Candidate mirroring (manifests, credentials, bridge module, node_modules link)
//     succeeds without silent errors;
//  2. `initialize` succeeds and returns protocolVersion == 1;
//  3. `session/new` succeeds and returns a non-empty sessionId;
//  4. Every single stdout line before AND after shutdown (until EOF) is a valid
//     non-empty JSON-RPC 2.0 ACP frame (zero stray logs, blank lines, or read errors);
//  5. The subprocess exits cleanly with exit code 0 (never force-killed or non-zero);
//  6. Captures any live `lingerx/bridge_ready` handshake frame with matching
//     cryptographic nonce to record real read-only bridge readiness.
func ProbeProfileStdoutPurity(ctx context.Context, opts ProbeOptions) ProbeResult {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	started := nowFn()
	checkedAt := started.UTC().Format(time.RFC3339)

	binPath := strings.TrimSpace(opts.DSHBinary)
	revokeBridgeReadiness := func(reason string) {
		if binPath == "" {
			return
		}
		localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
			BinaryPath:    binPath,
			DSHVersion:    strings.TrimSpace(opts.DSHVersion),
			Verified:      false,
			FailureReason: reason,
			VerifiedAt:    checkedAt,
		})
	}
	failResult := func(reasonCode, diag, sample string) ProbeResult {
		revokeBridgeReadiness(reasonCode)
		return ProbeResult{
			Passed:               false,
			DurationMS:           time.Since(started).Milliseconds(),
			ReasonCode:           reasonCode,
			Diagnostic:           diag,
			PollutedStdoutSample: sample,
			CheckedAt:            checkedAt,
		}
	}

	if binPath == "" {
		return failResult(RollbackReasonStageFailed, "DeepSeek Harness is not installed on this computer.", "")
	}

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultStdoutProbeTimeout
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	tmpDir, releaseRoot, err := localworkspace.PrivateTempRoot(opts.TempBase, "linger-dsh-ext-probe-*")
	if err != nil {
		return failResult(RollbackReasonStageFailed, "Could not prepare an isolated verification workspace.", "")
	}
	defer func() { _ = releaseRoot() }()

	probeHome := filepath.Join(tmpDir, "dsh-home")
	probeProfileDir := filepath.Join(probeHome, "profiles", ManagedProfileName)
	probeSessions := filepath.Join(tmpDir, "sessions")
	probeWorkspace := filepath.Join(tmpDir, "workspace")
	for _, dir := range []string{probeHome, probeProfileDir, probeSessions, probeWorkspace} {
		if mkErr := privatefs.EnsureDir(dir); mkErr != nil {
			return failResult(RollbackReasonStageFailed, "Could not initialize isolated verification directories.", "")
		}
	}

	// Strictly mirror candidate linger-acp profile files into the ephemeral probe home.
	// Any copy or symlink failure aborts verification immediately.
	if err := mirrorManagedProfileForProbe(opts.ManagedProfileDir, probeProfileDir); err != nil {
		return failResult(RollbackReasonStageFailed, "Could not stage managed extension configuration for verification.", "")
	}

	// Copy optional host credentials read-only so auth state matches runtime
	// without ever writing to the user's real ~/.dsh.
	hostHome := lookupEnvCaseInsensitive(opts.HostEnv, "HOME")
	if hostHome == "" {
		hostHome = lookupEnvCaseInsensitive(opts.HostEnv, "USERPROFILE")
	}
	if hostDSHHome := localworkspace.ResolveHostDSHHome(opts.HostEnv, hostHome); hostDSHHome != "" {
		credSrc := filepath.Join(hostDSHHome, localworkspace.DSHCredentialsFileName)
		rawCreds, credErr := readBoundedRegularFile(credSrc, 1<<20)
		if credErr != nil && !errors.Is(credErr, os.ErrNotExist) {
			return failResult(RollbackReasonStageFailed, "Could not read local DeepSeek credentials for isolated verification.", "")
		}
		if credErr == nil {
			if wErr := privatefs.WriteFile(filepath.Join(probeHome, localworkspace.DSHCredentialsFileName), rawCreds, false); wErr != nil {
				return failResult(RollbackReasonStageFailed, "Could not stage credentials for isolated verification.", "")
			}
		}
	}

	if !localworkspace.DSHBridgeAvailable() {
		return failResult(RollbackReasonStageFailed, "Embedded assistant bridge module is unavailable.", "")
	}
	if _, brErr := localworkspace.WriteDSHBridgeModule(tmpDir); brErr != nil {
		return failResult(RollbackReasonStageFailed, "Could not stage assistant bridge module for verification.", "")
	}
	bridgeNonce, nonceErr := localworkspace.NewDSHBridgeNonce()
	if nonceErr != nil {
		return failResult(RollbackReasonStageFailed, "Could not generate bridge handshake token for verification.", "")
	}

	patchBytes, err := localworkspace.BuildDSHOverlayPatch(localworkspace.DSHOverlayPatchOptions{
		OuterOSSandboxActive: false,
		ProbeSessionsRoot:    probeSessions,
		BridgeModuleRef:      "./" + localworkspace.DSHBridgeFileName,
		BridgeNonce:          bridgeNonce,
		ReadOnlySweep:        true,
	})
	if err != nil {
		return failResult(RollbackReasonStageFailed, "Could not build verification configuration.", "")
	}
	patchPath := filepath.Join(tmpDir, "probe.patch.json")
	if err := privatefs.WriteFile(patchPath, patchBytes, false); err != nil {
		return failResult(RollbackReasonStageFailed, "Could not write verification configuration.", "")
	}

	probeEnvMap := native.SanitizeDSHEnvironment(opts.HostEnv)
	for k := range probeEnvMap {
		if strings.EqualFold(k, "DSH_HOME") {
			delete(probeEnvMap, k)
		}
	}
	probeEnvMap["DSH_HOME"] = probeHome

	envSlice := make([]string, 0, len(probeEnvMap))
	for k, v := range probeEnvMap {
		envSlice = append(envSlice, k+"="+v)
	}

	cmd := exec.CommandContext(probeCtx, binPath, "--profile", ManagedProfileName, "--patch", patchPath)
	cmd.WaitDelay = 500 * time.Millisecond
	cmd.Cancel = func() error {
		return process.Signal(cmd, syscall.SIGKILL)
	}
	cmd.Dir = probeWorkspace
	cmd.Env = envSlice

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return failResult(RollbackReasonStageFailed, "Could not open input pipe for extension verification.", "")
	}
	// Use an explicit os.Pipe() instead of cmd.StdoutPipe() so process.Wait(cmd)
	// never closes or races with the reader's file descriptor, letting killAndReap
	// ALWAYS perform a bounded Wait() to reap the child without leaking zombies.
	stdoutPipe, stdoutWrite, err := os.Pipe()
	if err != nil {
		return failResult(RollbackReasonStageFailed, "Could not open output pipe for extension verification.", "")
	}
	cmd.Stdout = stdoutWrite
	var stderrBuf bytes.Buffer
	cmd.Stderr = &limitedWriter{w: &stderrBuf, limit: 16 * 1024}

	if err := process.Start(cmd); err != nil {
		_ = stdoutWrite.Close()
		_ = stdoutPipe.Close()
		return failResult(RollbackReasonProcessExitFailed, "Could not launch DeepSeek Harness for extension verification.", "")
	}
	_ = stdoutWrite.Close()
	defer func() { _ = stdoutPipe.Close() }()
	defer process.Release(cmd)

	type lineRead struct {
		line string
		err  error
	}
	lineCh := make(chan lineRead, 64)
	stopReader := make(chan struct{})
	var stopReaderOnce sync.Once
	closeStopReader := func() {
		stopReaderOnce.Do(func() {
			close(stopReader)
		})
	}
	defer closeStopReader()
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		defer close(lineCh)
		sendLine := func(item lineRead) bool {
			select {
			case lineCh <- item:
				return true
			case <-stopReader:
				return false
			}
		}
		reader := bufio.NewReaderSize(stdoutPipe, 64*1024)
		for {
			select {
			case <-stopReader:
				return
			default:
			}
			rawLine, readErr := readBoundedProbeLine(reader, maxProbeLineBytes)
			if errors.Is(readErr, errProbeLineTooLong) {
				sendLine(lineRead{err: errProbeLineTooLong})
				return
			}
			if len(rawLine) > 0 {
				trimmed := strings.TrimRight(rawLine, "\r\n")
				if !sendLine(lineRead{line: trimmed}) {
					return
				}
			}
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) {
					sendLine(lineRead{err: readErr})
				}
				return
			}
		}
	}()

	writeFrame := func(payload map[string]any) error {
		encoded, mErr := json.Marshal(payload)
		if mErr != nil {
			return mErr
		}
		encoded = append(encoded, '\n')
		_, wErr := stdinPipe.Write(encoded)
		return wErr
	}

	// killAndReap cancels the reader goroutine before closing pipes so noisy
	// output backlogs can never deadlock on a blocked channel send, waits
	// boundedly for reader exit, and ALWAYS runs a bounded process.Wait(cmd) so
	// timed-out children are reaped cleanly without leaking zombies.
	killAndReap := func() {
		_ = stdinPipe.Close()
		closeStopReader()
		_ = process.Signal(cmd, syscall.SIGKILL)
		_ = stdoutPipe.Close()

		readerWait := time.NewTimer(probeCleanupWaitTimeout)
		select {
		case <-readerDone:
		case <-readerWait.C:
		}
		readerWait.Stop()

		waitDone := make(chan error, 1)
		go func() {
			waitDone <- process.Wait(cmd)
		}()
		waitTimer := time.NewTimer(probeCleanupWaitTimeout)
		select {
		case <-waitDone:
		case <-waitTimer.C:
			_ = process.Signal(cmd, syscall.SIGKILL)
			graceTimer := time.NewTimer(probeCleanupWaitTimeout)
			select {
			case <-waitDone:
			case <-graceTimer.C:
			}
			graceTimer.Stop()
		}
		waitTimer.Stop()
	}

	var bridgeObserved *probeBridgeReadyParams
	inspectBridgeFrame := func(method string, params json.RawMessage) {
		if method != localworkspace.DSHBridgeReadyMethod {
			return
		}
		var parsed probeBridgeReadyParams
		if json.Unmarshal(params, &parsed) == nil && strings.TrimSpace(parsed.Package) == localworkspace.DSHBridgePackageName {
			bridgeObserved = &parsed
		}
	}

	// finishAfterWriteFailure handles stdin write failures (such as EPIPE when
	// a subprocess writes startup pollution to stdout and exits before
	// initialize or session/new is sent). Drain buffered stdout before reaping
	// so stdout pollution is still surfaced with its redacted sample instead of
	// being masked by a generic write error.
	finishAfterWriteFailure := func(fallbackReason, fallbackDiag string) ProbeResult {
		_ = stdinPipe.Close()
		inspectWriteFailLine := func(item lineRead, open bool) (ProbeResult, bool) {
			if !open {
				killAndReap()
				return failResult(fallbackReason, fallbackDiag, ""), true
			}
			if item.err != nil {
				killAndReap()
				if errors.Is(item.err, errProbeLineTooLong) {
					return failResult(
						RollbackReasonProcessExitFailed,
						"Extension startup self-check failed while reading the assistant output channel; the extension was automatically turned off.",
						"",
					), true
				}
				return failResult(fallbackReason, fallbackDiag, ""), true
			}
			trimmed := strings.TrimSpace(item.line)
			if trimmed == "" {
				killAndReap()
				return failResult(
					RollbackReasonStdoutPolluted,
					"The extension wrote unexpected blank output into the assistant communication channel and was automatically turned off.",
					"<blank line>",
				), true
			}
			var frame struct {
				JSONRPC string `json:"jsonrpc"`
			}
			if json.Unmarshal([]byte(trimmed), &frame) != nil || frame.JSONRPC != "2.0" {
				killAndReap()
				return failResult(
					RollbackReasonStdoutPolluted,
					"The extension wrote unexpected text into the assistant output channel during startup and was automatically turned off so normal conversations stay reliable.",
					sanitizeProbeSample(trimmed),
				), true
			}
			return ProbeResult{}, false
		}

		drainTimer := time.NewTimer(probeCleanupWaitTimeout)
		defer drainTimer.Stop()
		for {
			select {
			case item, open := <-lineCh:
				if res, done := inspectWriteFailLine(item, open); done {
					return res
				}
				continue
			default:
			}
			select {
			case item, open := <-lineCh:
				if res, done := inspectWriteFailLine(item, open); done {
					return res
				}
			case <-drainTimer.C:
				killAndReap()
				return failResult(fallbackReason, fallbackDiag, "")
			case <-probeCtx.Done():
				killAndReap()
				return failResult(fallbackReason, fallbackDiag, "")
			}
		}
	}

	if err := writeFrame(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion":    expectedACPProtocolVer,
			"clientCapabilities": map[string]any{"fs": map[string]any{"readTextFile": false, "writeTextFile": false}, "terminal": false},
			"clientInfo":         map[string]any{"name": "linger-dsh-extension-probe", "version": "1.0.0"},
		},
	}); err != nil {
		return finishAfterWriteFailure(RollbackReasonHandshakeFailed, "Failed to send startup handshake during extension verification.")
	}

	var initOK, sessionOK bool
	var pollutedSample string

	for !sessionOK {
		select {
		case <-probeCtx.Done():
			killAndReap()
			return failResult(
				RollbackReasonProbeTimeout,
				"Extension startup self-check timed out before the assistant became ready; the extension was automatically turned off to protect normal chats.",
				pollutedSample,
			)
		case item, open := <-lineCh:
			if !open {
				killAndReap()
				if pollutedSample != "" {
					return failResult(
						RollbackReasonStdoutPolluted,
						"The extension printed unexpected text into the assistant output channel during startup and was automatically turned off to protect normal chats.",
						pollutedSample,
					)
				}
				return failResult(
					RollbackReasonProcessExitFailed,
					"Extension startup self-check exited before the assistant became ready; the extension was automatically turned off to protect normal chats.",
					"",
				)
			}
			if item.err != nil {
				killAndReap()
				return failResult(
					RollbackReasonProcessExitFailed,
					"Extension startup self-check failed while reading the assistant output channel; the extension was automatically turned off.",
					pollutedSample,
				)
			}
			trimmed := strings.TrimSpace(item.line)
			if trimmed == "" {
				pollutedSample = "<blank line>"
				killAndReap()
				return failResult(
					RollbackReasonStdoutPolluted,
					"The extension wrote unexpected blank output into the assistant communication channel and was automatically turned off.",
					pollutedSample,
				)
			}
			var frame struct {
				JSONRPC string          `json:"jsonrpc"`
				ID      json.RawMessage `json:"id"`
				Method  string          `json:"method"`
				Params  json.RawMessage `json:"params"`
				Result  json.RawMessage `json:"result"`
				Error   *struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if unmarshalErr := json.Unmarshal([]byte(trimmed), &frame); unmarshalErr != nil || frame.JSONRPC != "2.0" {
				pollutedSample = sanitizeProbeSample(trimmed)
				killAndReap()
				return failResult(
					RollbackReasonStdoutPolluted,
					"The extension wrote unexpected text into the assistant output channel during startup and was automatically turned off so normal conversations stay reliable.",
					pollutedSample,
				)
			}

			inspectBridgeFrame(frame.Method, frame.Params)

			idStr := strings.TrimSpace(string(frame.ID))
			if idStr == "1" {
				if frame.Error != nil {
					killAndReap()
					return failResult(
						RollbackReasonHandshakeFailed,
						fmt.Sprintf("Extension startup handshake failed (%s); the extension was automatically turned off.", sanitizeProbeSample(frame.Error.Message)),
						"",
					)
				}
				var initRes struct {
					ProtocolVersion *int `json:"protocolVersion"`
				}
				if len(bytes.TrimSpace(frame.Result)) == 0 ||
					json.Unmarshal(frame.Result, &initRes) != nil ||
					initRes.ProtocolVersion == nil ||
					*initRes.ProtocolVersion != expectedACPProtocolVer {
					killAndReap()
					return failResult(
						RollbackReasonHandshakeFailed,
						"Extension startup handshake returned an invalid or incompatible protocol version; the extension was automatically turned off.",
						"",
					)
				}
				initOK = true
				if err := writeFrame(map[string]any{
					"jsonrpc": "2.0",
					"id":      2,
					"method":  "session/new",
					"params": map[string]any{
						"cwd":        probeWorkspace,
						"mcpServers": []any{},
					},
				}); err != nil {
					return finishAfterWriteFailure(RollbackReasonSessionFailed, "Failed to start a verification session after extension change.")
				}
			} else if idStr == "2" {
				if frame.Error != nil {
					killAndReap()
					return failResult(
						RollbackReasonSessionFailed,
						fmt.Sprintf("Extension session check failed (%s); the extension was automatically turned off.", sanitizeProbeSample(frame.Error.Message)),
						"",
					)
				}
				var sessRes struct {
					SessionID string `json:"sessionId"`
				}
				if err := json.Unmarshal(frame.Result, &sessRes); err != nil || strings.TrimSpace(sessRes.SessionID) == "" {
					killAndReap()
					return failResult(
						RollbackReasonSessionFailed,
						"Extension verification session returned an invalid identifier; the extension was automatically turned off.",
						"",
					)
				}
				sessionOK = true
			}
		}
	}

	// Close stdin to signal graceful shutdown, drain ALL remaining stdout lines
	// strictly until EOF (bounded by drainTimer and probeCtx, never ranging a
	// nil channel), and ONLY AFTER stdoutPipe hits EOF call cmd.Wait() to verify
	// a clean zero exit status.
	_ = stdinPipe.Close()

	drainTimer := time.NewTimer(probeShutdownDrainTimeout)
	defer drainTimer.Stop()

	var (
		forceKilled bool
		drainErr    *ProbeResult
		eofReached  bool
	)

	for !eofReached {
		select {
		case item, open := <-lineCh:
			if !open {
				eofReached = true
				continue
			}
			if drainErr != nil {
				continue
			}
			if item.err != nil {
				r := failResult(
					RollbackReasonProcessExitFailed,
					"Extension startup self-check failed while reading shutdown output; the extension was automatically turned off.",
					"",
				)
				drainErr = &r
				continue
			}
			trimmed := strings.TrimSpace(item.line)
			if trimmed == "" {
				r := failResult(
					RollbackReasonStdoutPolluted,
					"The extension wrote unexpected blank output during shutdown and was automatically turned off.",
					"<blank line>",
				)
				drainErr = &r
				continue
			}
			var check struct {
				JSONRPC string          `json:"jsonrpc"`
				Method  string          `json:"method"`
				Params  json.RawMessage `json:"params"`
			}
			if json.Unmarshal([]byte(trimmed), &check) != nil || check.JSONRPC != "2.0" {
				r := failResult(
					RollbackReasonStdoutPolluted,
					"The extension printed unexpected text during shutdown and was automatically turned off.",
					sanitizeProbeSample(trimmed),
				)
				drainErr = &r
				continue
			}
			inspectBridgeFrame(check.Method, check.Params)
		case <-drainTimer.C:
			forceKilled = true
			killAndReap()
			eofReached = true
		case <-probeCtx.Done():
			forceKilled = true
			killAndReap()
			eofReached = true
		}
	}

	var waitErr error
	if !forceKilled {
		// stdoutPipe has reached EOF and readerDone is closed; safe to call
		// process.Wait(cmd) bounded by remaining drain budget so a child that
		// closes stdout early without exiting cannot hang forever.
		<-readerDone
		waitDoneCh := make(chan error, 1)
		go func() {
			waitDoneCh <- process.Wait(cmd)
		}()
		select {
		case waitErr = <-waitDoneCh:
		case <-drainTimer.C:
			forceKilled = true
			_ = process.Signal(cmd, syscall.SIGKILL)
			reapWait := time.NewTimer(probeCleanupWaitTimeout)
			select {
			case waitErr = <-waitDoneCh:
			case <-reapWait.C:
			}
			reapWait.Stop()
		case <-probeCtx.Done():
			forceKilled = true
			_ = process.Signal(cmd, syscall.SIGKILL)
			reapWait := time.NewTimer(probeCleanupWaitTimeout)
			select {
			case waitErr = <-waitDoneCh:
			case <-reapWait.C:
			}
			reapWait.Stop()
		}
	}

	if drainErr != nil {
		return *drainErr
	}
	if forceKilled {
		return failResult(
			RollbackReasonProbeTimeout,
			"Extension startup self-check did not shut down cleanly in time; the extension was automatically turned off.",
			"",
		)
	}
	if waitErr != nil {
		return failResult(
			RollbackReasonProcessExitFailed,
			"Extension verification process exited abnormally; the extension was automatically turned off.",
			"",
		)
	}
	if !initOK || !sessionOK {
		return failResult(
			RollbackReasonProcessExitFailed,
			"Extension startup self-check did not complete cleanly; the extension was automatically turned off.",
			"",
		)
	}

	// Evaluate and record live @lingerx/dsh-bridge handshake result.
	bridgeVerified, readOnlyBridgeVerified, bridgeVersion, bridgeReason := evaluateProbeBridge(bridgeNonce, bridgeObserved)
	localworkspace.RecordDSHBridgeVerification(localworkspace.DSHBridgeVerification{
		BinaryPath:           binPath,
		DSHVersion:           strings.TrimSpace(opts.DSHVersion),
		BridgeVersion:        bridgeVersion,
		ProtocolVersion:      probeBridgeProtoVersion(bridgeObserved),
		ReadOnlySweep:        bridgeObserved != nil && bridgeObserved.ReadOnlySweep,
		PreExecuteRegistered: bridgeObserved != nil && bridgeObserved.PreExecuteRegistered,
		ToolsGuardRegistered: bridgeObserved != nil && bridgeObserved.ToolsGuardRegistered,
		Verified:             readOnlyBridgeVerified,
		FailureReason:        bridgeReason,
		VerifiedAt:           checkedAt,
	})

	if opts.RequireBridgeHandshake && !readOnlyBridgeVerified {
		res := failResult(
			RollbackReasonBridgeUnverified,
			"Assistant read-only safety bridge could not be verified during startup self-check.",
			"",
		)
		res.BridgeVerified = bridgeVerified
		res.ReadOnlyBridgeVerified = false
		res.BridgeVersion = bridgeVersion
		res.BridgeFailureReason = bridgeReason
		return res
	}

	return ProbeResult{
		Passed:                 true,
		DurationMS:             time.Since(started).Milliseconds(),
		BridgeVerified:         bridgeVerified,
		ReadOnlyBridgeVerified: readOnlyBridgeVerified,
		BridgeVersion:          bridgeVersion,
		BridgeFailureReason:    bridgeReason,
		CheckedAt:              checkedAt,
	}
}

func probeBridgeProtoVersion(obs *probeBridgeReadyParams) int {
	if obs == nil {
		return 0
	}
	return obs.ProtocolVersion
}

func evaluateProbeBridge(expectedNonce string, obs *probeBridgeReadyParams) (bridgeVerified, readOnlyVerified bool, version, reason string) {
	if obs == nil {
		return false, false, "", "live @lingerx/dsh-bridge handshake notification was not received"
	}
	version = strings.TrimSpace(obs.BridgeVersion)
	if obs.ProtocolVersion != localworkspace.DSHBridgeProtocolVersion {
		return false, false, version, fmt.Sprintf("incompatible bridge protocol version %d", obs.ProtocolVersion)
	}
	if version == "" {
		return false, false, "", "bridge reported an empty version"
	}
	if expectedNonce == "" || obs.Nonce != expectedNonce {
		return false, false, version, "bridge handshake nonce mismatch"
	}
	if !obs.PreExecuteRegistered {
		detail := strings.TrimSpace(obs.Error)
		if detail == "" {
			detail = "tools/pre-execute hook was not registered"
		}
		return false, false, version, detail
	}
	if !obs.ReadOnlySweep {
		return true, false, version, "bridge did not activate readOnlySweep enforcement"
	}
	return true, true, version, ""
}

func mirrorManagedProfileForProbe(srcDir, dstDir string) error {
	trimmedSrc := strings.TrimSpace(srcDir)
	if trimmedSrc == "" {
		return nil
	}
	for _, name := range []string{"package.json", "cordis.patch.yml", "cordis.yml"} {
		src := filepath.Join(trimmedSrc, name)
		data, err := readBoundedRegularFile(src, maxManifestReadBytes)
		if errors.Is(err, os.ErrNotExist) {
			if name == "package.json" {
				return fmt.Errorf("candidate profile missing package.json: %w", err)
			}
			continue
		}
		if err != nil {
			return fmt.Errorf("read candidate %s: %w", name, err)
		}
		if err := privatefs.WriteFile(filepath.Join(dstDir, name), data, false); err != nil {
			return fmt.Errorf("write probe %s: %w", name, err)
		}
	}
	hasCordis, err := fileExistsOrErr(filepath.Join(dstDir, "cordis.yml"))
	if err != nil {
		return fmt.Errorf("stat probe cordis.yml: %w", err)
	}
	if !hasCordis {
		if err := privatefs.WriteFile(filepath.Join(dstDir, "cordis.yml"), []byte("[]\n"), false); err != nil {
			return fmt.Errorf("write default probe cordis.yml: %w", err)
		}
	}
	if err := localworkspace.ValidateDSHManagedNodeModulesTree(trimmedSrc); err != nil {
		return fmt.Errorf("validate candidate node_modules: %w", err)
	}
	srcNodeModules := filepath.Join(trimmedSrc, "node_modules")
	info, statErr := os.Lstat(srcNodeModules)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("stat candidate node_modules: %w", statErr)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return errors.New("candidate node_modules must be a real isolated directory")
	}
	if err := os.Symlink(srcNodeModules, filepath.Join(dstDir, "node_modules")); err != nil {
		return fmt.Errorf("link candidate node_modules for probe: %w", err)
	}
	return nil
}

func sanitizeProbeSample(raw string) string {
	cleaned := strings.TrimSpace(redact.Text(raw))
	runes := []rune(cleaned)
	if len(runes) > maxProbeSampleRunes {
		return string(runes[:maxProbeSampleRunes-3]) + "..."
	}
	return cleaned
}

type limitedWriter struct {
	w       io.Writer
	limit   int
	written int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	if l.written >= l.limit {
		return len(p), nil
	}
	rem := l.limit - l.written
	chunk := p
	if len(chunk) > rem {
		chunk = chunk[:rem]
	}
	n, err := l.w.Write(chunk)
	l.written += n
	if err != nil {
		return n, err
	}
	return len(p), nil
}
