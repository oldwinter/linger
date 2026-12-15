//go:build linux

package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"

	"golang.org/x/sys/unix"
)

func readDesktopPeerUcred(conn net.Conn) (*unix.Ucred, error) {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return nil, errors.New("desktop bridge connection is not a Unix domain socket")
	}
	rawConn, err := unixConn.SyscallConn()
	if err != nil {
		return nil, fmt.Errorf("inspect desktop bridge peer: %w", err)
	}
	var cred *unix.Ucred
	var sockErr error
	if err := rawConn.Control(func(fd uintptr) {
		cred, sockErr = unix.GetsockoptUcred(int(fd), unix.SOL_SOCKET, unix.SO_PEERCRED)
	}); err != nil {
		return nil, fmt.Errorf("query desktop bridge peer credentials: %w", err)
	}
	if sockErr != nil {
		return nil, fmt.Errorf("read desktop bridge SO_PEERCRED: %w", sockErr)
	}
	return cred, nil
}

// verifyDesktopPeerUID verifies that the Unix domain socket peer belongs to the
// current effective UID via SO_PEERCRED.
func verifyDesktopPeerUID(conn net.Conn) error {
	cred, err := readDesktopPeerUcred(conn)
	if err != nil {
		return err
	}
	expectedEUID := os.Geteuid()
	if cred == nil || expectedEUID < 0 || uint64(cred.Uid) != uint64(expectedEUID) {
		return errors.New("desktop bridge peer UID does not match current user")
	}
	return nil
}

func inspectDesktopPeer(conn net.Conn) desktopPeerIdentity {
	cred, err := readDesktopPeerUcred(conn)
	if err != nil || cred == nil || cred.Pid <= 1 {
		return desktopPeerIdentity{}
	}
	pid := int(cred.Pid)
	ident, ok := inspectLinuxPeerProcess(pid)
	if !ok {
		return desktopPeerIdentity{PID: pid, UID: int(cred.Uid), HasUID: true}
	}
	return ident
}

func isDesktopPeerAlive(peer desktopPeerIdentity) bool {
	if peer.PID <= 1 || peer.PID == os.Getpid() {
		return false
	}
	current, ok := inspectLinuxPeerProcess(peer.PID)
	if !ok || current.PID != peer.PID {
		return false
	}
	if peer.HasUID && current.UID != peer.UID {
		return false
	}
	if peer.StartTime != "" && current.StartTime != peer.StartTime {
		return false
	}
	return true
}

func inspectLinuxPeerProcess(pid int) (desktopPeerIdentity, bool) {
	if pid <= 1 {
		return desktopPeerIdentity{}, false
	}
	statBytes, err := os.ReadFile(fmt.Sprintf("/proc/%d/stat", pid))
	if err != nil {
		return desktopPeerIdentity{}, false
	}
	statusBytes, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", pid))
	if err != nil {
		return desktopPeerIdentity{}, false
	}
	statText := string(statBytes)
	end := strings.LastIndexByte(statText, ')')
	if end < 0 {
		return desktopPeerIdentity{}, false
	}
	fields := strings.Fields(statText[end+1:])
	if len(fields) <= 19 || fields[0] == "Z" {
		return desktopPeerIdentity{}, false
	}
	started := fields[19]
	if _, err := strconv.ParseUint(started, 10, 64); err != nil {
		return desktopPeerIdentity{}, false
	}
	euid, ok := parseLinuxPeerStatusEUID(string(statusBytes))
	if !ok {
		return desktopPeerIdentity{}, false
	}
	return desktopPeerIdentity{
		PID:       pid,
		UID:       euid,
		HasUID:    true,
		StartTime: started,
	}, true
}

func parseLinuxPeerStatusEUID(statusText string) (int, bool) {
	for _, line := range strings.Split(statusText, "\n") {
		if !strings.HasPrefix(line, "Uid:") {
			continue
		}
		parts := strings.Fields(line)
		if len(parts) != 5 {
			return 0, false
		}
		euid, err := strconv.Atoi(parts[2])
		if err != nil {
			return 0, false
		}
		return euid, true
	}
	return 0, false
}
