package provider

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"os/exec"
	"strings"
	"sync"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/native"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
	localworkspace "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/workspace"
)

const maxProbeOutputBytes = 1024 * 1024

var errProbeOutputLimit = errors.New("Runtime probe output exceeded one MiB")

var errClaudeAuthStop = errors.New("claude authentication probe stopped")

// authProbeCap bounds every authentication probe; tests lower it while no
// probe runs.
var authProbeCap = 15 * time.Second

// antigravityAuthProbeCap bounds Antigravity ACP protocol, authentication, and
// catalog probes; tests lower it while no probe runs.
var antigravityAuthProbeCap = 30 * time.Second

type runtimeProbeFailureKind uint8

const (
	runtimeProbeFailureNone runtimeProbeFailureKind = iota
	runtimeProbeFailureTimeout
	runtimeProbeFailureCanceled
	// runtimeProbeFailureACP is a Runtime-owned ACP/process failure. It is
	// intentionally distinct from authentication_required: an ACP JSON-RPC
	// error such as Cursor's -32603 says that the Runtime could not complete
	// the check, not that the credentials are invalid.
	runtimeProbeFailureACP
)

type runtimeProbeOutcome struct {
	Status           string
	Code             string
	Message          string
	protocolVerified bool
	timedOut         bool
	failureKind      runtimeProbeFailureKind
	// accountEmail holds strictly non-secret active login email observed during
	// the probe (for example Antigravity's effective id_token_email).
	accountEmail string
	// accountIdentityKnown reports that the probe observed an authoritative
	// isolated account token (even if that token had no email claim), so callers
	// must not borrow an unrelated host account email.
	accountIdentityKnown bool
	// accountIdentityInconclusive reports that the probe could not determine
	// the active host identity due to a transient Keychain or Orca IPC failure;
	// callers must preserve the previously confirmed identity.
	accountIdentityInconclusive bool
	// accountKeyHash holds a strictly local-only one-way hash identifying the
	// effective account observed during the probe (never serialized on the wire
	// or logged).
	accountKeyHash         string
	antigravityLoginSource localworkspace.AntigravityCredentialStorageMode
	antigravityFileRetry   bool
	antigravityFileLogin   localworkspace.AntigravityFileLogin
	// catalog is the model list an authentication probe already read, so
	// discovery does not start the Runtime a second time for it.
	catalog *native.ModelList
	// availableCommands holds the ACP slash commands advertised via
	// available_commands_update during the probe, when supported. Stored behind
	// a pointer so runtimeProbeOutcome stays comparable.
	availableCommands *runtimeCommandList
}

type runtimeCommandList struct {
	commands []RuntimeCommand
}

func newRuntimeCommandList(commands []RuntimeCommand) *runtimeCommandList {
	if len(commands) == 0 {
		return nil
	}
	return &runtimeCommandList{commands: native.CloneRuntimeCommands(commands)}
}

func (l *runtimeCommandList) clone() []RuntimeCommand {
	if l == nil || len(l.commands) == 0 {
		return nil
	}
	return native.CloneRuntimeCommands(l.commands)
}

type probeOptions struct {
	runtimeHomeRoot               string
	tempBase                      string
	runtimeVersion                string
	skipModelCatalog              bool
	skipAntigravityContextWindows bool
	antigravityCustomWrapper      bool
	attempt                       int
	// defaultTimeout marks a probe whose caller left DiscoveryOptions.Timeout
	// unset (<= 0), so Antigravity's protocol and auth phases apply the
	// runtime's own default cap (30s for Antigravity, 15s for other runtimes'
	// auth probes) instead of inheriting a shorter discovery stage budget (such
	// as macOS 15s).
	defaultTimeout bool
}

type probePreparationError struct {
	err error
}

func (e *probePreparationError) Error() string {
	if e.err == nil {
		return "Antigravity diagnostic environment could not be prepared"
	}
	return e.err.Error()
}

func (e *probePreparationError) Unwrap() error {
	return e.err
}

