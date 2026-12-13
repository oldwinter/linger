//go:build windows

package main

import (
	"context"
	"errors"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/localtools"
)

var errDesktopBridgeUnsupported = errors.New("desktop control socket is unsupported on this platform")

func desktopBridgeSupported() bool {
	return false
}

type desktopBridge struct{}

func newDesktopBridge(desktopBridgeOptions) *desktopBridge {
	return &desktopBridge{}
}

func (*desktopBridge) SetComputerUseHandlers(func(string, int), func()) {}

func (*desktopBridge) SetUpdateDrainHandlers(func(string), func(), func(string)) {}

func (*desktopBridge) SetUpdateDrainSnapshotHandler(func(string) (bool, int, int)) {}

func (*desktopBridge) Start(context.Context, desktopStatusSource, func(reason string)) error {
	return errDesktopBridgeUnsupported
}

func (*desktopBridge) Close() error {
	return nil
}

func (*desktopBridge) LingerPermissions(context.Context, string, string) ([]localtools.LingerPermission, error) {
	return nil, localtools.ErrLingerBridgeUnavailable
}
