//go:build !windows

package localmodels

import "testing"

func protectTestInstallerLockFile(*testing.T, string) {}
