//go:build !darwin

// Non-macOS stub reporting that native macOS 14+ FloatingPIP is unavailable so
// cross-platform throttled CUA Watch PiP activates automatically.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

func isDarwinNativePipOS() bool {
	return false
}
