//go:build darwin

package main

import (
	"fmt"
	"net"
	"os"

	"golang.org/x/sys/unix"
)

const desktopBridgeDarwinProcZombie = 5

func inspectDesktopPeer(conn net.Conn) desktopPeerIdentity {
	unixConn, ok := conn.(*net.UnixConn)
	if !ok {
		return desktopPeerIdentity{}
	}
	rawConn, err := unixConn.SyscallConn()
	if err != nil {
		return desktopPeerIdentity{}
	}
	var pid int
	var sockErr error
	if err := rawConn.Control(func(fd uintptr) {
		pid, sockErr = unix.GetsockoptInt(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERPID)
	}); err != nil || sockErr != nil || pid <= 1 {
		return desktopPeerIdentity{}
	}
	ident, ok := inspectDarwinPeerProcess(pid)
	if !ok {
		return desktopPeerIdentity{PID: pid}
	}
	return ident
}

func isDesktopPeerAlive(peer desktopPeerIdentity) bool {
	if peer.PID <= 1 || peer.PID == os.Getpid() {
		return false
	}
	current, ok := inspectDarwinPeerProcess(peer.PID)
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

func inspectDarwinPeerProcess(pid int) (desktopPeerIdentity, bool) {
	if pid <= 1 {
		return desktopPeerIdentity{}, false
	}
	procs, err := unix.SysctlKinfoProcSlice("kern.proc.pid", pid)
	if err != nil || len(procs) == 0 {
		return desktopPeerIdentity{}, false
	}
	kp := &procs[0]
	if int(kp.Proc.P_pid) != pid || kp.Proc.P_stat == desktopBridgeDarwinProcZombie {
		return desktopPeerIdentity{}, false
	}
	return desktopPeerIdentity{
		PID:       pid,
		UID:       int(kp.Eproc.Ucred.Uid),
		HasUID:    true,
		StartTime: fmt.Sprintf("%d.%06d", kp.Proc.P_starttime.Sec, kp.Proc.P_starttime.Usec),
	}, true
}
