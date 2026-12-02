//go:build !ios && !android

package edgemodel

import "runtime"

func platformNativeBridgeInfo(appGroupSocket string) NativeBridgeInfo {
	primary := BackendLlamaCpp
	supported := []BackendKind{BackendLlamaCpp, BackendMLXSwift, BackendLiteRT}
	if runtime.GOOS == "darwin" {
		primary = BackendAppleFM
		supported = []BackendKind{BackendAppleFM, BackendMLXSwift, BackendLlamaCpp, BackendLiteRT}
	}
	return NativeBridgeInfo{
		Platform:             runtime.GOOS,
		PrimaryBackend:       primary,
		SupportedBackends:    supported,
		SupportsAppGroupUnix: true,
		AppGroupSocketPath:   appGroupSocket,
		DefaultCandidates:    OtherBridgeCandidates(appGroupSocket),
	}
}
