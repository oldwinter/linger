// Package herdrcore is the Local Computer's client for herdr-core (hc), the
// cross-platform persistent terminal and remote execution runtime.
//
// It speaks herdr-core's JSON-RPC 2.0 OpenRPC protocol (generation 1) in both
// newline-delimited mode and multiplexed framed binary mode over either the
// local Unix domain socket or `hc connect` stdio tunneling, exposes a framed
// PTY attach session, watches ordered `events.subscribe` streams for blocked,
// finished, and errored agents, and delivers pre-checked answers to blocked
// terminals.
package herdrcore

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"runtime"
	"strings"
	"time"
	"unicode"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/process"
)

// DefaultSession is the session name herdr-core uses when HC_SESSION is unset.
const DefaultSession = "default"

// TransportKind identifies how Client connects to herdr-core.
type TransportKind string

const (
	// TransportUnixSocket dials herdr-core's local Unix domain socket directly.
	TransportUnixSocket TransportKind = "unix"
	// TransportConnectStdio tunnels the protocol through `hc connect` stdin/stdout,
	// used on Windows and in environments without a local Unix socket path.
	TransportConnectStdio TransportKind = "connect_stdio"
)

// Installation describes a discovered herdr-core (hc) binary and its default
// session transport.
type Installation struct {
	Executable  string
	Socket      string
	Session     string
	Transport   TransportKind
	stateSocket string
	environment []string
}

// Locate finds hc or herdr-core on the user's terminal PATH and resolves its
// session and transport. environment must already carry the user's terminal
// PATH; nothing comes from a wire request.
func Locate(environment map[string]string) (Installation, bool) {
	return locateForOS(runtime.GOOS, environment)
}

func locateForOS(goos string, environment map[string]string) (Installation, bool) {
	return locateForOSWith(goos, environment, os.Stat)
}

func locateForOSWith(goos string, environment map[string]string, stat func(string) (os.FileInfo, error)) (Installation, bool) {
	pathValue := lookupEnv(goos, environment, "PATH")
	executable := findExecutableWith(goos, pathValue, stat)
	if executable == "" {
		return Installation{}, false
	}
	session := sessionNameForOS(goos, environment)
	envSlice := herdrCoreEnvSlice(goos, environment)
	if goos == "windows" {
		return Installation{
			Executable:  executable,
			Session:     session,
			Transport:   TransportConnectStdio,
			stateSocket: resolveStateSocketForOS(goos, environment, session),
			environment: envSlice,
		}, true
	}
	socket := socketPathForOS(goos, environment)
	transport := TransportUnixSocket
	if socket == "" {
		transport = TransportConnectStdio
	}
	return Installation{
		Executable:  executable,
		Socket:      socket,
		Session:     session,
		Transport:   transport,
		stateSocket: resolveStateSocketForOS(goos, environment, session),
		environment: envSlice,
	}, true
}

// SessionName returns the herdr-core session selected by HC_SESSION, else
// config.toml, falling back to DefaultSession when unset or invalid.
func SessionName(environment map[string]string) string {
	return sessionNameForOS(runtime.GOOS, environment)
}

func sessionNameForOS(goos string, environment map[string]string) string {
	if session := strings.TrimSpace(lookupEnv(goos, environment, "HC_SESSION")); isValidSessionName(session) {
		return session
	}
	if cfg := ReadConfigTOML(goos, environment); isValidSessionName(cfg.Session) {
		return cfg.Session
	}
	return DefaultSession
}

