//go:build !darwin

package herdrcore

import (
	"context"
	"runtime"
)

func sessionRepairSupportedPlatform() bool {
	return false
}

func defaultSessionRepairOps() SessionRepairOps {
	return SessionRepairOps{
		Detect: func(_ context.Context, _ SessionClient) (SessionProbeResult, error) {
			return SessionProbeResult{
				Status: LoginSessionStatus{
					GUI:               true,
					ManagerName:       runtime.GOOS,
					RetiredSSHHolders: 0,
				},
				HostManagerName: runtime.GOOS,
				HostIsGUI:       true,
			}, nil
		},
		Restart: func(_ context.Context, _ SessionClient) error {
			return nil
		},
		Handoff: func(_ context.Context, _ []uint32) (int, error) {
			return 0, nil
		},
	}
}

// DetectLoginSession returns nil on non-macOS platforms so status omits the
// optional macOS-specific login_session field without false warnings.
func DetectLoginSession(_ context.Context, _ SessionClient) (*LoginSessionStatus, error) {
	return nil, nil
}
