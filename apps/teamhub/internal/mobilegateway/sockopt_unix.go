//go:build darwin || linux

package mobilegateway

import (
	"net"

	"golang.org/x/sys/unix"
)

// tcpNotSentLowatBytes caps unsent bytes queued in the kernel TCP send buffer
// on Darwin and Linux so control and interactive frames never sit behind
// megabytes of buffered bulk download data, and backpressure surfaces early.
const tcpNotSentLowatBytes = 128 * 1024

func configureTCPSendBuffer(conn *net.TCPConn) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	var setErr error
	if err := raw.Control(func(fd uintptr) {
		setErr = unix.SetsockoptInt(int(fd), unix.IPPROTO_TCP, unix.TCP_NOTSENT_LOWAT, tcpNotSentLowatBytes)
	}); err != nil {
		return err
	}
	return setErr
}
