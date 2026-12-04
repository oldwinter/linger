//go:build unix && !linux && !darwin && !freebsd && !dragonfly

package herdrcore

import "net"

func verifyUnixPeerUID(_ net.Conn) error {
	return nil
}
