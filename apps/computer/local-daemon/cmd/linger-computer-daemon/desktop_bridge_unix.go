//go:build !windows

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
	"strconv"
	"strings"
	"syscall"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/platform/privatefs"
)

const (
	desktopBridgeSocketName         = "desktop-bridge.sock"
	desktopBridgeMaxSocketPathBytes = 100
	desktopBridgeFallbackDirPrefix  = "lx-db-"
	desktopBridgeHomeDirPrefix      = ".lx-db-"
	desktopBridgeDigestHexLen       = 16
	desktopBridgeUnixSendBufBytes   = 64 * 1024
)

func desktopBridgeSupported() bool {
	return true
}

func configureDesktopBridgeConn(conn net.Conn) {
	// macOS defaults net.local.stream.sendspace to 8192 bytes (~23 status frames).
	// Raising SO_SNDBUF best-effort to 64 KiB (matching Windows Named Pipe output
	// buffer sizing) absorbs transient Desktop event-loop stalls before backpressure.
	if unixConn, ok := conn.(*net.UnixConn); ok {
		_ = unixConn.SetWriteBuffer(desktopBridgeUnixSendBufBytes)
	}
}

func desktopBridgeDefaultTokenPath(_ string, _ string) string {
	return ""
}

func normalizeDesktopBridgeSocketArg(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return ""
	}
	if absSocket, err := filepath.Abs(trimmed); err == nil {
		return absSocket
	}
	return trimmed
}

func verifyDesktopPeer(conn net.Conn) error {
	return verifyDesktopPeerUID(conn)
}

func isDesktopBridgeClosedErr(err error) bool {
	return errors.Is(err, net.ErrClosed)
}

type desktopBridgeSocketPathOptions struct {
	UID    *int
	Env    map[string]string
	TmpDir string
}

func desktopBridgeTokenPath(socketPath string) string {
	return filepath.Join(filepath.Dir(filepath.Clean(socketPath)), desktopBridgeTokenName)
}

func isDesktopBridgeFallbackDirName(base string) bool {
	return strings.HasPrefix(base, desktopBridgeFallbackDirPrefix) || strings.HasPrefix(base, desktopBridgeHomeDirPrefix)
}

