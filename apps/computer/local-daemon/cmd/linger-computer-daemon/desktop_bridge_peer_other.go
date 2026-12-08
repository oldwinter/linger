//go:build !windows && !darwin && !freebsd && !dragonfly && !linux

package main

import (
	"errors"
	"net"
)

func verifyDesktopPeerUID(net.Conn) error {
	return errors.New("desktop bridge peer UID verification is unsupported on this platform")
}
