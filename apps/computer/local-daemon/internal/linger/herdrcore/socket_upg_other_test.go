//go:build !unix

package herdrcore

import "testing"

func testSocketUsesVerifiedLinuxUPG(_ *testing.T, _ string) bool {
	return false
}

func testValidateUnixSocketWithUPG(socketPath string, _ func(uid, gid uint32) bool) error {
	return validateUnixSocket(socketPath)
}
