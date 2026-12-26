//go:build !darwin && !windows

package mobilegateway

import "context"

func probeOSLoopbackSystemProxy(context.Context) (systemProxyConfig, error) {
	return systemProxyConfig{}, nil
}