// desktopBridgeSocketPath computes the private Unix domain socket path for
// Desktop <-> Daemon control. Its priority chain and hashing format match
// Desktop's desktopBridgeSocketPath() exactly:
//  1. <stateDir>/desktop-bridge.sock when within the 100-byte sun_path budget
//  2. $XDG_RUNTIME_DIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700)
//  3. $TMPDIR/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, 0700; e.g. macOS /var/folders/.../T)
//  4. $HOME/.lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock (owned, non-group/world-writable)
//  5. Last-resort sticky/private tmpDir/lx-db-<uid>-<sha256[:16]>/desktop-bridge.sock
//     only when the subdirectory either does not exist or is an owned 0700 non-symlink directory.
func desktopBridgeSocketPath(stateDirectory string, opts *desktopBridgeSocketPathOptions) (string, error) {
	absolute, err := filepath.Abs(stateDirectory)
	if err != nil {
		return "", err
	}
	colocated := filepath.Join(absolute, desktopBridgeSocketName)
	if len([]byte(colocated)) <= desktopBridgeMaxSocketPathBytes {
		return colocated, nil
	}

	uid := os.Geteuid()
	if opts != nil && opts.UID != nil {
		uid = *opts.UID
	}
	if uid < 0 {
		return "", errors.New("invalid desktop bridge user ID")
	}
	lookupEnv := os.Getenv
	if opts != nil && opts.Env != nil {
		lookupEnv = func(key string) string { return opts.Env[key] }
	}

	sum := sha256.Sum256([]byte(absolute))
	digest := hex.EncodeToString(sum[:])[:desktopBridgeDigestHexLen]
	uidStr := strconv.Itoa(uid)
	subDir := desktopBridgeFallbackDirPrefix + uidStr + "-" + digest
	homeSubDir := desktopBridgeHomeDirPrefix + uidStr + "-" + digest

	if dir, ok := validatePrivateOwnedBaseDir(lookupEnv("XDG_RUNTIME_DIR"), uid, true); ok {
		cand := filepath.Join(dir, subDir, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes {
			return cand, nil
		}
	}
	if dir, ok := validatePrivateOwnedBaseDir(lookupEnv("TMPDIR"), uid, true); ok {
		cand := filepath.Join(dir, subDir, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes {
			return cand, nil
		}
	}
	if dir, ok := validatePrivateOwnedBaseDir(lookupEnv("HOME"), uid, false); ok {
		cand := filepath.Join(dir, homeSubDir, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes {
			return cand, nil
		}
	}

	tmpRoot := "/tmp"
	if opts != nil && opts.TmpDir != "" {
		tmpRoot = opts.TmpDir
	}
	if cleanTmp, ok := validateSafeFallbackTmpRoot(tmpRoot, uid); ok {
		candParent := filepath.Join(cleanTmp, subDir)
		cand := filepath.Join(candParent, desktopBridgeSocketName)
		if len([]byte(cand)) <= desktopBridgeMaxSocketPathBytes && isReusablePrivateSubdir(candParent, uid) {
			return cand, nil
		}
	}
	return "", errors.New("no safe private directory available for desktop bridge socket")
}

func validatePrivateOwnedBaseDir(rawDir string, expectedUID int, requireOwnerOnly bool) (string, bool) {
	if rawDir == "" || strings.ContainsAny(rawDir, "\x00\r\n") || !filepath.IsAbs(rawDir) {
		return "", false
	}
	cleaned := filepath.Clean(rawDir)
	if cleaned == filepath.Dir(cleaned) {
		return "", false
	}
	info, err := os.Lstat(cleaned)
	if err != nil {
		return "", false
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || expectedUID < 0 || uint64(stat.Uid) != uint64(expectedUID) {
		return "", false
	}
	mask := os.FileMode(0o022)
	if requireOwnerOnly {
		mask = 0o077
	}
	if info.Mode().Perm()&mask != 0 {
		return "", false
	}
	return cleaned, true
}

func validateSafeFallbackTmpRoot(rawTmp string, expectedUID int) (string, bool) {
	if rawTmp == "" || strings.ContainsAny(rawTmp, "\x00\r\n") || !filepath.IsAbs(rawTmp) {
		return "", false
	}
	cleaned := filepath.Clean(rawTmp)
	if cleaned == filepath.Dir(cleaned) {
		return "", false
	}
	info, err := os.Stat(cleaned)
	if err != nil || !info.IsDir() {
		return "", false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return "", false
	}
	ownerPrivate := expectedUID >= 0 && uint64(stat.Uid) == uint64(expectedUID) && info.Mode().Perm()&0o077 == 0
	stickyDir := info.Mode()&os.ModeSticky != 0
	if !ownerPrivate && !stickyDir {
		return "", false
	}
	return cleaned, true
}

func isReusablePrivateSubdir(dir string, expectedUID int) bool {
	info, err := os.Lstat(dir)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	if err != nil {
		return false
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return false
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || expectedUID < 0 || uint64(stat.Uid) != uint64(expectedUID) {
		return false
	}
	return info.Mode().Perm()&0o077 == 0
}

func removeOwnedRegularFile(filePath string, expectedInfo os.FileInfo, expectedToken string) {
	if filePath == "" {
		return
	}
	info, err := os.Lstat(filePath)
	if err != nil {
		return
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return
	}
	stat, ok := info.Sys().(*syscall.Stat_t)
	expectedUID := os.Geteuid()
	if !ok || expectedUID < 0 || uint64(stat.Uid) != uint64(expectedUID) {
		return
	}
	if expectedInfo != nil && !os.SameFile(expectedInfo, info) {
		return
	}
	if expectedToken != "" {
		raw, readErr := os.ReadFile(filePath)
		if readErr != nil || strings.TrimSpace(string(raw)) != expectedToken {
			return
		}
	}
	_ = os.Remove(filePath)
}

func ensureOwnedPrivateDir(dir string, expectedUID int) error {
	if info, statErr := os.Lstat(dir); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 {
			return errors.New("desktop bridge socket parent directory must not be a symlink")
		}
		if !info.IsDir() {
			return errors.New("desktop bridge socket parent path is not a directory")
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || uint64(stat.Uid) != uint64(expectedUID) {
			return errors.New("desktop bridge socket parent directory is not owned by the current user")
		}
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return statErr
	}
	if err := privatefs.EnsureDir(dir); err != nil {
		return err
	}
	return privatefs.CheckPath(dir, "directory", true)
}

func bindDesktopBridge(
	ctx context.Context,
	rawSock, rawTok, token string,
) (desktopBridgeTransport, error) {
	socketPath, err := filepath.Abs(rawSock)
	if err != nil {
		return desktopBridgeTransport{}, err
	}
	tokenPath := rawTok
	if tokenPath == "" {
		tokenPath = desktopBridgeTokenPath(socketPath)
	} else {
		tokenPath, err = filepath.Abs(tokenPath)
		if err != nil {
			return desktopBridgeTransport{}, err
		}
	}

	expectedUID := os.Geteuid()
	if expectedUID < 0 {
		return desktopBridgeTransport{}, errors.New("invalid desktop bridge effective UID")
	}
	parent := filepath.Dir(socketPath)
	if err := ensureOwnedPrivateDir(parent, expectedUID); err != nil {
		return desktopBridgeTransport{}, err
	}
	tokenParent := filepath.Dir(tokenPath)
	if tokenParent != parent {
		if err := ensureOwnedPrivateDir(tokenParent, expectedUID); err != nil {
			return desktopBridgeTransport{}, err
		}
	}

	if info, statErr := os.Lstat(socketPath); statErr == nil {
		if info.Mode()&os.ModeSymlink != 0 || info.Mode()&os.ModeSocket == 0 {
			return desktopBridgeTransport{}, errors.New("desktop bridge socket path is occupied by a non-socket")
		}
		stat, ok := info.Sys().(*syscall.Stat_t)
		if !ok || uint64(stat.Uid) != uint64(expectedUID) {
			return desktopBridgeTransport{}, errors.New("desktop bridge socket path is not owned by the current user")
		}
		probeDialer := &net.Dialer{Timeout: desktopBridgeProbeTimeout}
		if probe, dialErr := probeDialer.DialContext(ctx, "unix", socketPath); dialErr == nil {
			_ = probe.Close()
			return desktopBridgeTransport{}, errDesktopBridgeInUse
		}
		if removeErr := os.Remove(socketPath); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
			return desktopBridgeTransport{}, removeErr
		}
		removeOwnedRegularFile(tokenPath, nil, "")
	} else if !errors.Is(statErr, os.ErrNotExist) {
		return desktopBridgeTransport{}, statErr
	}

	listener, err := (&net.ListenConfig{}).Listen(ctx, "unix", socketPath)
	if err != nil {
		return desktopBridgeTransport{}, err
	}
	// Defer socket removal exclusively to cleanupDesktopBridgeTransport inside
	// CleanupTransportFiles (before instanceLease.Release) so closing the
	// listener never unlinks the socket outside owned inode verification.
	if unixListener, ok := listener.(*net.UnixListener); ok {
		unixListener.SetUnlinkOnClose(false)
	}
	if err := os.Chmod(socketPath, 0o600); err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return desktopBridgeTransport{}, err
	}
	socketInfo, err := os.Lstat(socketPath)
	if err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return desktopBridgeTransport{}, fmt.Errorf("stat desktop bridge socket: %w", err)
	}
	if err := privatefs.WriteFile(tokenPath, []byte(token+"\n"), false); err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		return desktopBridgeTransport{}, fmt.Errorf("write desktop bridge auth token: %w", err)
	}
	tokenInfo, err := os.Lstat(tokenPath)
	if err != nil {
		_ = listener.Close()
		_ = os.Remove(socketPath)
		removeOwnedRegularFile(tokenPath, nil, token)
		return desktopBridgeTransport{}, fmt.Errorf("stat desktop bridge auth token: %w", err)
	}
	return desktopBridgeTransport{
		listener:   listener,
		socketPath: socketPath,
		tokenPath:  tokenPath,
		socketInfo: socketInfo,
		tokenInfo:  tokenInfo,
		tokenValue: token,
	}, nil
}

func cleanupDesktopBridgeTransport(owned desktopBridgeOwnedFiles) error {
	removeOwnedRegularFile(owned.tokenPath, owned.tokenInfo, owned.tokenValue)
	if owned.socketPath != "" {
		info, err := os.Lstat(owned.socketPath)
		if err == nil {
			stat, ok := info.Sys().(*syscall.Stat_t)
			expectedUID := os.Geteuid()
			sameOwner := ok && expectedUID >= 0 && uint64(stat.Uid) == uint64(expectedUID)
			sameSocket := owned.socketInfo == nil || os.SameFile(owned.socketInfo, info)
			if info.Mode()&os.ModeSymlink == 0 && info.Mode()&os.ModeSocket != 0 && sameOwner && sameSocket {
				if removeErr := os.Remove(owned.socketPath); removeErr != nil && !errors.Is(removeErr, os.ErrNotExist) {
					return removeErr
				}
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
		parent := filepath.Dir(owned.socketPath)
		if isDesktopBridgeFallbackDirName(filepath.Base(parent)) {
			_ = os.Remove(parent)
		}
	}
	return nil
}
