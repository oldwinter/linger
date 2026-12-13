//go:build !darwin && !windows

package ui

import "github.com/simplexai-labs/linger/apps/web-installer/internal/audit"

func nativeDialogsSupported() bool {
	return false
}

func nativeSelectMode(current installProfile) (installProfile, error) {
	return current, nil
}

func nativeConfirmPlan(_ audit.NetworkPlan) (bool, error) {
	return true, nil
}

func nativeNotifyComplete(_, _, _ string) {}

func nativeNotifyError(_ error) {}
