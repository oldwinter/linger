//go:build darwin

package mobilegateway

import (
	"context"
	"errors"
	"io"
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

func readBoundedCommandOutput(cmd *exec.Cmd, maxBytes int64) ([]byte, error) {
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	cmd.Stderr = io.Discard
	if err := cmd.Start(); err != nil {
		return nil, err
	}
	out, readErr := readBoundedReader(stdout, maxBytes)
	if errors.Is(readErr, errSystemProxyOutputTooLarge) {
		_ = stdout.Close()
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
		}
		_ = cmd.Wait()
		return nil, errSystemProxyOutputTooLarge
	}
	waitErr := cmd.Wait()
	if readErr != nil {
		return nil, readErr
	}
	if waitErr != nil {
		return nil, waitErr
	}
	return out, nil
}
