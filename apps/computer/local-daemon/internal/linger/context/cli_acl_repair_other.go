//go:build !windows

package lingercontext

// RepairLegacyManagedWindowsACLs is a no-op on non-Windows platforms.
func RepairLegacyManagedWindowsACLs(string) {}

func repairLegacyCLIDirectory(string, bool) (bool, error) {
	return false, nil
}
