//go:build darwin

// macOS version probe for native ScreenCaptureKit FloatingPIP capability.
// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone,
// ref b2511c5411ecae7a0f8262b4f86868805a6c8c7c).

package localtools

import (
	"strconv"
	"strings"
	"syscall"
)

// macOSProductVersionFn is a test seam; production reads kern.osproductversion
// directly via sysctl with zero subprocess spawns or TCC prompts.
var macOSProductVersionFn = func() string {
	ver, err := syscall.Sysctl("kern.osproductversion")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(ver)
}

func parseMacOSMajorVersion(raw string) int {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0
	}
	head, _, _ := strings.Cut(trimmed, ".")
	major, err := strconv.Atoi(head)
	if err != nil || major < 0 {
		return 0
	}
	return major
}

func isDarwinNativePipOS() bool {
	return parseMacOSMajorVersion(macOSProductVersionFn()) >= 14
}
