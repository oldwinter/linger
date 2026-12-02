import Foundation
#if os(iOS) && canImport(UIKit)
import UIKit
#endif
#if canImport(Darwin)
import Darwin
#endif

/// Snapshot of device thermal, battery, and memory guardrails published over GET /v1/health.
public struct GuardrailSnapshot: Sendable, Equatable {
    public let thermalState: EdgeThermalState
    public let isLowPowerModeEnabled: Bool
    public let batterySafe: Bool
    public let memoryLimitMB: Int
    public let healthStatus: String

    public init(
        thermalState: EdgeThermalState,
        isLowPowerModeEnabled: Bool,
        batterySafe: Bool,
        memoryLimitMB: Int,
        healthStatus: String? = nil
    ) {
        self.thermalState = thermalState
        self.isLowPowerModeEnabled = isLowPowerModeEnabled
        self.batterySafe = batterySafe
        self.memoryLimitMB = memoryLimitMB
        if let healthStatus {
            self.healthStatus = healthStatus
        } else if thermalState == .serious || thermalState == .critical {
            self.healthStatus = "throttled"
        } else if !batterySafe {
            self.healthStatus = "degraded"
        } else {
            self.healthStatus = "ok"
        }
    }

    public var isThrottled: Bool {
        thermalState == .serious || thermalState == .critical
    }
}

/// Supplies live thermal, low-power, and memory telemetry for EdgeLoopbackServer.
public protocol ThermalGuardrailProvider: Sendable {
    func currentSnapshot() -> GuardrailSnapshot
}

/// Reads real iOS/macOS thermal pressure, Low Power Mode, and safe memory headroom
/// via ProcessInfo (and UIDevice battery status on iOS when monitoring is active).
public final class SystemThermalGuardrail: ThermalGuardrailProvider, @unchecked Sendable {
    public let maxMemoryLimitMB: Int
    public let minBatteryFraction: Float

    public init(maxMemoryLimitMB: Int = 1024, minBatteryFraction: Float = 0.20) {
        self.maxMemoryLimitMB = max(256, maxMemoryLimitMB)
        self.minBatteryFraction = min(max(minBatteryFraction, 0.05), 0.80)
    }

    public func currentSnapshot() -> GuardrailSnapshot {
        let info = ProcessInfo.processInfo
        let thermal = Self.mapThermalState(info.thermalState)
        let lowPower = info.isLowPowerModeEnabled
        let batterySafe = computeBatterySafe(lowPowerMode: lowPower)
        let memLimit = computeSafeMemoryLimitMB(physicalBytes: info.physicalMemory)
        return GuardrailSnapshot(
            thermalState: thermal,
            isLowPowerModeEnabled: lowPower,
            batterySafe: batterySafe,
            memoryLimitMB: memLimit
        )
    }

    public static func mapThermalState(_ state: ProcessInfo.ThermalState) -> EdgeThermalState {
        switch state {
        case .nominal:
            return .nominal
        case .fair:
            return .fair
        case .serious:
            return .serious
        case .critical:
            return .critical
        @unknown default:
            return .fair
        }
    }

    private func computeBatterySafe(lowPowerMode: Bool) -> Bool {
        if lowPowerMode {
            return false
        }
        #if os(iOS) && canImport(UIKit)
        if Thread.isMainThread {
            let device = UIDevice.current
            if device.isBatteryMonitoringEnabled {
                if device.batteryState == .charging || device.batteryState == .full {
                    return true
                }
                if device.batteryLevel >= 0 && device.batteryLevel < minBatteryFraction {
                    return false
                }
            }
        }
        #endif
        return true
    }

    private func computeSafeMemoryLimitMB(physicalBytes: UInt64) -> Int {
        var headroomMB = Int(physicalBytes / (1024 * 1024) / 4)
        #if os(iOS)
        let procAvail = os_proc_available_memory()
        if procAvail > 0 {
            let procSafeMB = Int((UInt64(procAvail) * 3) / (4 * 1024 * 1024))
            headroomMB = min(headroomMB, procSafeMB)
        }
        #endif
        if headroomMB <= 0 {
            return maxMemoryLimitMB
        }
        return min(maxMemoryLimitMB, max(256, headroomMB))
    }
}

/// Deterministic guardrail provider useful for unit tests or host-managed telemetry overrides.
public final class StaticThermalGuardrail: ThermalGuardrailProvider, @unchecked Sendable {
    private let lock = NSLock()
    private var snapshot: GuardrailSnapshot

    public init(snapshot: GuardrailSnapshot) {
        self.snapshot = snapshot
    }

    public func update(_ snapshot: GuardrailSnapshot) {
        lock.lock()
        self.snapshot = snapshot
        lock.unlock()
    }

    public func currentSnapshot() -> GuardrailSnapshot {
        lock.lock()
        defer { lock.unlock() }
        return snapshot
    }
}
