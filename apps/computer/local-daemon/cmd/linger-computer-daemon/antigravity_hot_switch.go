package main

import (
	"context"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/daemon"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider"
)

const runtimeMonitorCredentialWatchInterval = 1 * time.Second

func startAntigravityCredentialCheckChannel(
	ctx context.Context,
	resolveEnv func() map[string]string,
) <-chan struct{} {
	ch := make(chan struct{}, 1)
	provider.StartAntigravityCredentialWatcher(ctx, resolveEnv, runtimeMonitorCredentialWatchInterval, func() {
		select {
		case ch <- struct{}{}:
		default:
		}
	})
	return ch
}

func antigravityRefreshRequester(target chan<- string) func() {
	return func() {
		select {
		case target <- "antigravity":
		default:
		}
	}
}

func antigravityCredentialsChangedHandler(localDaemon *daemon.Daemon, inventory *runtimeInventory) func(string) {
	return func(runtimeType string) {
		if runtimeType != "antigravity" {
			return
		}
		if localDaemon != nil {
			localDaemon.NotifyAntigravityCredentialsChanged()
		}
		if inventory != nil && inventory.rejected != nil && inventory.rejected.InvalidateRuntime("antigravity") {
			go inventory.republish()
		}
	}
}

func antigravityCredentialSwitchHandler(localDaemon *daemon.Daemon, inventory *runtimeInventory) func(previousFingerprint, currentFingerprint string) {
	return func(previousFingerprint, currentFingerprint string) {
		if localDaemon != nil {
			localDaemon.NotifyAntigravityCredentialSwitch(previousFingerprint, currentFingerprint)
		}
		if inventory != nil && inventory.rejected != nil && inventory.rejected.InvalidateRuntimeForCredentialSwitch("antigravity", previousFingerprint, currentFingerprint) {
			go inventory.republish()
		}
	}
}
