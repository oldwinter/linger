//go:build darwin

package mobilegateway

import (
	"context"
	"os/exec"
)

func probeOSLoopbackSystemProxy(ctx context.Context) (systemProxyConfig, error) {
	out, err := exec.CommandContext(ctx, "/usr/sbin/scutil", "--proxy").Output()
	if err != nil {
		return systemProxyConfig{}, err
	}
	return parseDarwinScutilProxy(string(out)), nil
}
