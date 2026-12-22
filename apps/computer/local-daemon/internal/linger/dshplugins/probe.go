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
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const (
	defaultStdoutProbeTimeout = 20 * time.Second
	maxProbeLineBytes         = 1024 * 1024
	maxProbeSampleRunes       = 160
)

// ProbeOptions configures an isolated one-shot ACP stdout purity self-check.
type ProbeOptions struct {
	DSHBinary         string
	ManagedProfileDir string
	HostEnv           map[string]string
	TempBase          string
	Timeout           time.Duration
	Now               func() time.Time
}

// ProbeProfileStdoutPurity launches a one-shot isolated DeepSeek Harness ACP
// process against the managed `linger-acp` profile and verifies that:
//  1. Both `initialize` and `session/new` complete cleanly within the timeout;
//  2. Every single stdout line is a valid JSON-RPC 2.0 ACP frame (zero stray
//     logs, banners, or non-protocol bytes).
//
// All probe state, sessions, and temporary patches live inside a lock-tracked
// ephemeral temp root that is removed immediately on return (and swept on
// restart if a crash interrupts the probe).
func ProbeProfileStdoutPurity(ctx context.Context, opts ProbeOptions) ProbeResult {
	nowFn := opts.Now
	if nowFn == nil {
		nowFn = time.Now
	}
	started := nowFn()
	checkedAt := started.UTC().Format(time.RFC3339)

	binPath := strings.TrimSpace(opts.DSHBinary)
	if binPath == "" {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "DeepSeek Harness is not installed on this computer.",
			CheckedAt:  checkedAt,
		}
	}

	timeout := opts.Timeout
	if timeout <= 0 {
		timeout = defaultStdoutProbeTimeout
	}
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	tmpDir, releaseRoot, err := localworkspace.PrivateTempRoot(opts.TempBase, "linger-dsh-ext-probe-*")
	if err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not prepare an isolated verification workspace.",
			CheckedAt:  checkedAt,
		}
	}
	defer func() { _ = releaseRoot() }()

	probeHome := filepath.Join(tmpDir, "dsh-home")
	probeProfileDir := filepath.Join(probeHome, "profiles", ManagedProfileName)
	probeSessions := filepath.Join(tmpDir, "sessions")
	probeWorkspace := filepath.Join(tmpDir, "workspace")
	for _, dir := range []string{probeHome, probeProfileDir, probeSessions, probeWorkspace} {
		if mkErr := privatefs.EnsureDir(dir); mkErr != nil {
			return ProbeResult{
				Passed:     false,
				DurationMS: time.Since(started).Milliseconds(),
				Diagnostic: "Could not initialize isolated verification directories.",
				CheckedAt:  checkedAt,
			}
		}
	}

	// Mirror managed linger-acp profile files read-only into ephemeral probe home.
	if err := mirrorManagedProfileForProbe(opts.ManagedProfileDir, probeProfileDir); err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not stage managed extension configuration for verification.",
			CheckedAt:  checkedAt,
		}
	}

	// Copy optional host credentials read-only so auth state matches runtime
	// without ever writing to the user's real ~/.dsh.
	hostHome := lookupEnvCaseInsensitive(opts.HostEnv, "HOME")
	if hostHome == "" {
		hostHome = lookupEnvCaseInsensitive(opts.HostEnv, "USERPROFILE")
	}
	if hostDSHHome := localworkspace.ResolveHostDSHHome(opts.HostEnv, hostHome); hostDSHHome != "" {
		if rawCreds, credErr := readBoundedRegularFile(filepath.Join(hostDSHHome, localworkspace.DSHCredentialsFileName), 1<<20); credErr == nil {
			_ = os.WriteFile(filepath.Join(probeHome, localworkspace.DSHCredentialsFileName), rawCreds, 0o600)
		}
	}

	bridgeRef := ""
	if localworkspace.DSHBridgeAvailable() {
		if _, brErr := localworkspace.WriteDSHBridgeModule(tmpDir); brErr == nil {
			bridgeRef = "./" + localworkspace.DSHBridgeFileName
		}
	}

	patchBytes, err := localworkspace.BuildDSHOverlayPatch(localworkspace.DSHOverlayPatchOptions{
		OuterOSSandboxActive: false,
		ProbeSessionsRoot:    probeSessions,
		BridgeModuleRef:      bridgeRef,
	})
	if err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not build verification configuration.",
			CheckedAt:  checkedAt,
		}
	}
	patchPath := filepath.Join(tmpDir, "probe.patch.json")
	if err := privatefs.WriteFile(patchPath, patchBytes, false); err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not write verification configuration.",
			CheckedAt:  checkedAt,
		}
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
	process.Prepare(cmd)
	cmd.Dir = probeWorkspace
	cmd.Env = envSlice

	stdinPipe, err := cmd.StdinPipe()
	if err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not open input pipe for extension verification.",
			CheckedAt:  checkedAt,
		}
	}
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not open output pipe for extension verification.",
			CheckedAt:  checkedAt,
		}
	}
	var stderrBuf bytes.Buffer
	cmd.Stderr = &limitedWriter{w: &stderrBuf, limit: 16 * 1024}

	if err := cmd.Start(); err != nil {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Could not launch DeepSeek Harness for extension verification.",
			CheckedAt:  checkedAt,
		}
	}

	type lineRead struct {
		line string
		err  error
	}
	lineCh := make(chan lineRead, 32)
	go func() {
		defer close(lineCh)
		reader := bufio.NewReaderSize(stdoutPipe, 64*1024)
		for {
			rawLine, readErr := reader.ReadBytes('\n')
			if len(rawLine) > maxProbeLineBytes {
				lineCh <- lineRead{err: errors.New("output frame exceeded maximum probe size")}
				return
			}
			if len(rawLine) > 0 {
				trimmed := strings.TrimRight(string(rawLine), "\r\n")
				lineCh <- lineRead{line: trimmed}
			}
			if readErr != nil {
				if !errors.Is(readErr, io.EOF) {
					lineCh <- lineRead{err: readErr}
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

	finishProcess := func() {
		_ = stdinPipe.Close()
		waitDone := make(chan struct{})
		go func() {
			_ = cmd.Wait()
			close(waitDone)
		}()
		select {
		case <-waitDone:
		case <-time.After(2 * time.Second):
			if cmd.Process != nil {
				_ = cmd.Process.Kill()
			}
			<-waitDone
		}
	}

	if err := writeFrame(map[string]any{
		"jsonrpc": "2.0",
		"id":      1,
		"method":  "initialize",
		"params": map[string]any{
			"protocolVersion":    1,
			"clientCapabilities": map[string]any{"fs": map[string]any{"readTextFile": false, "writeTextFile": false}, "terminal": false},
			"clientInfo":         map[string]any{"name": "linger-dsh-extension-probe", "version": "1.0.0"},
		},
	}); err != nil {
		finishProcess()
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Failed to send startup handshake during extension verification.",
			CheckedAt:  checkedAt,
		}
	}

	var initOK, sessionOK bool
	var pollutedSample string

	for !sessionOK {
		select {
		case <-probeCtx.Done():
			finishProcess()
			return ProbeResult{
				Passed:               false,
				DurationMS:           time.Since(started).Milliseconds(),
				PollutedStdoutSample: pollutedSample,
				Diagnostic:           "Extension startup self-check timed out before the assistant became ready; the extension was automatically turned off to protect normal chats.",
				CheckedAt:            checkedAt,
			}
		case item, open := <-lineCh:
			if !open {
				finishProcess()
				diag := "Extension startup self-check exited before the assistant became ready; the extension was automatically turned off to protect normal chats."
				if pollutedSample != "" {
					diag = "The extension printed unexpected text into the assistant output channel during startup and was automatically turned off to protect normal chats."
				}
				return ProbeResult{
					Passed:               false,
					DurationMS:           time.Since(started).Milliseconds(),
					PollutedStdoutSample: pollutedSample,
					Diagnostic:           diag,
					CheckedAt:            checkedAt,
				}
			}
			if item.err != nil {
				finishProcess()
				return ProbeResult{
					Passed:               false,
					DurationMS:           time.Since(started).Milliseconds(),
					PollutedStdoutSample: pollutedSample,
					Diagnostic:           "Extension startup self-check failed while reading the assistant output channel; the extension was automatically turned off.",
					CheckedAt:            checkedAt,
				}
			}
			trimmed := strings.TrimSpace(item.line)
			if trimmed == "" {
				// Empty blank line on output stream violates strict NDJSON purity.
				pollutedSample = "<blank line>"
				finishProcess()
				return ProbeResult{
					Passed:               false,
					DurationMS:           time.Since(started).Milliseconds(),
					PollutedStdoutSample: pollutedSample,
					Diagnostic:           "The extension wrote unexpected blank output into the assistant communication channel and was automatically turned off.",
					CheckedAt:            checkedAt,
				}
			}
			var frame struct {
				JSONRPC string          `json:"jsonrpc"`
				ID      json.RawMessage `json:"id"`
				Method  string          `json:"method"`
				Result  json.RawMessage `json:"result"`
				Error   *struct {
					Code    int    `json:"code"`
					Message string `json:"message"`
				} `json:"error"`
			}
			if unmarshalErr := json.Unmarshal([]byte(trimmed), &frame); unmarshalErr != nil || frame.JSONRPC != "2.0" {
				pollutedSample = sanitizeProbeSample(trimmed)
				finishProcess()
				return ProbeResult{
					Passed:               false,
					DurationMS:           time.Since(started).Milliseconds(),
					PollutedStdoutSample: pollutedSample,
					Diagnostic:           "The extension wrote unexpected text into the assistant output channel during startup and was automatically turned off so normal conversations stay reliable.",
					CheckedAt:            checkedAt,
				}
			}

			idStr := strings.TrimSpace(string(frame.ID))
			if idStr == "1" {
				if frame.Error != nil {
					finishProcess()
					return ProbeResult{
						Passed:     false,
						DurationMS: time.Since(started).Milliseconds(),
						Diagnostic: fmt.Sprintf("Extension startup handshake failed (%s); the extension was automatically turned off.", sanitizeProbeSample(frame.Error.Message)),
						CheckedAt:  checkedAt,
					}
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
					finishProcess()
					return ProbeResult{
						Passed:     false,
						DurationMS: time.Since(started).Milliseconds(),
						Diagnostic: "Failed to start a verification session after extension change.",
						CheckedAt:  checkedAt,
					}
				}
			} else if idStr == "2" {
				if frame.Error != nil {
					finishProcess()
					return ProbeResult{
						Passed:     false,
						DurationMS: time.Since(started).Milliseconds(),
						Diagnostic: fmt.Sprintf("Extension session check failed (%s); the extension was automatically turned off.", sanitizeProbeSample(frame.Error.Message)),
						CheckedAt:  checkedAt,
					}
				}
				var sessRes struct {
					SessionID string `json:"sessionId"`
				}
				if err := json.Unmarshal(frame.Result, &sessRes); err != nil || strings.TrimSpace(sessRes.SessionID) == "" {
					finishProcess()
					return ProbeResult{
						Passed:     false,
						DurationMS: time.Since(started).Milliseconds(),
						Diagnostic: "Extension verification session returned an invalid identifier; the extension was automatically turned off.",
						CheckedAt:  checkedAt,
					}
				}
				sessionOK = true
			}
		}
	}

	finishProcess()
	// Drain any residual stdout lines emitted during shutdown to catch exit-time
	// output pollution too.
	for item := range lineCh {
		if item.err != nil {
			continue
		}
		trimmed := strings.TrimSpace(item.line)
		if trimmed == "" {
			continue
		}
		var check map[string]any
		if json.Unmarshal([]byte(trimmed), &check) != nil || check["jsonrpc"] != "2.0" {
			return ProbeResult{
				Passed:               false,
				DurationMS:           time.Since(started).Milliseconds(),
				PollutedStdoutSample: sanitizeProbeSample(trimmed),
				Diagnostic:           "The extension printed unexpected text during shutdown and was automatically turned off.",
				CheckedAt:            checkedAt,
			}
		}
	}

	if !initOK || !sessionOK {
		return ProbeResult{
			Passed:     false,
			DurationMS: time.Since(started).Milliseconds(),
			Diagnostic: "Extension startup self-check did not complete cleanly; the extension was automatically turned off.",
			CheckedAt:  checkedAt,
		}
	}

	return ProbeResult{
		Passed:     true,
		DurationMS: time.Since(started).Milliseconds(),
		CheckedAt:  checkedAt,
	}
}

func mirrorManagedProfileForProbe(srcDir, dstDir string) error {
	if strings.TrimSpace(srcDir) == "" {
		return nil
	}
	for _, name := range []string{"package.json", "cordis.patch.yml", "cordis.yml"} {
		src := filepath.Join(srcDir, name)
		data, err := readBoundedRegularFile(src, maxManifestReadBytes)
		if errors.Is(err, os.ErrNotExist) {
			continue
		}
		if err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(dstDir, name), data, 0o600); err != nil {
			return err
		}
	}
	if !fileExists(filepath.Join(dstDir, "cordis.yml")) {
		_ = os.WriteFile(filepath.Join(dstDir, "cordis.yml"), []byte("[]\n"), 0o600)
	}
	srcNodeModules := filepath.Join(srcDir, "node_modules")
	if info, err := os.Stat(srcNodeModules); err == nil && info.IsDir() {
		_ = os.Symlink(srcNodeModules, filepath.Join(dstDir, "node_modules"))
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
