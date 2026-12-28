//go:build !windows

package sandbox

// HasActiveWindowsACLLease reports whether path overlaps an active Windows
// sandbox ACL lease. Non-Windows platforms do not track Windows ACL leases.
func HasActiveWindowsACLLease(string) bool {
	return false
}

// WithWindowsACLLeaseExclusion invokes fn directly on non-Windows platforms.
func WithWindowsACLLeaseExclusion(_ string, fn func() error) (bool, error) {
	if fn == nil {
		return false, nil
	}
	return false, fn()
}