func probeRuntime(ctx context.Context, runtimeType, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	if runtimeType == "pi" {
		return probePiRuntime(ctx, executable, environment, timeout, options)
	}
	policy := runtimeDetectionPolicies[runtimeType]
	authTimeout := timeout
	if options.defaultTimeout {
		authTimeout = 0
	}
	effectiveAuthTimeout := boundedAuthTimeoutForRuntime(runtimeType, authTimeout)
	authentication := runtimeProbeOutcome{Status: "ready"}
	if policy.authenticationBeforeProtocol && policy.authenticationProbe != nil {
		if runtimeType == "claude" {
			// Claude checks the host login and then optionally scans managed
			// Context homes under separate stage-scoped budgets inside
			// runRuntimeAuthenticationProbe. Passing ctx directly prevents a
			// single-stage outer deadline from cutting off a slow optional
			// Context scan and discarding a healthy host verdict.
			authentication = probeRuntimeAuthentication(ctx, runtimeType, executable, environment, effectiveAuthTimeout, options)
		} else {
			authCtx, authCancel := context.WithTimeout(ctx, effectiveAuthTimeout)
			authentication = probeRuntimeAuthentication(authCtx, runtimeType, executable, environment, effectiveAuthTimeout, options)
			authCancel()
		}
		if authentication.Status != "ready" {
			return authentication
		}
	}
	protoTimeout := protocolProbeTimeout(runtimeType, timeout, options.defaultTimeout)
	protoCtx, protoCancel := context.WithTimeout(ctx, protoTimeout)
	protoErr := probeRuntimeProtocol(protoCtx, runtimeType, executable, environment, protoTimeout, options.tempBase)
	protoTimedOut := errors.Is(protoErr, context.DeadlineExceeded) || errors.Is(protoCtx.Err(), context.DeadlineExceeded)
	protoEnded := protoCtx.Err() != nil
	protoCancel()
	if protoErr != nil {
		if runtimeType == "dsh" {
			localworkspace.RevokeDSHBridgeVerification(executable, options.runtimeVersion, "DeepSeek Harness protocol probe failed")
		}
		if protoEnded || errors.Is(protoErr, context.DeadlineExceeded) || errors.Is(protoErr, context.Canceled) {
			return runtimeProbeOutcome{
				Status:   "error",
				Code:     "RUNTIME_DIAGNOSTIC_FAILED",
				Message:  "Runtime protocol handshake could not be completed within its deadline",
				timedOut: protoTimedOut,
			}
		}
		var prepErr *probePreparationError
		if errors.As(protoErr, &prepErr) {
			return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Antigravity diagnostic environment could not be prepared"}
		}
		return runtimeProbeOutcome{Status: "incompatible", Code: "RUNTIME_INCOMPATIBLE", Message: "Runtime protocol handshake failed"}
	}
	if !policy.authenticationBeforeProtocol && policy.authenticationProbe != nil {
		authCtx, authCancel := context.WithTimeout(ctx, effectiveAuthTimeout)
		authentication = probeRuntimeAuthentication(authCtx, runtimeType, executable, environment, effectiveAuthTimeout, options)
		authCancel()
	}
	authentication.protocolVerified = true
	return authentication
}

// codexProbeArgs skips plugin startup. Plugin and remote-control init can
// consume the authentication budget before account/read runs, which the
// Room reports as an unverified Codex login even when auth is already valid.
// Conversation launches already pass the same flag.
func codexProbeArgs() []string {
	return native.CodexAppServerArgs()
}

