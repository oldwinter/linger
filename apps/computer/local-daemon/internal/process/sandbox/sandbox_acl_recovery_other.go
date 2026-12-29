//go:build !windows

package sandbox

// ConfigureWindowsACLJournalDir is a no-op on non-Windows platforms.
func ConfigureWindowsACLJournalDir(string) string { return "" }

// RecoverStaleWindowsACLLeases is a no-op on non-Windows platforms.
func RecoverStaleWindowsACLLeases() error { return nil }
