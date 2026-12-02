//go:build ios

package edgemodel

func platformNativeBridgeInfo(appGroupSocket string) NativeBridgeInfo {
	return NativeBridgeInfo{
		Platform:             "ios",
		PrimaryBackend:       BackendAppleFM,
		SupportedBackends:    []BackendKind{BackendAppleFM, BackendMLXSwift, BackendLlamaCpp},
		SupportsAppGroupUnix: true,
		AppGroupSocketPath:   appGroupSocket,
		DefaultCandidates:    IOSBridgeCandidates(appGroupSocket),
	}
}