func isValidSessionName(session string) bool {
	if session == "" || len(session) > 128 || session == "." || session == ".." || strings.HasPrefix(session, "-") {
		return false
	}
	if strings.ContainsAny(session, `/\`) || strings.ContainsFunc(session, unicode.IsControl) {
		return false
	}
	return true
}

// SocketPath checks HC_SOCKET first, then config.toml socket override, then
// the current core's runtime socket, else config.toml state_dir /
// $XDG_STATE_HOME/herdr-core/<session>/<session>.sock, else
// $HOME/.local/state/herdr-core/<session>/<session>.sock.
func SocketPath(environment map[string]string) string {
	return socketPathForOS(runtime.GOOS, environment)
}

func socketPathForOS(goos string, environment map[string]string) string {
	if path := strings.TrimSpace(lookupEnv(goos, environment, "HC_SOCKET")); isSafeStateAbsForOS(goos, path) {
		return path
	}
	cfg := ReadConfigTOML(goos, environment)
	if isSafeStateAbsForOS(goos, cfg.Socket) {
		return cfg.Socket
	}
	session := sessionNameForOS(goos, environment)
	run := strings.TrimSpace(lookupEnv(goos, environment, "XDG_RUNTIME_DIR"))
	if run == "" && isSafeStateAbsForOS(goos, cfg.RuntimeDir) {
		run = cfg.RuntimeDir
	}
	if run == "" && goos == "linux" {
		run = fmt.Sprintf("/run/user/%d", os.Getuid())
	}
	if isSafeStateAbsForOS(goos, run) {
		socket := joinStatePathForOS(goos, run, "herdr-core", session+".sock")
		if validateUnixSocket(socket) == nil {
			return socket
		}
	}
	if isSafeStateAbsForOS(goos, cfg.StateDir) {
		return joinStatePathForOS(goos, cfg.StateDir, "herdr-core", session, session+".sock")
	}
	if state := strings.TrimSpace(lookupEnv(goos, environment, "XDG_STATE_HOME")); isSafeStateAbsForOS(goos, state) {
		return joinStatePathForOS(goos, state, "herdr-core", session, session+".sock")
	}
	if home := strings.TrimSpace(lookupEnv(goos, environment, "HOME")); isSafeStateAbsForOS(goos, home) {
		return joinStatePathForOS(goos, home, ".local", "state", "herdr-core", session, session+".sock")
	}
	return ""
}

// Version runs the read-only `hc --version` (or `herdr-core --version`) probe.
func (i Installation) Version(ctx context.Context) string {
	if i.Executable == "" {
		return ""
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, i.Executable, "--version")
	process.HideWindow(cmd)
	hideSubprocessWindow(cmd)
	output, err := cmd.Output()
	if err != nil {
		return ""
	}
	text := strings.TrimSpace(string(output))
	text = strings.TrimPrefix(text, "herdr-core")
	text = strings.TrimPrefix(text, "hc")
	return strings.TrimSpace(text)
}

// Running reports whether a safe Unix-socket herdr-core server socket currently
// exists on disk. For TransportConnectStdio installations (such as Windows),
// use ProbeStatus so no core is accidentally started.
func (i Installation) Running() bool {
	if i.Transport != TransportUnixSocket || i.Socket == "" {
		return false
	}
	return validateUnixSocket(i.Socket) == nil
}

// ProbeStatus queries server.status without starting a stopped core. On Unix
// sockets it checks socket presence before dialing; on connect_stdio (Windows)
// it first verifies that existing daemon state files (socket, pipe, pid, or
// lock) are present before invoking `hc server status --json`, because
// hc 0.1.21+ auto-starts a daemon when probed against an uninitialized state
// directory.
func (i Installation) ProbeStatus(ctx context.Context) (*StatusResult, error) {
	if i.Transport == TransportUnixSocket {
		if !i.Running() {
			return nil, os.ErrNotExist
		}
		status, err := i.Client().ServerStatus(ctx)
		if err != nil {
			return nil, err
		}
		return &status, nil
	}
	if i.Executable == "" {
		return nil, errors.New("herdr-core executable is not configured")
	}
	if !i.hasExistingState() {
		return nil, os.ErrNotExist
	}
	probeCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := exec.CommandContext(probeCtx, i.Executable, "server", "status", "--json")
	process.HideWindow(cmd)
	hideSubprocessWindow(cmd)
	if i.Session != "" && i.Session != DefaultSession {
		cmd.Env = append(os.Environ(), "HC_SESSION="+i.Session)
	}
	output, err := cmd.Output()
	if err != nil {
		return nil, fmt.Errorf("probe herdr-core status: %w", err)
	}
	var status StatusResult
	if err := json.Unmarshal(output, &status); err != nil {
		return nil, fmt.Errorf("decode herdr-core status: %w", err)
	}
	return &status, nil
}

func (i Installation) hasExistingState() bool {
	session := i.Session
	if !isValidSessionName(session) {
		session = DefaultSession
	}
	socketPath := i.stateSocket
	if socketPath == "" {
		socketPath = resolveStateSocketForOS(runtime.GOOS, osEnvMap(), session)
	}
	return hasExistingHerdrCoreStateWith(runtime.GOOS, socketPath, session, func(candidate string) bool {
		_, err := os.Stat(candidate)
		return err == nil
	})
}

func osEnvMap() map[string]string {
	raw := os.Environ()
	env := make(map[string]string, len(raw))
	for _, entry := range raw {
		if key, val, ok := strings.Cut(entry, "="); ok {
			env[key] = val
		}
	}
	return env
}

func isSafeStateAbsForOS(goos, candidate string) bool {
	if candidate == "" || len(candidate) > 4096 || strings.ContainsFunc(candidate, unicode.IsControl) {
		return false
	}
	if goos == "windows" {
		// Require local drive-absolute paths; reject relative, UNC, and device paths.
		return len(candidate) >= 3 &&
			((candidate[0] >= 'a' && candidate[0] <= 'z') || (candidate[0] >= 'A' && candidate[0] <= 'Z')) &&
			candidate[1] == ':' &&
			(candidate[2] == '\\' || candidate[2] == '/')
	}
	return strings.HasPrefix(candidate, "/") && !strings.HasPrefix(candidate, "//")
}

func joinStatePathForOS(goos string, parts ...string) string {
	if goos != "windows" {
		return path.Join(parts...)
	}
	if len(parts) > 0 && strings.HasPrefix(parts[0], "/") && !strings.HasPrefix(parts[0], "//") {
		return path.Join(parts...)
	}
	var cleaned []string
	uncPrefix := len(parts) > 0 && (strings.HasPrefix(parts[0], `\\`) || strings.HasPrefix(parts[0], "//"))
	rootedBackslash := len(parts) > 0 && strings.HasPrefix(parts[0], `\`)
	for index, part := range parts {
		normalized := strings.ReplaceAll(part, "/", `\`)
		trimmed := strings.TrimRight(normalized, `\`)
		if index > 0 {
			trimmed = strings.TrimLeft(trimmed, `\`)
		}
		if trimmed != "" {
			cleaned = append(cleaned, trimmed)
		}
	}
	joined := strings.Join(cleaned, `\`)
	if uncPrefix {
		if joined == "" || !strings.HasPrefix(joined, `\\`) {
			return `\\` + strings.TrimLeft(joined, `\`)
		}
		return joined
	}
	if rootedBackslash && !strings.HasPrefix(joined, `\`) {
		return `\` + joined
	}
	return joined
}

func dirStatePathForOS(goos, fullPath string) string {
	if goos != "windows" {
		return filepath.Dir(fullPath)
	}
	idx := strings.LastIndexAny(fullPath, `\/`)
	if idx <= 0 {
		return ""
	}
	return fullPath[:idx]
}

func resolveStateSocketForOS(goos string, environment map[string]string, session string) string {
	if !isValidSessionName(session) {
		session = DefaultSession
	}
	if override := strings.TrimSpace(lookupEnv(goos, environment, "HC_SOCKET")); isSafeStateAbsForOS(goos, override) {
		return override
	}
	cfg := ReadConfigTOML(goos, environment)
	if isSafeStateAbsForOS(goos, cfg.Socket) {
		return cfg.Socket
	}
	if isSafeStateAbsForOS(goos, cfg.StateDir) {
		return joinStatePathForOS(goos, cfg.StateDir, "herdr-core", session, session+".sock")
	}
	if goos == "windows" {
		localAppData := strings.TrimSpace(lookupEnv(goos, environment, "LOCALAPPDATA"))
		if !isSafeStateAbsForOS(goos, localAppData) {
			home := strings.TrimSpace(lookupEnv(goos, environment, "USERPROFILE"))
			if !isSafeStateAbsForOS(goos, home) {
				home = strings.TrimSpace(lookupEnv(goos, environment, "HOME"))
			}
			if !isSafeStateAbsForOS(goos, home) {
				return ""
			}
			localAppData = joinStatePathForOS(goos, home, "AppData", "Local")
		}
		return joinStatePathForOS(goos, localAppData, "herdr-core", session, session+".sock")
	}
	if xdg := strings.TrimSpace(lookupEnv(goos, environment, "XDG_STATE_HOME")); isSafeStateAbsForOS(goos, xdg) {
		return joinStatePathForOS(goos, xdg, "herdr-core", session, session+".sock")
	}
	if home := strings.TrimSpace(lookupEnv(goos, environment, "HOME")); isSafeStateAbsForOS(goos, home) {
		return joinStatePathForOS(goos, home, ".local", "state", "herdr-core", session, session+".sock")
	}
	return ""
}

func stateFileCandidatesForOS(goos, socketPath, session string) []string {
	if socketPath == "" {
		return nil
	}
	if !isValidSessionName(session) {
		session = DefaultSession
	}
	stateDir := dirStatePathForOS(goos, socketPath)
	if stateDir == "" {
		return nil
	}
	candidates := []string{
		socketPath,
		joinStatePathForOS(goos, stateDir, session+".pid"),
		joinStatePathForOS(goos, stateDir, "server.pid"),
		joinStatePathForOS(goos, stateDir, "pid"),
		joinStatePathForOS(goos, stateDir, session+".lock"),
		joinStatePathForOS(goos, stateDir, "server.lock"),
		joinStatePathForOS(goos, stateDir, "lock"),
	}
	if goos == "windows" {
		candidates = append(candidates, joinStatePathForOS(goos, stateDir, session+".pipe"))
	}
	return candidates
}

func hasExistingHerdrCoreStateWith(goos, socketPath, session string, exists func(string) bool) bool {
	for _, candidate := range stateFileCandidatesForOS(goos, socketPath, session) {
		if exists(candidate) {
			return true
		}
	}
	return false
}

// Client returns a Client configured to talk to this Installation.
func (i Installation) Client() *Client {
	var envCopy []string
	if len(i.environment) > 0 {
		envCopy = append([]string(nil), i.environment...)
	}
	return &Client{
		Socket:          i.Socket,
		Executable:      i.Executable,
		Session:         i.Session,
		Environment:     envCopy,
		UseConnectStdio: i.Transport == TransportConnectStdio,
	}
}

func herdrCoreEnvSlice(goos string, environment map[string]string) []string {
	if len(environment) == 0 {
		return nil
	}
	keys := []string{
		"PATH",
		"HC_SOCKET",
		"HC_SESSION",
		"HC_CONFIG",
		"HC_INSTALL_DIR",
		"XDG_STATE_HOME",
		"XDG_CONFIG_HOME",
		"XDG_RUNTIME_DIR",
		"LOCALAPPDATA",
		"APPDATA",
	}
	var out []string
	for _, key := range keys {
		if val := strings.TrimSpace(lookupEnv(goos, environment, key)); val != "" {
			out = append(out, key+"="+val)
		}
	}
	return out
}

func findExecutableWith(goos, pathEnv string, stat func(string) (os.FileInfo, error)) string {
	names := []string{"hc", "herdr-core"}
	if goos == "windows" {
		names = []string{"hc.exe", "herdr-core.exe", "hc", "herdr-core"}
	}
	for _, directory := range splitPathList(goos, pathEnv) {
		if !isAbsForOS(goos, directory) {
			continue
		}
		for _, name := range names {
			candidate := joinStatePathForOS(goos, directory, name)
			if !isAbsForOS(goos, candidate) {
				continue
			}
			info, err := stat(candidate)
			if err != nil || !info.Mode().IsRegular() {
				continue
			}
			if goos != "windows" && info.Mode().Perm()&0o111 == 0 {
				continue
			}
			return candidate
		}
	}
	return ""
}

func lookupEnv(goos string, environment map[string]string, key string) string {
	if value, ok := environment[key]; ok {
		return value
	}
	if goos != "windows" {
		return ""
	}
	for name, value := range environment {
		if strings.EqualFold(name, key) {
			return value
		}
	}
	return ""
}

func splitPathList(goos, pathEnv string) []string {
	if pathEnv == "" {
		return nil
	}
	if goos == "windows" {
		return strings.Split(pathEnv, ";")
	}
	return strings.Split(pathEnv, ":")
}

func isWindowsUNCPath(candidate string) bool {
	if !strings.HasPrefix(candidate, `\\`) && !strings.HasPrefix(candidate, "//") {
		return false
	}
	rest := candidate[2:]
	if rest == "" || rest[0] == '\\' || rest[0] == '/' {
		return false
	}
	sep := strings.IndexAny(rest, `\/`)
	if sep <= 0 {
		return false
	}
	share := rest[sep+1:]
	return share != "" && share[0] != '\\' && share[0] != '/'
}

func isAbsForOS(goos, candidate string) bool {
	if candidate == "" {
		return false
	}
	if strings.Trim(candidate, `\/`) == "" {
		return goos != "windows" && strings.HasPrefix(candidate, "/")
	}
	if goos == "windows" {
		if len(candidate) >= 3 && ((candidate[0] >= 'a' && candidate[0] <= 'z') || (candidate[0] >= 'A' && candidate[0] <= 'Z')) && candidate[1] == ':' && (candidate[2] == '\\' || candidate[2] == '/') {
			return true
		}
		if isWindowsUNCPath(candidate) {
			return true
		}
		if strings.HasPrefix(candidate, `\\`) || strings.HasPrefix(candidate, "//") {
			return false
		}
		return runtime.GOOS != "windows" && filepath.IsAbs(candidate)
	}
	return strings.HasPrefix(candidate, "/")
}
