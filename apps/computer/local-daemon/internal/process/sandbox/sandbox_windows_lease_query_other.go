//go:build !windows

package sandbox

// HasActiveWindowsACLLease reports whether path or fileIDs overlap an active
// Windows sandbox ACL lease. Non-Windows platforms do not track Windows ACL
// leases.
func HasActiveWindowsACLLease(string, ...WindowsFileIdentity) bool {
	return false
}

// WithWindowsACLLeaseExclusion invokes fn directly on non-Windows platforms.
func WithWindowsACLLeaseExclusion(_ string, fn func() error) (bool, error) {
	if fn == nil {
		return false, nil
	}
	return false, fn()
}

// WithWindowsACLLeaseExclusionWithFileIDs invokes fn directly on non-Windows platforms.
func WithWindowsACLLeaseExclusionWithFileIDs(_ string, _ []WindowsFileIdentity, fn func() error) (bool, error) {
	if fn == nil {
		return false, nil
	}
	return false, fn()
}

// WithWindowsACLLeaseExclusionScoped invokes fn directly on non-Windows platforms.
func WithWindowsACLLeaseExclusionScoped(_ string, _ []WindowsFileIdentity, fn func(hasActiveFileID func(WindowsFileIdentity) bool) error) (bool, error) {
	if fn == nil {
		return false, nil
	}
	return false, fn(func(WindowsFileIdentity) bool { return false })
}
