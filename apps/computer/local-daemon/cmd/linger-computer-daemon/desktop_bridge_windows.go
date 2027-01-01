//go:build windows

package main

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"

	"github.com/Microsoft/go-winio"
)

const (
	desktopBridgePipePrefix     = `\\.\pipe\`
	desktopBridgePipeNamePrefix = `\\.\pipe\linger-desktop-bridge-`
	desktopBridgePipeDigestLen  = 32
)

func desktopBridgeSupported() bool {
	return true
}

func configureDesktopBridgeConn(net.Conn) {
	// Named Pipe OutputBufferSize is already configured to 65536 on winio.ListenPipe.
}

func isWindowsNamedPipePath(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) <= len(desktopBridgePipePrefix) {
		return false
	}
	if !strings.EqualFold(trimmed[:len(desktopBridgePipePrefix)], desktopBridgePipePrefix) {
		return false
	}
	name := trimmed[len(desktopBridgePipePrefix):]
	if name == "" || strings.ContainsAny(name, `\/`+"\x00\r\n") {
		return false
	}
	return true
}

// desktopBridgeSocketPath returns the deterministic Owner-ACL Windows Named Pipe
// path for a daemon state directory, matching Desktop's desktopBridgeSocketPath()
// byte-for-byte.
func desktopBridgeSocketPath(stateDirectory string) (string, error) {
	absolute, err := filepath.Abs(stateDirectory)
	if err != nil {
		return "", err
	}
	normalized := strings.ToLower(filepath.ToSlash(absolute))
	sum := sha256.Sum256([]byte(normalized))
	return desktopBridgePipeNamePrefix + hex.EncodeToString(sum[:])[:desktopBridgePipeDigestLen], nil
}

func desktopBridgeDefaultTokenPath(_ string, stateDir string) string {
	trimmed := strings.TrimSpace(stateDir)
	if trimmed == "" {
		return ""
	}
	return filepath.Join(trimmed, desktopBridgeTokenName)
}

func normalizeDesktopBridgeSocketArg(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || isWindowsNamedPipePath(trimmed) {
		return trimmed
	}
	if absSocket, err := filepath.Abs(trimmed); err == nil {
		return absSocket
	}
	return trimmed
}

func verifyDesktopPeer(_ net.Conn) error {
	// Windows Named Pipe DACL (windowsBridgePipeSDDL) enforces same-user access
	// at kernel open time, and the NDJSON hello handshake validates the 256-bit
	// auth token stored in the Owner-ACL token file.
	return nil
}

func isDesktopBridgeClosedErr(err error) bool {
	return errors.Is(err, net.ErrClosed) ||
		errors.Is(err, winio.ErrFileClosed) ||
		errors.Is(err, winio.ErrPipeListenerClosed)
}

func probeWindowsDesktopBridgePipe(ctx context.Context, pipePath string) bool {
	probeCtx, cancel := context.WithTimeout(ctx, desktopBridgeProbeTimeout)
	defer cancel()
	probe, err := winio.DialPipeContext(probeCtx, pipePath)
	if err != nil {
		return false
	}
	_ = probe.Close()
	return true
}

func bindDesktopBridge(
	ctx context.Context,
	rawPipe, rawToken, authToken string,
) (desktopBridgeTransport, error) {
	pipePath := strings.TrimSpace(rawPipe)
	if !isWindowsNamedPipePath(pipePath) {
		return desktopBridgeTransport{}, errors.New("desktop bridge socket on Windows must be a local named pipe path")
	}
	tokenPath := strings.TrimSpace(rawToken)
	if tokenPath == "" {
		return desktopBridgeTransport{}, errors.New("desktop bridge token path is required on Windows")
	}
	var err error
	tokenPath, err = filepath.Abs(tokenPath)
	if err != nil {
		return desktopBridgeTransport{}, err
	}
	if err := ensureWindowsBridgeTokenDir(filepath.Dir(tokenPath)); err != nil {
		return desktopBridgeTransport{}, err
	}
	if probeWindowsDesktopBridgePipe(ctx, pipePath) {
		return desktopBridgeTransport{}, errDesktopBridgeInUse
	}
	descriptor, err := windowsBridgePipeSDDL()
	if err != nil {
		return desktopBridgeTransport{}, fmt.Errorf("desktop bridge pipe security descriptor: %w", err)
	}
	listener, err := winio.ListenPipe(pipePath, &winio.PipeConfig{
		SecurityDescriptor: descriptor,
		InputBufferSize:    65536,
		OutputBufferSize:   65536,
	})
	if err != nil {
		if probeWindowsDesktopBridgePipe(ctx, pipePath) {
			return desktopBridgeTransport{}, errDesktopBridgeInUse
		}
		return desktopBridgeTransport{}, err
	}
	if err := writeWindowsBridgeToken(tokenPath, authToken); err != nil {
		_ = listener.Close()
		return desktopBridgeTransport{}, fmt.Errorf("write windows desktop bridge auth token: %w", err)
	}
	tokenInfo, err := os.Lstat(tokenPath)
	if err != nil {
		_ = listener.Close()
		_ = removeWindowsBridgeToken(tokenPath, nil, authToken)
		return desktopBridgeTransport{}, fmt.Errorf("stat windows desktop bridge auth token: %w", err)
	}
	return desktopBridgeTransport{
		listener:   listener,
		socketPath: pipePath,
		tokenPath:  tokenPath,
		tokenInfo:  tokenInfo,
		tokenValue: authToken,
	}, nil
}

func cleanupDesktopBridgeTransport(owned desktopBridgeOwnedFiles) error {
	if owned.tokenPath == "" {
		return nil
	}
	return removeWindowsBridgeToken(owned.tokenPath, owned.tokenInfo, owned.tokenValue)
}
