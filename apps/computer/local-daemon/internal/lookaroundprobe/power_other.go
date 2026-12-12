//go:build !darwin

package lookaroundprobe

import "context"

func checkPlatformWakeState(context.Context) WakeStatus {
	return WakeStatus{Awake: true}
}
