//go:build !darwin && !linux && !windows

package main

import "net"

func inspectDesktopPeer(net.Conn) desktopPeerIdentity {
	return desktopPeerIdentity{}
}

func isDesktopPeerAlive(desktopPeerIdentity) bool {
	return false
}