func probeRuntimeProtocol(ctx context.Context, runtimeType, executable string, environment map[string]string, timeout time.Duration, tempBase string) error {
	var args []string
	var payload string
	switch runtimeType {
	case "codex":
		args = codexProbeArgs()
		// Codex emits the initialize response before accepting the initialized
		// notification. Sending both frames back-to-back can race startup and
		// make the probe report a false protocol incompatibility.
		payload = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"clientInfo":{"name":"linger-computer-doctor","title":"Linger Computer Doctor","version":"1.0.0"},"capabilities":null}}` + "\n"

	case "antigravity":
		probeArgs, releaseProbe, err := native.PrepareAntigravityProtocolProbe(tempBase)
		if err != nil {
			slog.Warn("runner.runtime_probe.prepare_failed", "runtime_type", runtimeType, "error", redact.Text(err.Error()))
			return &probePreparationError{err: err}
		}
		defer releaseProbe()
		args = append([]string{"acp"}, probeArgs...)
		payload = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}` + "\n"
	case "gemini", "cursor", "opencode", "hermes":
		acpArgs, ok := native.BYORACPArgs(runtimeType)
		if !ok {
			return errors.New("unsupported Runtime protocol probe")
		}
		args = acpArgs
		payload = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}` + "\n"
	case "dsh":
		overlay, err := native.PrepareDSHProbeOverlay(tempBase, environment)
		if err != nil {
			slog.Warn("runner.runtime_probe.prepare_failed", "runtime_type", runtimeType, "error", redact.Text(err.Error()))
			return &probePreparationError{err: err}
		}
		defer overlay.Release()
		args = []string{"--profile", "acp", "--patch", overlay.PatchPath}
		environment = overlay.ChildEnv
		payload = `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":1,"clientCapabilities":{}}}` + "\n"
	case "claude":
		args = []string{
			"-p", "--output-format", "stream-json", "--input-format", "stream-json", "--verbose",
			"--bare", "--safe-mode", "--no-session-persistence", "--disable-slash-commands",
			"--strict-mcp-config", "--mcp-config", `{"mcpServers":{}}`, "--tools", "",
		}
		payload = `{"type":"control_request","request_id":"linger-computer-doctor","request":{"subtype":"initialize"}}` + "\n"
		environment = native.ClaudeEnvironment(environment)
	default:
		return errors.New("unsupported Runtime protocol probe")
	}
	stdout, stderr, runErr := runBoundedProbe(ctx, executable, args, environment, payload, timeout)
	if errors.Is(runErr, errProbeOutputLimit) {
		logProbeExit("runner.runtime_probe.handshake_failed", runtimeType, runErr, stderr)
		return runErr
	}
	for _, line := range strings.Split(stdout, "\n") {
		var response map[string]any
		if json.Unmarshal([]byte(strings.TrimSpace(line)), &response) == nil && protocolProbeResponseMatches(runtimeType, response) {
			// The answer is what the handshake checks. How the Runtime exits
			// once its input closes, or a descendant outliving it, says
			// nothing about protocol compatibility, so it is only logged.
			if runErr != nil && !errors.Is(runErr, context.DeadlineExceeded) && !errors.Is(runErr, context.Canceled) {
				logProbeExit("runner.runtime_probe.exit_after_handshake", runtimeType, runErr, stderr)
			}
			return nil
		}
	}
	if runErr == nil {
		runErr = errors.New("Runtime capability probe closed without initialize response")
	}
	logProbeExit("runner.runtime_probe.handshake_failed", runtimeType, runErr, stderr)
	return runErr
}

// maxProbeStderrTail bounds the stderr a probe log keeps; the end of stderr
// carries the error a CLI exits with.
const maxProbeStderrTail = 1024

// logProbeExit records why a probe process ended as it did. The diagnostic
// sent to TeamHub stays categorical; this local log keeps the exit status and
// the redacted end of stderr, without which a failed handshake cannot be
// explained from the field.
func logProbeExit(event, runtimeType string, err error, stderr string) {
	attributes := []any{"runtime_type", runtimeType, "error", redact.Text(err.Error())}
	var exitErr *exec.ExitError
	if errors.As(err, &exitErr) {
		attributes = append(attributes, "exit_code", exitErr.ExitCode())
		if signal := process.ExitSignal(exitErr.ProcessState); signal != "" {
			attributes = append(attributes, "signal", signal)
		}
	}
	// Redact before cutting: a cut through a credential's name or prefix
	// would leave its value unrecognizable to redact.Text.
	if tail := []rune(strings.TrimSpace(redact.Text(stderr))); len(tail) > 0 {
		attributes = append(attributes, "stderr_tail", string(tail[max(0, len(tail)-maxProbeStderrTail):]))
	}
	slog.Warn(event, attributes...)
}

func protocolProbeResponseMatches(runtimeType string, response map[string]any) bool {
	switch runtimeType {
	case "claude":
		control, ok := response["response"].(map[string]any)
		return ok && response["type"] == "control_response" && control["subtype"] == "success" && control["request_id"] == "linger-computer-doctor"
	case "codex":
		_, result := response["result"].(map[string]any)
		return response["id"] == float64(1) && result
	case "antigravity", "gemini", "cursor", "opencode", "hermes", "dsh":
		result, ok := response["result"].(map[string]any)
		return ok && response["id"] == float64(1) && result["protocolVersion"] == float64(1)

	default:
		return false
	}
}

