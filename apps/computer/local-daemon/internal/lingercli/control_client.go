package lingercli

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	ctrl "github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/control"
)

const (
	maxControlRequestBytes  = 64 * 1024
	maxControlResponseBytes = 4 * 1024 * 1024
)

// ControlResponse holds one HTTP response from the Local Computer Daemon
// owner-only control socket.
type ControlResponse struct {
	Status int
	Body   json.RawMessage
}

// ControlCaller invokes HTTP endpoints on the Local Daemon control socket.
type ControlCaller interface {
	Call(ctx context.Context, method, requestPath string, payload any) (ControlResponse, error)
}

// SocketControlClient calls the local daemon control socket for a state directory.
type SocketControlClient struct {
	StateDirectory string
	Timeout        time.Duration
}

// Call sends a JSON HTTP request over the owner-only control socket.
func (c *SocketControlClient) Call(ctx context.Context, method, requestPath string, payload any) (ControlResponse, error) {
	if c == nil || strings.TrimSpace(c.StateDirectory) == "" {
		return ControlResponse{}, errors.New("local daemon state directory is not configured")
	}
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete:
	default:
		return ControlResponse{}, fmt.Errorf("unsupported control method %q", method)
	}
	parsedURI, err := url.ParseRequestURI(requestPath)
	if err != nil || parsedURI.Host != "" || parsedURI.Scheme != "" || parsedURI.Path == "" || parsedURI.Path[0] != '/' {
		return ControlResponse{}, errors.New("invalid control request path")
	}
	var bodyBytes []byte
	if payload != nil {
		bodyBytes, err = json.Marshal(payload)
		if err != nil {
			return ControlResponse{}, fmt.Errorf("encode request body: %w", err)
		}
		if len(bodyBytes) > maxControlRequestBytes {
			return ControlResponse{}, errors.New("control request body is too large")
		}
	}
	timeout := c.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	callCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	transport := &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(dialCtx context.Context, _, _ string) (net.Conn, error) {
			return ctrl.Dial(dialCtx, c.StateDirectory)
		},
	}
	defer transport.CloseIdleConnections()

	req, err := http.NewRequestWithContext(callCtx, method, "http://control"+requestPath, bytes.NewReader(bodyBytes))
	if err != nil {
		return ControlResponse{}, err
	}
	if len(bodyBytes) > 0 {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := (&http.Client{Transport: transport}).Do(req)
	if err != nil {
		return ControlResponse{}, err
	}
	defer resp.Body.Close()

	data, err := io.ReadAll(io.LimitReader(resp.Body, maxControlResponseBytes+1))
	if err != nil {
		return ControlResponse{}, err
	}
	if len(data) > maxControlResponseBytes {
		return ControlResponse{}, errors.New("control response exceeded size limit")
	}
	return ControlResponse{Status: resp.StatusCode, Body: data}, nil
}

// ResolveStateDirectory locates the active Local Computer Daemon state directory.
func ResolveStateDirectory(env map[string]string) string {
	for _, key := range []string{"LINGER_STATE_DIR", "LINGER_DAEMON_STATE_DIR"} {
		if value := strings.TrimSpace(env[key]); value != "" {
			return value
		}
	}
	candidates := candidateStateDirectories(env, runtime.GOOS)
	for _, dir := range candidates {
		if hasControlEndpoint(dir) {
			return dir
		}
	}
	if len(candidates) > 0 {
		return candidates[0]
	}
	return ""
}

func candidateStateDirectories(env map[string]string, goos string) []string {
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		for _, existing := range out {
			if existing == p {
				return
			}
		}
		out = append(out, p)
	}
	for _, userData := range candidateDesktopUserDataDirs(env, goos) {
		add(filepath.Join(userData, "computer", "state"))
	}
	if lingerHome := resolveLingerHome(env); lingerHome != "" {
		add(filepath.Join(lingerHome, "computer", "state"))
		add(filepath.Join(lingerHome, "instances", "desktop", "computer", "state"))
	}
	return out
}

func candidateDesktopUserDataDirs(env map[string]string, goos string) []string {
	var out []string
	add := func(p string) {
		p = strings.TrimSpace(p)
		if p == "" {
			return
		}
		for _, existing := range out {
			if existing == p {
				return
			}
		}
		out = append(out, p)
	}
	if explicit := strings.TrimSpace(env["LINGER_DESKTOP_USER_DATA"]); explicit != "" {
		add(explicit)
	}
	home := resolveUserHome(env)
	switch goos {
	case "darwin":
		if home != "" {
			add(filepath.Join(home, "Library", "Application Support", "LingerX"))
			add(filepath.Join(home, "Library", "Application Support", "Linger"))
			add(filepath.Join(home, "Library", "Application Support", "@linger", "desktop"))
		}
	case "windows":
		if appData := strings.TrimSpace(env["APPDATA"]); appData != "" {
			add(filepath.Join(appData, "LingerX"))
			add(filepath.Join(appData, "Linger"))
		}
	default:
		if xdg := strings.TrimSpace(env["XDG_CONFIG_HOME"]); xdg != "" {
			add(filepath.Join(xdg, "LingerX"))
			add(filepath.Join(xdg, "Linger"))
		}
		if home != "" {
			add(filepath.Join(home, ".config", "LingerX"))
			add(filepath.Join(home, ".config", "Linger"))
		}
	}
	return out
}

func resolveUserHome(env map[string]string) string {
	for _, key := range []string{"HOME", "USERPROFILE"} {
		if value := strings.TrimSpace(env[key]); value != "" {
			return value
		}
	}
	if home, err := os.UserHomeDir(); err == nil {
		return home
	}
	return ""
}

func resolveLingerHome(env map[string]string) string {
	if explicit := strings.TrimSpace(env["LINGER_HOME"]); explicit != "" {
		return explicit
	}
	home := resolveUserHome(env)
	if home == "" {
		return ""
	}
	return filepath.Join(home, ".lingerx")
}

func hasControlEndpoint(stateDir string) bool {
	if sockPath, err := ctrl.SocketPath(stateDir); err == nil && sockPath != "" {
		if runtime.GOOS == "windows" {
			// On Windows, ctrl.SocketPath succeeds only when daemon.lock/owner.json
			// is present and readable for the active owner-only named pipe.
			return true
		}
		if _, statErr := os.Stat(sockPath); statErr == nil {
			return true
		}
	}
	for _, name := range []string{"control.sock", "control.addr"} {
		if _, err := os.Stat(filepath.Join(stateDir, name)); err == nil {
			return true
		}
	}
	return false
}

// formatControlError translates transport errors into actionable user messages.
func formatControlError(err error) string {
	if err == nil {
		return ""
	}
	if errors.Is(err, os.ErrNotExist) {
		return "Local Computer Daemon is not running. Start LingerX Desktop or the Local Daemon first."
	}
	return fmt.Sprintf("Failed to reach Local Computer Daemon: %v", err)
}

// parseControlErrorBody extracts a structured error message from a Daemon JSON error response.
func parseControlErrorBody(status int, body []byte) (code, message string) {
	var envelope struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
		Code    string `json:"code"`
		Message string `json:"message"`
	}
	if json.Unmarshal(body, &envelope) == nil {
		code = envelope.Error.Code
		if code == "" {
			code = envelope.Code
		}
		message = envelope.Error.Message
		if message == "" {
			message = envelope.Message
		}
	}
	if message == "" {
		message = fmt.Sprintf("local daemon returned HTTP %d", status)
	}
	return code, message
}
