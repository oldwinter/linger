//go:build windows

package mobilegateway

import (
	"context"

	"golang.org/x/sys/windows/registry"
)

const windowsInternetSettingsKey = `Software\Microsoft\Windows\CurrentVersion\Internet Settings`

func probeOSLoopbackSystemProxy(ctx context.Context) (systemProxyConfig, error) {
	if ctx.Err() != nil {
		return systemProxyConfig{}, ctx.Err()
	}
	key, err := registry.OpenKey(registry.CURRENT_USER, windowsInternetSettingsKey, registry.QUERY_VALUE)
	if err != nil {
		return systemProxyConfig{}, err
	}
	defer key.Close()

	enabledVal, _, err := key.GetIntegerValue("ProxyEnable")
	if err != nil || enabledVal == 0 {
		return systemProxyConfig{}, nil
	}
	proxyServer, _, err := key.GetStringValue("ProxyServer")
	if err != nil {
		return systemProxyConfig{}, err
	}
	proxyOverride, _, _ := key.GetStringValue("ProxyOverride")
	return parseWindowsInternetSettingsProxy(true, proxyServer, proxyOverride), nil
}
