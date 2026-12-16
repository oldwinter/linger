//go:build !darwin && !linux && !windows

package webaccess

import "context"

func checkDesktopAvailable(_ []string) error {
	return ErrDesktopUnavailable
}

func (windowLaunch) read(context.Context) (windowSnapshot, error) {
	return windowSnapshot{}, ErrDesktopUnavailable
}

func (proxyPeer) browserArgs(context.Context) []string { return nil }
