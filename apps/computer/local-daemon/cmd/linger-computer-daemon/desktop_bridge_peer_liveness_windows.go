//go:build windows

package main

import (
	"net"
	"os"

	"golang.org/x/sys/windows"
)

func inspectDesktopPeer(conn net.Conn) desktopPeerIdentity {
	fdConn, ok := conn.(interface{ Fd() uintptr })
	if !ok {
		return desktopPeerIdentity{}
	}
	var pid uint32
	if err := windows.GetNamedPipeClientProcessId(windows.Handle(fdConn.Fd()), &pid); err != nil || pid <= 1 {
		return desktopPeerIdentity{}
	}
	ident, ok := inspectWindowsPeerProcess(int(pid))
	if !ok {
		return desktopPeerIdentity{PID: int(pid)}
	}
	return ident
}

func isDesktopPeerAlive(peer desktopPeerIdentity) bool {
	if peer.PID <= 1 || peer.PID == os.Getpid() {
		return false
	}
	current, ok := inspectWindowsPeerProcess(peer.PID)
	if !ok || current.PID != peer.PID {
		return false
	}
	if peer.StartTime != "" && current.StartTime != peer.StartTime {
		return false
	}
	return true
}
