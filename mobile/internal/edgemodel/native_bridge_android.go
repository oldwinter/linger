//go:build android

package edgemodel

func platformNativeBridgeInfo(appGroupSocket string) NativeBridgeInfo {
	return NativeBridgeInfo{
		Platform:             "android",
		PrimaryBackend:       BackendLiteRT,
		SupportedBackends:    []BackendKind{BackendLiteRT, BackendLlamaCpp},
		SupportsAppGroupUnix: true,
		AppGroupSocketPath:   appGroupSocket,
		DefaultCandidates:    AndroidBridgeCandidates(appGroupSocket),
	}
}