func probeCodexAuthentication(ctx context.Context, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	initialize := `{"id":1,"method":"initialize","params":{"clientInfo":{"name":"linger-computer-doctor","version":"1.0.0"},"capabilities":null}}` + "\n"
	var accountResponse map[string]any
	initialized := false
	rpcFailed := false
	effectiveTimeout := boundedAuthTimeout(timeout)
	started := time.Now()
	_, _, err := runBoundedProbeExchange(ctx, executable, codexProbeArgs(), environment, initialize, effectiveTimeout, func(response map[string]any) (string, bool) {
		if response["id"] == float64(1) && !initialized {
			rpcFailed = response["error"] != nil
			if !protocolProbeResponseMatches("codex", response) || rpcFailed {
				return "", true
			}
			initialized = true
			return "{\"method\":\"initialized\"}\n{\"id\":2,\"method\":\"account/read\",\"params\":{\"refreshToken\":false}}\n", false
		}
		if initialized && response["id"] == float64(2) {
			rpcFailed = response["error"] != nil
			accountResponse, _ = response["result"].(map[string]any)
			return "", true
		}
		return "", false
	})
	failure := runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Codex authentication probe returned an invalid response"}
	// Keep diagnostics categorical: process errors and RPC payloads can contain
	// credentials, provider responses, or local paths.
	if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded)
		if timedOut {
			logAuthProbeFailure("codex", options.attempt, time.Since(started), effectiveTimeout, true, false, runtimeProbeFailureTimeout, err)
		}
		failure.timedOut = timedOut
		failure.Message = "Codex authentication probe timed out or was canceled"
		return failure
	}
	if rpcFailed || (err != nil && !errors.Is(err, errProbeOutputLimit)) {
		failure.Message = "Codex authentication probe process or RPC failed"
		return failure
	}
	if err != nil || accountResponse == nil {
		return failure
	}
	requiresAuth, valid := accountResponse["requiresOpenaiAuth"].(bool)
	if !valid {
		return failure
	}
	if !requiresAuth {
		return runtimeProbeOutcome{Status: "ready"}
	}
	account, present := accountResponse["account"]
	if !present {
		return failure
	}
	if account == nil {
		return runtimeProbeOutcome{Status: "authentication_required", Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Codex authentication is required"}
	}
	if details, valid := account.(map[string]any); valid {
		if kind, valid := details["type"].(string); valid && kind != "" {
			return runtimeProbeOutcome{Status: "ready"}
		}
	}
	return failure
}

func probeClaudeAuthentication(ctx context.Context, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	// Probe the credentials an Operation will see, not the ones the daemon
	// happens to sit next to: execution moves CLAUDE_CONFIG_DIR to an isolated
	// Context Runtime home, so a probe against the Host configuration can
	// report ready for a Runtime that cannot authenticate once it runs.
	effectiveTimeout := boundedAuthTimeout(timeout)
	hostCtx, cancel := context.WithTimeout(ctx, effectiveTimeout)
	defer cancel()
	prepared, release, err := localworkspace.ClaudeProbeEnvironment(hostCtx, environment, options.tempBase)
	if err != nil {
		return runtimeProbeOutcome{
			Status:   "error",
			Code:     "RUNTIME_DIAGNOSTIC_FAILED",
			Message:  "Claude authentication status could not be verified",
			timedOut: errors.Is(err, context.DeadlineExceeded) || errors.Is(context.Cause(hostCtx), context.DeadlineExceeded),
		}
	}
	outcome := probeClaudeAuthStatus(hostCtx, executable, prepared, effectiveTimeout)
	cleanupErr := release()
	if outcome.Status == "ready" {
		if ctx.Err() != nil || hostCtx.Err() != nil {
			cause := context.Cause(ctx)
			if cause == nil {
				cause = context.Cause(hostCtx)
			}
			return canceledProbeOutcome(cause)
		}
		if errors.Is(cleanupErr, context.DeadlineExceeded) || errors.Is(cleanupErr, context.Canceled) {
			return canceledProbeOutcome(cleanupErr)
		}
	}
	return outcome
}

