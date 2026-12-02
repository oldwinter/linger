# Native On-Device Loopback Inference Bridges

`mobile/native/` contains the native iOS (SwiftPM) and Android (Kotlin/Gradle) loopback inference bridge modules that connect Apple Silicon and Android on-device AI runtimes to LingerX Mobile's zero-CGO Go `edgemodel` runtime (`mobile/internal/edgemodel`).

All traffic stays strictly on-device over IPv4 loopback (`127.0.0.1`) or a local `unix://` app-group socket. Go's `edgemodel.ValidateLoopbackBridgeURL` and `edgemodel.AutoDiscoverLocalBridge` reject non-loopback hosts before any dial and block HTTP redirects so private mobile data never leaves the device.

## Wire Protocol Contract

Every native bridge implements the same OpenAI-compatible HTTP/1.1 surface (with optional per-process `Authorization: Bearer <token>` authentication):

| Endpoint                    | Purpose                                                                                                                                                                                   |
| :-------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/health`            | Returns `{ status, backend, thermal_state, battery_safe, memory_limit_mb, loaded_models }`. Optional for standard `llama.cpp` servers; Go gracefully falls back to `/v1/models` on `404`. |
| `GET /v1/models`            | Returns `{ backend, data: [{ id, quantization, memory_mb, status }] }`, mapping `backend` to `apple_fm`, `mlx_swift`, `litert`, or `llama_cpp`.                                           |
| `POST /v1/chat/completions` | Non-streaming chat completion (`model`, `messages`, `max_tokens`, `temperature`).                                                                                                         |
| `POST /v1/embeddings`       | Dense embedding generation (`model`, `input` string or string array).                                                                                                                     |

### Conventional Loopback Endpoints & Discovery Order

`edgemodel.DefaultPlatformBridgeCandidates()` probes endpoints in platform priority order (prepending any registered `unix://` app-group socket via `edgemodel.ConfigureAppGroupSocket`):

- **iOS (`//go:build ios`)**: optional `unix://` App Group socket -> `http://127.0.0.1:11435` (`apple_fm`) -> `http://127.0.0.1:11436` (`mlx_swift`)
- **Android (`//go:build android`)**: optional `unix://` app-local socket -> `http://127.0.0.1:11435` (primary) -> `http://127.0.0.1:11437` (`litert`)
- **macOS / Linux / Dev (`//go:build !ios && !android`)**: optional `unix://` socket -> `11435` -> `11436` (`mlx_swift`) -> `11437` (`litert`)

Live `/v1/health` telemetry (`thermal_state`, `battery_safe`, `memory_limit_mb`) syncs automatically into Go's `edgemodel.GuardrailStatus` and degrades inference back to the pure-Go built-in engine whenever the handset overheats, enters low-power/low-battery mode, or exceeds its memory ceiling.

---

## iOS / macOS Swift Package (`ios/LingerEdgeBridge`)

SwiftPM package (`swift-tools-version: 5.9`, iOS 17+ / macOS 14+) using `Network.framework` (`NWListener`) bound strictly to `IPv4Address.loopback` (`127.0.0.1`).

- **`AppleFoundationModelsBackend`**: wraps `FoundationModels` (`SystemLanguageModel.default` and `LanguageModelSession`) under `#if canImport(FoundationModels)` and `@available(iOS 26.0, macOS 26.0, *)`, returning a clean `503 backend_unavailable` error on older OS versions or ineligible hardware.
- **`MLXSwiftBackend`**: `#if canImport(MLXLLM)` hook plus pluggable `ChatRunner` / `EmbeddingRunner` closures so host apps linking `mlx-swift-examples` drop their `ModelContainer` straight into the loopback server.
- **`SystemThermalGuardrail`**: reads `ProcessInfo.processInfo.thermalState`, `isLowPowerModeEnabled`, iOS `UIDevice` battery state, and safe memory headroom.
- **`EdgeLoopbackServer`**: enforces `127.0.0.1`-only binding, drops any non-loopback peer, verifies optional constant-time Bearer tokens, and caps header/body sizes (`413` / `431`).

### Quick Usage (Swift)

```swift
import LingerEdgeBridge

let backend = AppleFoundationModelsBackend()
let server = EdgeLoopbackServer(
    backend: backend,
    guardrail: SystemThermalGuardrail(maxMemoryLimitMB: 1024),
    configuration: .init(port: 11435, bearerToken: processToken)
)
let boundPort = try await server.start()
```

### Run Swift Unit Tests on macOS

```sh
cd mobile/native/ios/LingerEdgeBridge
swift test
# If running under macOS Command Line Tools without full Xcode and swiftbuild
# reports a missing TestingMacros plugin, pass the CLT testing plugin path:
swift test -Xswiftc -plugin-path -Xswiftc "$(xcode-select -p)/usr/lib/swift/host/plugins/testing"
```

---

## Android Kotlin Library (`android/linger-edge-bridge`)

Android library module (`compileSdk = 35`, `minSdk = 26`) in package `dev.oldwinter.lingerx.edge`.

- **`LiteRTBackend`**: reflection-safe adapter for MediaPipe / LiteRT `LlmInference` (`.task` / `.litertlm`) and `TextEmbedder` (`.tflite`) with pluggable runner lambdas and deterministic fallback hooks. Dependencies `com.google.mediapipe:tasks-genai` and `com.google.mediapipe:tasks-text` are declared `compileOnly` so host apps opt into native `.so` AARs explicitly.
- **`DeviceGuardrails`**: reads Android `PowerManager.currentThermalStatus`, `isPowerSaveMode`, `BatteryManager` capacity/charging state, and `ActivityManager.MemoryInfo` headroom.
- **`EdgeLoopbackServer`**: `java.net.ServerSocket(port, 16, InetAddress.getByName("127.0.0.1"))` loopback HTTP/1.1 server with peer loopback verification, optional constant-time Bearer token check, bounded request body/header limits, and clean shutdown.
- **`EdgeBridgeService`**: `DefaultLifecycleObserver` helper that starts the loopback bridge on foreground, stops it cleanly on background, and releases native LiteRT handles on `onLowMemory` / `onTrimMemory`.

### Quick Usage (Kotlin)

```kotlin
import dev.oldwinter.lingerx.edge.*

val backend = LiteRTBackend(
    context = applicationContext,
    llmModelPath = "${filesDir.absolutePath}/models/gemma-edge.task"
)
val bridgeService = EdgeBridgeService(
    context = applicationContext,
    backend = backend,
    port = EdgeLoopbackServer.DEFAULT_PORT // 11437
)
lifecycle.addObserver(bridgeService)
```
