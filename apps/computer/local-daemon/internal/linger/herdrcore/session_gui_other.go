//go:build !darwin

package herdrcore

import "context"

func sessionRepairSupportedPlatform() bool {
	return false
}

func defaultSessionRepairOps() SessionRepairOps {
	return SessionRepairOps{}
}

// DetectLoginSession returns nil on non-macOS platforms so status omits the
// optional macOS-specific login_session field consistently across Go and Desktop.
func DetectLoginSession(_ context.Context, _ SessionClient) (*LoginSessionStatus, error) {
	return nil, nil
}