func probeClaudeAuthStatus(ctx context.Context, executable string, prepared map[string]string, timeout time.Duration) runtimeProbeOutcome {
	effectiveTimeout := boundedAuthTimeout(timeout)
	stdout, _, err := runBoundedProbe(ctx, executable, []string{"auth", "status", "--json"}, native.ClaudeEnvironment(prepared), "", effectiveTimeout)
	timedOut := errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) || errors.Is(context.Cause(ctx), context.DeadlineExceeded)
	var status struct {
		LoggedIn *bool `json:"loggedIn"`
	}
	if json.Unmarshal([]byte(strings.TrimSpace(stdout)), &status) != nil || status.LoggedIn == nil {
		return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Claude authentication status could not be verified", timedOut: timedOut}
	}
	if *status.LoggedIn && err == nil {
		return runtimeProbeOutcome{Status: "ready"}
	}
	var exitErr *exec.ExitError
	if !*status.LoggedIn && errors.As(err, &exitErr) && exitErr.ExitCode() == 1 {
		return runtimeProbeOutcome{Status: "authentication_required", Code: "RUNTIME_AUTHENTICATION_REQUIRED", Message: "Claude Code login is required"}
	}
	return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Claude authentication status probe failed", timedOut: timedOut}
}

func boundedAuthTimeout(timeout time.Duration) time.Duration {
	// A cold CLI can spend more than five seconds starting while the machine
	// is busy, macOS included: a busy MacBook let `claude auth status` miss a
	// five second budget and flipped a working Agent to unavailable. Preserve
	// shorter caller budgets and the enclosing discovery context.
	maximum := authProbeCap
	if timeout <= 0 || timeout > maximum {
		return maximum
	}
	return timeout
}

func boundedAntigravityAuthTimeout(timeout time.Duration) time.Duration {
	maximum := antigravityAuthProbeCap
	if timeout <= 0 || timeout > maximum {
		return maximum
	}
	return timeout
}

func boundedAuthTimeoutForRuntime(runtimeType string, timeout time.Duration) time.Duration {
	if runtimeType == "antigravity" {
		return boundedAntigravityAuthTimeout(timeout)
	}
	return boundedAuthTimeout(timeout)
}

func protocolProbeTimeout(runtimeType string, timeout time.Duration, defaultTimeout bool) time.Duration {
	if defaultTimeout && runtimeType == "antigravity" {
		return boundedAntigravityAuthTimeout(0)
	}
	if timeout <= 0 {
		return discoveryStageBudget
	}
	return timeout
}

func runBoundedProbe(ctx context.Context, executable string, args []string, environment map[string]string, stdin string, timeout time.Duration) (string, string, error) {
	return runBoundedProbeExchange(ctx, executable, args, environment, stdin, timeout, func(response map[string]any) (string, bool) {
		return "", protocolProbeResponseMatches("claude", response) || (response["id"] == float64(1) && (response["result"] != nil || response["error"] != nil))
	})
}

func runBoundedProbeExchange(ctx context.Context, executable string, args []string, environment map[string]string, stdin string, timeout time.Duration, onResponse func(map[string]any) (string, bool)) (string, string, error) {
	probeCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	command := exec.CommandContext(probeCtx, executable, args...)
	command.Env = environmentList(environment)
	command.Dir = environment["HOME"]
	stdout := &boundedProbeBuffer{limit: maxProbeOutputBytes}
	stderr := &boundedProbeBuffer{limit: maxProbeOutputBytes}
	if stdin == "" {
		command.Stdin = strings.NewReader(stdin)
	} else {
		input, err := command.StdinPipe()
		if err != nil {
			return "", "", err
		}
		defer input.Close()
		consumed := 0
		complete := false
		stdout.onWrite = func(output []byte) {
			if complete {
				return
			}
			for {
				end := bytes.IndexByte(output[consumed:], '\n')
				if end < 0 {
					return
				}
				line := output[consumed : consumed+end]
				consumed += end + 1
				var response map[string]any
				if json.Unmarshal(line, &response) != nil {
					continue
				}
				next, done := onResponse(response)
				if next != "" {
					if _, err := io.WriteString(input, next); err != nil {
						complete = true
						_ = input.Close()
						return
					}
				}
				if done {
					complete = true
					_ = input.Close()
					return
				}
			}
		}
		if _, err := io.WriteString(input, stdin); err != nil {
			return "", "", err
		}
	}
	command.Stdout = stdout
	command.Stderr = stderr
	err := process.Run(probeCtx, command, time.Second)
	if stdout.overflow || stderr.overflow {
		return stdout.String(), stderr.String(), errProbeOutputLimit
	}
	return stdout.String(), stderr.String(), err
}

