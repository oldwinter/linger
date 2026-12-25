//go:build darwin

package mobilegateway

import (
	"context"
	"os/exec"
)

func probeOSLoopbackSystemProxy(ctx context.Context) (systemProxyConfig, error) {
	cmd := exec.CommandContext(ctx, "/usr/sbin/scutil", "--proxy")
	out, err := readBoundedCommandOutput(cmd, maxSystemProxyOutputBytes)
	if err != nil {
		return systemProxyConfig{}, err
	}
	return parseDarwinScutilProxy(string(out)), nil
}