type boundedProbeBuffer struct {
	mu       sync.Mutex
	buffer   bytes.Buffer
	limit    int
	overflow bool
	onWrite  func([]byte)
}

func (b *boundedProbeBuffer) Write(value []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	remaining := b.limit - b.buffer.Len()
	if remaining <= 0 || len(value) > remaining {
		if remaining > 0 {
			_, _ = b.buffer.Write(value[:remaining])
		}
		b.overflow = true
		return len(value), nil
	}
	written, err := b.buffer.Write(value)
	if b.onWrite != nil {
		b.onWrite(b.buffer.Bytes())
	}
	return written, err
}

func (b *boundedProbeBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

func probeRuntimeAuthentication(ctx context.Context, runtimeType, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	effectiveTimeout := boundedAuthTimeoutForRuntime(runtimeType, timeout)
	key := authProbeFlightKey(runtimeType, executable, environment, effectiveTimeout, options)
	outcome, _ := defaultAuthProbeFlight.do(ctx, key, func(flightCtx context.Context) runtimeProbeOutcome {
		return runRuntimeAuthenticationProbe(flightCtx, runtimeType, executable, environment, effectiveTimeout, options)
	})
	return outcome
}

func runRuntimeAuthenticationProbe(ctx context.Context, runtimeType, executable string, environment map[string]string, timeout time.Duration, options probeOptions) runtimeProbeOutcome {
	effectiveTimeout := boundedAuthTimeoutForRuntime(runtimeType, timeout)
	outcome := runtimeDetectionPolicies[runtimeType].authenticationProbe(ctx, executable, environment, effectiveTimeout, options)
	if runtimeType != "claude" || outcome.Status != "ready" || options.runtimeHomeRoot == "" || ctx.Err() != nil {
		return outcome
	}
	if !publishOptionalAuthScanState(ctx, runtimeType, outcome) {
		return outcome
	}
	probeCtx, cancel := context.WithTimeout(ctx, effectiveTimeout)
	defer cancel()
	err := localworkspace.VisitClaudeAuthEnvironments(probeCtx, options.runtimeHomeRoot, environment, retireClaudeResident, func(prepared map[string]string) error {
		// The host check above already proved the executable and its login
		// work. Only a definite logout in a Context home changes that result;
		// a slow or unreadable probe there proves nothing either way.
		checked := probeClaudeAuthStatus(probeCtx, executable, prepared, effectiveTimeout)
		if checked.Status == "authentication_required" {
			publishOptionalAuthScanState(ctx, runtimeType, checked)
			outcome = checked
			return errClaudeAuthStop
		}
		if checked.Status != "ready" && (checked.timedOut || probeCtx.Err() != nil) {
			if cause := context.Cause(probeCtx); cause != nil {
				return cause
			}
			return context.DeadlineExceeded
		}
		return nil
	})
	if errors.Is(err, errClaudeAuthStop) {
		return outcome
	}
	if err != nil && (errors.Is(err, context.DeadlineExceeded) || errors.Is(context.Cause(probeCtx), context.DeadlineExceeded)) {
		// Homes the budget did not reach are unknown, not failed; each
		// Operation reconciles its own home before Claude starts.
		slog.Warn("runner.runtime_auth.context_check_incomplete", "runtime_type", runtimeType)
		return outcome
	}
	if err != nil {
		return runtimeProbeOutcome{Status: "error", Code: "RUNTIME_DIAGNOSTIC_FAILED", Message: "Claude Context authentication could not be verified"}
	}
	return outcome
}
