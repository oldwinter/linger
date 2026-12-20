import AVFoundation
import AppKit
import ApplicationServices
import CoreGraphics
import CoreMedia
import Darwin
import Foundation
import IOKit.ps
import IOKit.pwr_mgt
import QuartzCore
import ScreenCaptureKit

// Multi-window macOS 14+ ScreenCaptureKit capture watcher.
//
// Reads JSON-line commands from stdin:
//   {"watch": 12345, "pid": 420, "app_name": "Notes", "bundle_id": "com.apple.Notes", "task_id": "linger-abc"}
//   {"watch": 12345}
//   {"activity": {"window_id": 12345, "task_id": "linger-abc", "kind": "click", "nx": 0.5, "ny": 0.5, "sx": 900, "sy": 600}}
//   {"paused": true}
//   {"pip_visible": true}
//   {"stop": 12345}
//   {"stop_task": "linger-abc"}
//   {"stop_app": {"pid": 420, "bundle_id": "com.apple.Notes"}}
//   {"stop_all": true}
//
// Emits JSON-line notifications to stdout:
//   {"stopped_by_user": 12345, "pid": 420, "bundle_id": "com.apple.Notes"}
//   {"stopped": 12345, "pid": 420, "bundle_id": "com.apple.Notes"}
//   {"pause_toggled": true, "paused": true, "window_id": 12345, "pid": 420}
//   {"window_activated_by_user": 12345, "pid": 420}
//
// Holding an SCStream per controlled window displays macOS's native multi-window
// ScreenCaptureKit indicator logo, popover previews, and native "Stop Sharing"
// control (delivering SCStreamError.userStopped / -3817) without drawing any
// custom floating border overlay.

private let userStoppedCode = -3817

private let stdoutLock = NSLock()

func emitJSON(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    try? FileHandle.standardOutput.write(contentsOf: Data(line.utf8))
}

func activateWatchedPID(_ pid: Int) -> String {
    activateProcessPID(pid)
}

func getAXWindowID(_ element: AXUIElement, _ out: UnsafeMutablePointer<CGWindowID>) -> AXError {
    lingerCGQueryAXGetWindow(element, out)
}

@available(macOS 14.0, *)
private final class WindowStreamDelegate: NSObject, SCStreamDelegate, SCStreamOutput {
    let windowID: UInt32
    let token: UUID
    let onStopped: (UInt32, UUID, Bool) -> Void
    let onSample: ((UInt32, CMSampleBuffer) -> Void)?

    init(
        windowID: UInt32,
        token: UUID,
        onStopped: @escaping (UInt32, UUID, Bool) -> Void,
        onSample: ((UInt32, CMSampleBuffer) -> Void)? = nil
    ) {
        self.windowID = windowID
        self.token = token
        self.onStopped = onStopped
        self.onSample = onSample
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        let nsError = error as NSError
        let stoppedByUser = nsError.code == userStoppedCode
        onStopped(windowID, token, stoppedByUser)
    }

    func stream(
        _ stream: SCStream,
        didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
        of type: SCStreamOutputType
    ) {
        guard type == .screen, sampleBuffer.isValid else {
            return
        }
        onSample?(windowID, sampleBuffer)
    }
}

@available(macOS 14.0, *)
private struct ActiveWindow {
    let windowID: UInt32
    let token: UUID
    var pid: Int
    var appName: String
    var bundleID: String
    var aspectRatio: CGFloat
    var taskIDs: Set<String>
    var lastTaskID: String
    var stream: SCStream?
    var delegate: WindowStreamDelegate?
}

@available(macOS 14.0, *)
private func makeStreamConfiguration(for window: SCWindow, fps: Int32 = 15) -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    config.pixelFormat = kCVPixelFormatType_32BGRA
    config.showsCursor = false
    config.shouldBeOpaque = false
    config.ignoreShadowsSingleWindow = true
    config.queueDepth = 5
    config.minimumFrameInterval = CMTime(value: 1, timescale: max(1, fps))

    // Scale proportionally to the window's frame clamped to max 1280px,
    // minimum 320x200, and even pixel dimensions for crisp previews.
    let backingScale: CGFloat = 2.0
    let rawWidth = max(window.frame.width, 1.0) * backingScale
    let rawHeight = max(window.frame.height, 1.0) * backingScale
    let maxSide = max(rawWidth, rawHeight)
    let ratio = maxSide > 1280.0 ? (1280.0 / maxSide) : 1.0
    let clampedWidth = max(320, min(1280, Int((rawWidth * ratio).rounded())))
    let clampedHeight = max(200, min(1280, Int((rawHeight * ratio).rounded())))
    config.width = (clampedWidth / 2) * 2
    config.height = (clampedHeight / 2) * 2
    return config
}

@available(macOS 14.0, *)
private final class WindowShareManager: @unchecked Sendable {
    private let queue = DispatchQueue(label: "com.heylinger.window-share")
    private let sampleQueue = DispatchQueue(label: "com.heylinger.window-share.samples", qos: .utility)
    private var streamsByWindowID: [UInt32: ActiveWindow] = [:]
    private var windowsByTask: [String: Set<UInt32>] = [:]
    private var streamFPSByWindowID: [UInt32: Int32] = [:]
    private var fpsUpdateGeneration: UInt64 = 0
    private let pipController: FloatingPIPController?
    private var activeForegroundWindowID: UInt32 = 0
    private var pipVisible = false

    init(pipEnabled: Bool = false) {
        if pipEnabled {
            let controller = FloatingPIPController()
            self.pipController = controller
            controller.onFrameRatesChanged = { [weak self] activeWID, visible in
                self?.updateFrameRates(activeWindowID: activeWID, visible: visible)
            }
            controller.onStopRequested = { [weak self] wid, pid, bundleID in
                self?.stopByUser(windowID: wid, fallbackPID: pid, fallbackBundleID: bundleID)
            }
        } else {
            self.pipController = nil
        }
    }

    private func normalizedTaskID(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "default" : trimmed
    }

    private func targetFPSLocked(for windowID: UInt32) -> Int32 {
        guard pipController != nil else { return 15 }
        guard pipVisible else { return 5 }
        return windowID == activeForegroundWindowID ? 30 : 5
    }

    func handleActivity(taskID: String = "", windowID: UInt32, nx: Double, ny: Double, sx: Double?, sy: Double?) {
        let screenPoint: CGPoint?
        if let sx, let sy, sx.isFinite, sy.isFinite {
            screenPoint = CGPoint(x: sx, y: sy)
        } else {
            screenPoint = nil
        }
        let resolvedTaskID: String = queue.sync {
            let trimmed = taskID.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                return trimmed
            }
            return streamsByWindowID[windowID]?.lastTaskID ?? "default"
        }
        pipController?.handleActivity(
            taskID: resolvedTaskID,
            windowID: windowID,
            nx: CGFloat(nx),
            ny: CGFloat(ny),
            screenPoint: screenPoint
        )
    }

    func setPaused(_ paused: Bool) {
        pipController?.setExternalPaused(paused)
    }

    func setPiPVisible(_ visible: Bool) {
        pipController?.setVisible(visible)
    }

    private func updateFrameRates(activeWindowID: UInt32, visible: Bool) {
        queue.async { [weak self] in
            guard let self else { return }
            self.activeForegroundWindowID = activeWindowID
            self.pipVisible = visible
            self.fpsUpdateGeneration &+= 1
            let generation = self.fpsUpdateGeneration
            var toUpdate: [(UInt32, UUID, SCStream, Int32)] = []
            for (wid, entry) in self.streamsByWindowID {
                guard let stream = entry.stream else { continue }
                let desired = self.targetFPSLocked(for: wid)
                if self.streamFPSByWindowID[wid] != desired {
                    toUpdate.append((wid, entry.token, stream, desired))
                }
            }
            guard !toUpdate.isEmpty else { return }
            Task { [weak self] in
                guard let self,
                      let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false) else {
                    return
                }
                for (wid, token, stream, fps) in toUpdate {
                    let stillCurrent: Bool = self.queue.sync {
                        self.fpsUpdateGeneration == generation && self.streamsByWindowID[wid]?.token == token
                    }
                    guard stillCurrent,
                          let window = content.windows.first(where: { $0.windowID == wid }) else {
                        continue
                    }
                    let cfg = makeStreamConfiguration(for: window, fps: fps)
                    do {
                        try await stream.updateConfiguration(cfg)
                        self.queue.sync {
                            if self.fpsUpdateGeneration == generation && self.streamsByWindowID[wid]?.token == token {
                                self.streamFPSByWindowID[wid] = fps
                            }
                        }
                    } catch {
                        // Leave streamFPSByWindowID unchanged so a later update retries cleanly.
                    }
                }
            }
        }
    }

    private func detachWindowFromTasksLocked(_ windowID: UInt32) {
        for (tid, var wids) in windowsByTask {
            if wids.remove(windowID) != nil {
                if wids.isEmpty {
                    windowsByTask.removeValue(forKey: tid)
                } else {
                    windowsByTask[tid] = wids
                }
            }
        }
        streamFPSByWindowID.removeValue(forKey: windowID)
    }

    private func stopByUser(windowID: UInt32, fallbackPID: Int, fallbackBundleID: String) {
        queue.async { [weak self] in
            guard let self else { return }
            let removed = self.streamsByWindowID.removeValue(forKey: windowID)
            self.detachWindowFromTasksLocked(windowID)
            let pid = removed?.pid ?? fallbackPID
            let bundleID = removed?.bundleID ?? fallbackBundleID
            if let removed {
                self.teardown(entries: [removed], wait: false)
            }
            var payload: [String: Any] = [
                "stopped_by_user": windowID,
                "pid": pid,
                "bundle_id": bundleID,
            ]
            if let removed, removed.taskIDs.count == 1, let onlyTask = removed.taskIDs.first, onlyTask != "default" {
                payload["task_id"] = onlyTask
            }
            emitJSON(payload)
            self.pipController?.removeWindow(windowID: windowID, token: removed?.token)
        }
    }

    func watch(windowID: UInt32, pid: Int, appName: String, bundleID: String, taskID: String = "") {
        guard windowID != 0 else { return }
        let tid = normalizedTaskID(taskID)
        queue.async { [weak self] in
            guard let self else { return }
            self.windowsByTask[tid, default: []].insert(windowID)
            if var existing = self.streamsByWindowID[windowID] {
                if pid > 0 { existing.pid = pid }
                if !appName.isEmpty { existing.appName = appName }
                if !bundleID.isEmpty { existing.bundleID = bundleID }
                existing.taskIDs.insert(tid)
                existing.lastTaskID = tid
                self.streamsByWindowID[windowID] = existing
                if existing.stream != nil {
                    self.pipController?.upsertWindow(WatchedWindowMeta(
                        taskID: tid,
                        windowID: windowID,
                        token: existing.token,
                        pid: existing.pid,
                        appName: existing.appName,
                        bundleID: existing.bundleID,
                        aspectRatio: existing.aspectRatio
                    ))
                }
                return
            }

            let token = UUID()
            let entry = ActiveWindow(
                windowID: windowID,
                token: token,
                pid: pid,
                appName: appName,
                bundleID: bundleID,
                aspectRatio: 16.0 / 10.0,
                taskIDs: [tid],
                lastTaskID: tid,
                stream: nil,
                delegate: nil
            )
            self.streamsByWindowID[windowID] = entry

            Task { [weak self] in
                guard let self else { return }
                do {
                    let content = try await SCShareableContent.excludingDesktopWindows(
                        false,
                        onScreenWindowsOnly: false
                    )
                    guard let window = content.windows.first(where: { $0.windowID == windowID }) else {
                        self.clearIfMatching(windowID: windowID, token: token)
                        return
                    }
                    let filter = SCContentFilter(desktopIndependentWindow: window)
                    let initialFPS: Int32 = self.queue.sync {
                        let fps = self.pipController != nil ? Int32(30) : Int32(15)
                        self.streamFPSByWindowID[windowID] = fps
                        return fps
                    }
                    let config = makeStreamConfiguration(for: window, fps: initialFPS)
                    let delegate = WindowStreamDelegate(
                        windowID: windowID,
                        token: token,
                        onStopped: { [weak self] id, tok, byUser in
                            self?.handleStopped(windowID: id, token: tok, byUser: byUser)
                        },
                        onSample: self.pipController != nil ? { [weak self] id, buffer in
                            self?.pipController?.enqueueSampleBuffer(windowID: id, sampleBuffer: buffer)
                        } : nil
                    )
                    let stream = SCStream(filter: filter, configuration: config, delegate: delegate)
                    try stream.addStreamOutput(delegate, type: .screen, sampleHandlerQueue: self.sampleQueue)

                    let registered: Bool = self.queue.sync {
                        guard var current = self.streamsByWindowID[windowID], current.token == token else {
                            return false
                        }
                        if current.pid == 0, let owningApp = window.owningApplication {
                            current.pid = Int(owningApp.processID)
                        }
                        if current.bundleID.isEmpty, let owningApp = window.owningApplication {
                            current.bundleID = owningApp.bundleIdentifier
                        }
                        if current.appName.isEmpty, let owningApp = window.owningApplication {
                            current.appName = owningApp.applicationName
                        }
                        let aspect = window.frame.height > 1 ? (window.frame.width / window.frame.height) : (16.0 / 10.0)
                        current.aspectRatio = aspect
                        current.stream = stream
                        current.delegate = delegate
                        self.streamsByWindowID[windowID] = current
                        return true
                    }
                    guard registered else {
                        return
                    }
                    try await stream.startCapture()
                    // Re-read live taskIDs after startCapture() so any task stopped
                    // during the async await cannot resurrect as a ghost card.
                    let stillActive: Bool = self.queue.sync {
                        guard let current = self.streamsByWindowID[windowID],
                              current.token == token,
                              !current.taskIDs.isEmpty else {
                            return false
                        }
                        var orderedTasks = Array(current.taskIDs.filter { $0 != current.lastTaskID }).sorted()
                        if current.taskIDs.contains(current.lastTaskID) {
                            orderedTasks.append(current.lastTaskID)
                        }
                        for taskKey in orderedTasks {
                            self.pipController?.upsertWindow(WatchedWindowMeta(
                                taskID: taskKey,
                                windowID: windowID,
                                token: token,
                                pid: current.pid,
                                appName: current.appName,
                                bundleID: current.bundleID,
                                aspectRatio: current.aspectRatio
                            ))
                        }
                        return true
                    }
                    if !stillActive {
                        try? await stream.stopCapture()
                    }
                } catch {
                    self.clearIfMatching(windowID: windowID, token: token)
                }
            }
        }
    }

    func stop(windowID: UInt32) {
        guard windowID != 0 else { return }
        queue.async { [weak self] in
            guard let self, let removed = self.streamsByWindowID.removeValue(forKey: windowID) else {
                return
            }
            self.detachWindowFromTasksLocked(windowID)
            self.teardown(entries: [removed], wait: false)
            self.pipController?.removeWindow(windowID: windowID, token: removed.token)
        }
    }

    func stopTask(_ taskID: String) {
        let tid = normalizedTaskID(taskID)
        queue.async { [weak self] in
            guard let self else { return }
            let wids = self.windowsByTask.removeValue(forKey: tid) ?? []
            self.pipController?.removeTask(tid)
            var removedEntries: [ActiveWindow] = []
            for wid in wids {
                guard var entry = self.streamsByWindowID[wid] else { continue }
                entry.taskIDs.remove(tid)
                if entry.taskIDs.isEmpty {
                    self.streamsByWindowID.removeValue(forKey: wid)
                    self.streamFPSByWindowID.removeValue(forKey: wid)
                    removedEntries.append(entry)
                } else {
                    if entry.lastTaskID == tid, let fallback = entry.taskIDs.first {
                        entry.lastTaskID = fallback
                    }
                    self.streamsByWindowID[wid] = entry
                }
            }
            if !removedEntries.isEmpty {
                self.teardown(entries: removedEntries, wait: false)
            }
        }
    }

    func stopApp(pid: Int, bundleID: String) {
        let normalizedBundle = bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard pid > 0 || !normalizedBundle.isEmpty else { return }
        queue.async { [weak self] in
            guard let self else { return }
            var removed: [ActiveWindow] = []
            for (id, entry) in self.streamsByWindowID {
                let pidMatches = pid > 0 && entry.pid == pid
                let bundleMatches = !normalizedBundle.isEmpty && entry.bundleID.lowercased() == normalizedBundle
                if pidMatches || bundleMatches {
                    removed.append(entry)
                    self.streamsByWindowID.removeValue(forKey: id)
                    self.detachWindowFromTasksLocked(id)
                }
            }
            if !removed.isEmpty {
                self.teardown(entries: removed, wait: false)
                for entry in removed {
                    self.pipController?.removeWindow(windowID: entry.windowID, token: entry.token)
                }
            }
        }
    }

    func stopAll(wait: Bool) {
        let removed: [ActiveWindow] = queue.sync {
            let entries = Array(streamsByWindowID.values)
            streamsByWindowID.removeAll()
            windowsByTask.removeAll()
            streamFPSByWindowID.removeAll()
            pipController?.removeAll(tokens: entries.map(\.token))
            return entries
        }
        guard !removed.isEmpty else { return }
        teardown(entries: removed, wait: wait)
    }

    private func teardown(entries: [ActiveWindow], wait: Bool) {
        let streams = entries.compactMap(\.stream)
        guard !streams.isEmpty else { return }
        if wait {
            let group = DispatchGroup()
            for stream in streams {
                group.enter()
                Task {
                    try? await stream.stopCapture()
                    group.leave()
                }
            }
            _ = group.wait(timeout: .now() + .seconds(2))
        } else {
            for stream in streams {
                Task {
                    try? await stream.stopCapture()
                }
            }
        }
    }

    private func clearIfMatching(windowID: UInt32, token: UUID) {
        queue.async { [weak self] in
            guard let self,
                  let current = self.streamsByWindowID[windowID],
                  current.token == token else {
                return
            }
            self.streamsByWindowID.removeValue(forKey: windowID)
            self.detachWindowFromTasksLocked(windowID)
            var payload: [String: Any] = [
                "stopped": windowID,
                "pid": current.pid,
                "bundle_id": current.bundleID,
            ]
            if current.taskIDs.count == 1, let onlyTask = current.taskIDs.first, onlyTask != "default" {
                payload["task_id"] = onlyTask
            }
            emitJSON(payload)
            self.pipController?.removeWindow(windowID: windowID, token: token)
        }
    }

    private func handleStopped(windowID: UInt32, token: UUID, byUser: Bool) {
        queue.async { [weak self] in
            guard let self,
                  let current = self.streamsByWindowID[windowID],
                  current.token == token else {
                return
            }
            let pid = current.pid
            let bundleID = current.bundleID
            self.streamsByWindowID.removeValue(forKey: windowID)
            self.detachWindowFromTasksLocked(windowID)
            var payload: [String: Any] = [
                byUser ? "stopped_by_user" : "stopped": windowID,
                "pid": pid,
                "bundle_id": bundleID,
            ]
            if current.taskIDs.count == 1, let onlyTask = current.taskIDs.first, onlyTask != "default" {
                payload["task_id"] = onlyTask
            }
            emitJSON(payload)
            self.pipController?.removeWindow(windowID: windowID, token: token)
        }
    }
}

// BEGIN LINGER_MAC_CG_QUERY
private let macCGQueryReadyProtocol = "linger-cg-query-v1"

private func emitMacCGQueryJSON(_ payload: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          var line = String(data: data, encoding: .utf8) else {
        return
    }
    line.append("\n")
    try? FileHandle.standardOutput.write(contentsOf: Data(line.utf8))
}

private func sanitizeFiniteDouble(_ value: Double, fallback: Double = 0.0) -> Double {
    value.isFinite ? value : fallback
}

@_silgen_name("_AXUIElementGetWindow")
private func lingerCGQueryAXGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

private struct MacAXWindowMeta {
    let title: String
    let subrole: String
}

private func queryAXWindowMetaByID(pid: Int, targetWIDs: Set<CGWindowID>) -> [CGWindowID: MacAXWindowMeta] {
    guard pid > 0, pid <= Int(Int32.max), !targetWIDs.isEmpty, AXIsProcessTrusted() else {
        return [:]
    }
    let totalBudgetNs: UInt64 = 250_000_000
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ totalBudgetNs
    func remainingTimeoutSeconds() -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs {
            return nil
        }
        let remSec = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return remSec > 0 ? min(0.25, remSec) : nil
    }
    guard let appTimeout = remainingTimeoutSeconds() else {
        return [:]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, appTimeout)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return [:]
    }
    var out: [CGWindowID: MacAXWindowMeta] = [:]
    for axWin in axWindows {
        guard let widTimeout = remainingTimeoutSeconds() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, widTimeout)
        var wid: CGWindowID = 0
        guard lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid > 0, targetWIDs.contains(wid) else {
            continue
        }
        guard let titleTimeout = remainingTimeoutSeconds() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, titleTimeout)
        var rawTitle: CFTypeRef?
        _ = AXUIElementCopyAttributeValue(axWin, kAXTitleAttribute as CFString, &rawTitle)
        let axTitle = ((rawTitle as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        var resolvedTitle = axTitle
        var subrole = ""
        if resolvedTitle.isEmpty {
            guard let descTimeout = remainingTimeoutSeconds() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, descTimeout)
            var rawDesc: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(axWin, kAXDescriptionAttribute as CFString, &rawDesc)
            resolvedTitle = ((rawDesc as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        if resolvedTitle.isEmpty {
            guard let subroleTimeout = remainingTimeoutSeconds() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, subroleTimeout)
            var rawSubrole: CFTypeRef?
            _ = AXUIElementCopyAttributeValue(axWin, kAXSubroleAttribute as CFString, &rawSubrole)
            subrole = ((rawSubrole as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        }
        out[wid] = MacAXWindowMeta(title: resolvedTitle, subrole: subrole)
        if out.count >= targetWIDs.count {
            break
        }
    }
    return out
}

private func fallbackAXPanelTitle(_ meta: MacAXWindowMeta?) -> String {
    guard let meta else {
        return ""
    }
    if !meta.title.isEmpty {
        return meta.title
    }
    switch meta.subrole {
    case "AXFloatingWindow", "AXSystemFloatingWindow", "AXDialog", "AXSystemDialog":
        return meta.subrole
    default:
        return ""
    }
}

private func queryWindowDisplayInfo(pid: Int, windowID: Int64) -> [String: Any] {
    guard pid > 0, windowID > 0, windowID <= Int64(UInt32.max) else {
        return ["found": false]
    }
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(windowID)) as? [[String: Any]] ?? []
    guard let w = list.first else {
        return ["found": false]
    }
    guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
          ownerPID == pid else {
        return ["found": false]
    }
    let bounds = w[kCGWindowBounds as String] as? [String: Any]
    let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
    let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
    let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
    // Treat omitted kCGWindowIsOnscreen as off-screen to match windowDisplayScript.
    let onScreen = (w[kCGWindowIsOnscreen as String] as? Bool) == true
    let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
    return [
        "found": true,
        "on_screen": onScreen,
        "layer": layer,
        "alpha": alpha,
        "width": width,
        "height": height,
    ]
}

private func queryModalPanels(pid: Int, layers: [Int], allowAXFallback: Bool = false) -> [[String: Any]] {
    guard pid > 0, !layers.isEmpty else {
        return []
    }
    let layerSet = Set(layers)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var pendingIndices: [(index: Int, wid: CGWindowID)] = []
    var out: [[String: Any]] = []
    for w in list {
        guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
              ownerPID == pid,
              let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
              layerSet.contains(layer) else {
            continue
        }
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let bounds = w[kCGWindowBounds as String] as? [String: Any]
        let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if width <= 40.0 || height <= 40.0 {
            continue
        }
        guard let windowNumber = w[kCGWindowNumber as String] as? NSNumber else {
            continue
        }
        let title = (w[kCGWindowName as String] as? String) ?? ""
        let idx = out.count
        if allowAXFallback && title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            pendingIndices.append((index: idx, wid: windowNumber.uint32Value))
        }
        out.append([
            "window_id": windowNumber,
            "title": title,
            "layer": layer,
            "width": width,
            "height": height,
            "alpha": alpha,
        ])
    }
    if allowAXFallback && !pendingIndices.isEmpty {
        let targetWIDs = Set(pendingIndices.map(\.wid))
        let axByWID = queryAXWindowMetaByID(pid: pid, targetWIDs: targetWIDs)
        for pending in pendingIndices {
            let resolved = fallbackAXPanelTitle(axByWID[pending.wid])
            if !resolved.isEmpty {
                out[pending.index]["title"] = resolved
            }
        }
    }
    return out
}

private func queryAllFloatingPanels(layer: Int) -> [[String: Any]] {
    let selfPID = Int(ProcessInfo.processInfo.processIdentifier)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] ?? []
    var out: [[String: Any]] = []
    for w in list {
        guard let winLayer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue,
              winLayer == layer else {
            continue
        }
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let pid = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
        if pid <= 0 || pid == selfPID {
            continue
        }
        let title = (w[kCGWindowName as String] as? String) ?? ""
        if title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let bounds = w[kCGWindowBounds as String] as? [String: Any]
        let width = sanitizeFiniteDouble((bounds?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let height = sanitizeFiniteDouble((bounds?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if width <= 40.0 || height <= 40.0 {
            continue
        }
        guard let windowNumber = w[kCGWindowNumber as String] as? NSNumber else {
            continue
        }
        let appName = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let lowerApp = appName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch lowerApp {
        case "cua-driver", "linger-window-share", "lingerwindowshare", "linger window share", "window server", "windowserver", "screencapturekit":
            continue
        default:
            break
        }
        if let running = NSRunningApplication(processIdentifier: pid_t(pid)),
           running.bundleIdentifier?.lowercased() == "com.heylinger.window-share" {
            continue
        }
        out.append([
            "window_id": windowNumber,
            "pid": pid,
            "app_name": appName,
            "title": title,
            "layer": winLayer,
            "width": width,
            "height": height,
            "alpha": alpha,
        ])
    }
    return out
}

private func dictStringForPlatformKey(_ dict: [String: Any], key: String) -> String? {
    if let value = dict[key + "-macos"] as? String {
        return value
    }
    return dict[key] as? String
}

private func nsDictStringForPlatformKey(_ dict: NSDictionary, key: String) -> String? {
    if let value = dict[key + "-macos"] as? String {
        return value
    }
    return dict[key] as? String
}

private func bundleInfoString(
    _ bundle: Bundle,
    fullPath: String,
    key: String,
    preferredLanguages: [String]
) -> String? {
    let localizations = bundle.localizations
    if !localizations.isEmpty {
        let preferred = Bundle.preferredLocalizations(from: localizations, forPreferences: preferredLanguages)
        let loctable = bundle.url(forResource: "InfoPlist", withExtension: "loctable")
            .flatMap { NSDictionary(contentsOf: $0) }
        for loc in preferred {
            if let table = loctable?[loc] as? [String: Any],
               let value = dictStringForPlatformKey(table, key: key) {
                return value
            }
            if let stringsURL = bundle.url(
                forResource: "InfoPlist",
                withExtension: "strings",
                subdirectory: nil,
                localization: loc
            ),
               let dict = NSDictionary(contentsOf: stringsURL),
               let value = nsDictStringForPlatformKey(dict, key: key) {
                return value
            }
        }
    }
    if let dict = bundle.localizedInfoDictionary,
       let value = dictStringForPlatformKey(dict, key: key) {
        return value
    }
    if let dict = bundle.infoDictionary,
       let value = dictStringForPlatformKey(dict, key: key) {
        return value
    }
    let plistPath = (fullPath as NSString).appendingPathComponent("Contents/Info.plist")
    if let raw = NSDictionary(contentsOfFile: plistPath),
       let value = nsDictStringForPlatformKey(raw, key: key) {
        return value
    }
    return nil
}

private func queryAppPathByName(_ rawName: String, customDirs: [String]? = nil) -> String {
    let want = rawName.lowercased()
    guard !want.isEmpty else {
        return ""
    }
    let fm = FileManager.default
    let home = NSHomeDirectory()
    let preferredLanguages = Locale.preferredLanguages
    let dirs = customDirs ?? [
        "/Applications",
        home + "/Applications",
        "/System/Applications",
        "/Applications/Utilities",
        "/System/Applications/Utilities",
    ]
    for dir in dirs {
        let items = (try? fm.contentsOfDirectory(atPath: dir)) ?? []
        for item in items where item.hasSuffix(".app") {
            let fullPath = dir + "/" + item
            guard let bundle = Bundle(path: fullPath) else {
                continue
            }
            for key in ["CFBundleDisplayName", "CFBundleName"] {
                if let value = bundleInfoString(
                    bundle,
                    fullPath: fullPath,
                    key: key,
                    preferredLanguages: preferredLanguages
                ),
                   value.lowercased() == want {
                    return fullPath
                }
            }
        }
    }
    return ""
}

private func activateProcessPID(_ pid: Int) -> String {
    guard pid > 0, pid <= Int(Int32.max),
          let app = NSRunningApplication(processIdentifier: pid_t(pid)) else {
        return ""
    }
    let ignoreOtherApps = NSApplication.ActivationOptions(rawValue: 1 << 1)
    _ = app.activate(options: ignoreOtherApps)
    return "ok"
}

private func isAXTrustedForWindows(probePID: Int) -> Bool {
    guard AXIsProcessTrusted() else {
        return false
    }
    guard probePID > 0, probePID <= Int(Int32.max) else {
        return true
    }
    let app = AXUIElementCreateApplication(pid_t(probePID))
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return false
    }
    for axWin in axWindows {
        AXUIElementSetMessagingTimeout(axWin, 0.25)
        var wid: CGWindowID = 0
        if lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid > 0 {
            return true
        }
    }
    return false
}

private func enableElectronAccessibility(pid: Int, timeout: Float = 0.25) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
        return ["applied": false, "reason": "not_trusted_or_invalid_pid"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, timeout)
    let manualErr = AXUIElementSetAttributeValue(
        app,
        "AXManualAccessibility" as CFString,
        kCFBooleanTrue
    )
    let enhancedErr = AXUIElementSetAttributeValue(
        app,
        "AXEnhancedUserInterface" as CFString,
        kCFBooleanTrue
    )
    return [
        "applied": manualErr == .success || enhancedErr == .success,
        "manual_err": Int(manualErr.rawValue),
        "enhanced_err": Int(enhancedErr.rawValue),
    ]
}

private func axCopyStringAttr(_ element: AXUIElement, _ attr: CFString) -> (value: String, error: AXError) {
    var raw: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(element, attr, &raw)
    if err != .success {
        return ("", err)
    }
    if let str = raw as? String {
        return (str, .success)
    }
    return ("", .failure)
}

private func axStringAttr(_ element: AXUIElement, _ attr: CFString) -> String {
    axCopyStringAttr(element, attr).value
}

private func backgroundAXTypeText(pid: Int, windowID: Int64, text: String, replaceAll: Bool) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
        return ["status": "ineligible", "reason": "not_trusted_or_invalid_pid"]
    }
    if windowID > Int64(UInt32.max) {
        return ["status": "ineligible", "reason": "invalid_window_id"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, 0.25)
    var rawFocused: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXFocusedUIElementAttribute as CFString, &rawFocused) == .success,
          let rawRef = rawFocused,
          CFGetTypeID(rawRef) == AXUIElementGetTypeID() else {
        return ["status": "ineligible", "reason": "no_focused_element"]
    }
    let focused = unsafeBitCast(rawRef, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(focused, 0.25)

    // Lock 1: Never target password/secure fields or any web-content area (fail-closed on any unreadable role/subrole/ancestor).
    let (role, roleErr) = axCopyStringAttr(focused, kAXRoleAttribute as CFString)
    guard roleErr == .success, !role.isEmpty else {
        return ["status": "ineligible", "reason": "role_unreadable"]
    }
    let (subrole, subroleErr) = axCopyStringAttr(focused, kAXSubroleAttribute as CFString)
    guard subroleErr == .success || subroleErr == .attributeUnsupported || subroleErr == .noValue else {
        return ["status": "ineligible", "reason": "subrole_unreadable", "role": role]
    }
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" || subrole == "AXPasswordField" || role == "AXWebArea" {
        return ["status": "ineligible", "reason": "secure_or_web_area", "role": role]
    }
    var ancestor = focused
    var reachedNativeRoot = false
    var matchedRequestedWindow = windowID <= 0
    for _ in 0..<64 {
        var rawParent: CFTypeRef?
        let parentErr = AXUIElementCopyAttributeValue(ancestor, kAXParentAttribute as CFString, &rawParent)
        if parentErr == .noValue || parentErr == .attributeUnsupported {
            break
        }
        guard parentErr == .success,
              let parentRef = rawParent,
              CFGetTypeID(parentRef) == AXUIElementGetTypeID() else {
            return ["status": "ineligible", "reason": "ancestor_unreadable", "role": role]
        }
        let parent = unsafeBitCast(parentRef, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(parent, 0.15)
        let (parentRole, parentRoleErr) = axCopyStringAttr(parent, kAXRoleAttribute as CFString)
        guard parentRoleErr == .success, !parentRole.isEmpty else {
            return ["status": "ineligible", "reason": "ancestor_role_unreadable", "role": role]
        }
        let (parentSubrole, parentSubroleErr) = axCopyStringAttr(parent, kAXSubroleAttribute as CFString)
        guard parentSubroleErr == .success || parentSubroleErr == .attributeUnsupported || parentSubroleErr == .noValue else {
            return ["status": "ineligible", "reason": "ancestor_subrole_unreadable", "role": role]
        }
        if parentRole == "AXWebArea" || parentRole == "AXSecureTextField" || parentSubrole == "AXSecureTextField" || parentSubrole == "AXPasswordField" {
            return ["status": "ineligible", "reason": "secure_or_web_area", "role": parentRole]
        }
        if parentRole == "AXWindow" {
            if windowID > 0 {
                var wid: CGWindowID = 0
                if lingerCGQueryAXGetWindow(parent, &wid) != .success || wid != CGWindowID(windowID) {
                    return ["status": "ineligible", "reason": "window_mismatch", "role": role]
                }
                matchedRequestedWindow = true
            }
            reachedNativeRoot = true
            break
        }
        if parentRole == "AXApplication" {
            reachedNativeRoot = true
            break
        }
        ancestor = parent
    }
    guard reachedNativeRoot else {
        return ["status": "ineligible", "reason": "ancestor_root_unreached", "role": role]
    }
    guard matchedRequestedWindow else {
        return ["status": "ineligible", "reason": "window_mismatch", "role": role]
    }

    // Lock 3: Whole-value write semantics on native editable text controls only (fail-closed if existing value cannot be confirmed empty).
    let allowedRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXSearchField"]
    guard allowedRoles.contains(role) else {
        return ["status": "ineligible", "reason": "unsupported_role", "role": role]
    }
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(focused, kAXValueAttribute as CFString, &settable) == .success,
          settable.boolValue else {
        return ["status": "ineligible", "reason": "value_not_settable", "role": role]
    }
    if !replaceAll {
        let (existing, existingErr) = axCopyStringAttr(focused, kAXValueAttribute as CFString)
        let confirmedEmpty = (existingErr == .success && existing.isEmpty) || existingErr == .noValue
        if !confirmedEmpty {
            return ["status": "ineligible", "reason": "non_empty_or_unreadable_field", "role": role]
        }
    }

    // Lock 4: Write AXValue once and verify readback; caller must never replay HID on mismatch or ambiguous error.
    let setErr = AXUIElementSetAttributeValue(focused, kAXValueAttribute as CFString, text as CFString)
    if setErr != .success {
        switch setErr {
        case .attributeUnsupported, .actionUnsupported, .illegalArgument, .invalidUIElement, .notImplemented, .apiDisabled, .parameterizedAttributeUnsupported:
            return ["status": "write_not_applied", "ax_error": Int(setErr.rawValue), "role": role]
        default:
            return ["status": "write_unknown", "ax_error": Int(setErr.rawValue), "role": role]
        }
    }
    let (readback, readbackErr) = axCopyStringAttr(focused, kAXValueAttribute as CFString)
    if readbackErr == .success && readback == text {
        return ["status": "verified", "role": role]
    }
    return ["status": "readback_mismatch", "written": true, "role": role]
}

private func axElementFrame(_ element: AXUIElement) -> CGRect? {
    var rawPos: CFTypeRef?
    var rawSize: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &rawPos) == .success,
          AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &rawSize) == .success,
          let posRef = rawPos, let sizeRef = rawSize,
          CFGetTypeID(posRef) == AXValueGetTypeID(),
          CFGetTypeID(sizeRef) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(posRef, to: AXValue.self), .cgPoint, &pt),
          AXValueGetValue(unsafeBitCast(sizeRef, to: AXValue.self), .cgSize, &sz),
          sz.width > 0, sz.height > 0 else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

private func backgroundAXPress(
    pid: Int,
    windowID: Int64,
    role: String,
    identifier: String,
    label: String,
    hasPoint: Bool,
    screenX: Double,
    screenY: Double
) -> [String: Any] {
    guard pid > 0, pid <= Int(Int32.max),
          windowID > 0, windowID <= Int64(UInt32.max),
          !role.isEmpty,
          (!identifier.isEmpty || !label.isEmpty),
          AXIsProcessTrusted() else {
        return ["status": "ineligible", "reason": "invalid_or_untrusted"]
    }
    let totalBudgetNs: UInt64 = 250_000_000
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ totalBudgetNs
    func remainingSec() -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs { return nil }
        let rem = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return rem > 0 ? min(0.20, rem) : nil
    }
    guard let appT = remainingSec() else {
        return ["status": "ineligible", "reason": "budget_exceeded"]
    }
    let app = AXUIElementCreateApplication(pid_t(pid))
    AXUIElementSetMessagingTimeout(app, appT)
    var rawWindows: CFTypeRef?
    guard AXUIElementCopyAttributeValue(app, kAXWindowsAttribute as CFString, &rawWindows) == .success,
          let axWindows = rawWindows as? [AXUIElement] else {
        return ["status": "ineligible", "reason": "no_windows"]
    }
    var targetWindow: AXUIElement?
    let wantWID = CGWindowID(windowID)
    for axWin in axWindows {
        guard let t = remainingSec() else { break }
        AXUIElementSetMessagingTimeout(axWin, t)
        var wid: CGWindowID = 0
        if lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid == wantWID {
            targetWindow = axWin
            break
        }
    }
    guard let rootWin = targetWindow else {
        return ["status": "ineligible", "reason": "window_not_found"]
    }

    // Walk native AX descendants of targetWindow, skipping AXWebArea and AXMenuBar.
    var queue: [AXUIElement] = [rootWin]
    var head = 0
    var visited = 0
    let maxNodes = 512
    var truncated = false
    var matches: [AXUIElement] = []
    while head < queue.count && visited < maxNodes {
        guard let t = remainingSec() else {
            return ["status": "ineligible", "reason": "walk_timeout"]
        }
        let el = queue[head]
        head += 1
        visited += 1
        AXUIElementSetMessagingTimeout(el, t)
        let elRole = axStringAttr(el, kAXRoleAttribute as CFString)
        if elRole == "AXWebArea" || elRole == "AXMenuBar" {
            continue
        }
        if elRole == role {
            let subrole = axStringAttr(el, kAXSubroleAttribute as CFString)
            if subrole == "AXCloseButton" || subrole == "AXMinimizeButton" || subrole == "AXZoomButton" || subrole == "AXFullScreenButton" {
                continue
            }
            var matched = false
            if !identifier.isEmpty {
                let elID = axStringAttr(el, kAXIdentifierAttribute as CFString)
                matched = (elID == identifier)
            } else {
                let title = axStringAttr(el, kAXTitleAttribute as CFString)
                let desc = axStringAttr(el, kAXDescriptionAttribute as CFString)
                matched = (title == label || desc == label)
            }
            if matched {
                matches.append(el)
            }
        }
        var rawKids: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &rawKids) == .success,
           let kids = rawKids as? [AXUIElement] {
            for kid in kids {
                if queue.count < maxNodes {
                    queue.append(kid)
                } else {
                    truncated = true
                }
            }
        }
    }
    if head < queue.count {
        truncated = true
    }
    if matches.isEmpty {
        return ["status": "ineligible", "reason": truncated ? "tree_truncated" : "not_found"]
    }
    // Always verify label when both identifier and label are provided (including single-match)
    // so a stale or truncated snapshot never presses an unrelated button sharing an identifier.
    if !identifier.isEmpty && !label.isEmpty {
        matches = matches.filter { el in
            axStringAttr(el, kAXTitleAttribute as CFString) == label ||
                axStringAttr(el, kAXDescriptionAttribute as CFString) == label
        }
        if matches.isEmpty {
            return ["status": "ineligible", "reason": "label_mismatch"]
        }
    }
    // Always verify frame geometry whenever a snapshot screen point is present,
    // including single-match, so truncated or mutated trees cannot click the wrong control.
    var frameVerified = false
    if hasPoint {
        let pt = CGPoint(x: screenX, y: screenY)
        matches = matches.filter { el in
            guard let frame = axElementFrame(el) else { return false }
            return frame.insetBy(dx: -4, dy: -4).contains(pt)
        }
        if matches.isEmpty {
            return ["status": "ineligible", "reason": "point_mismatch"]
        }
        frameVerified = true
    }
    if truncated && !frameVerified {
        return ["status": "ineligible", "reason": "tree_truncated"]
    }
    guard matches.count == 1, let target = matches.first else {
        return ["status": "ineligible", "reason": "ambiguous_match", "count": matches.count]
    }
    var rawEnabled: CFTypeRef?
    if AXUIElementCopyAttributeValue(target, kAXEnabledAttribute as CFString, &rawEnabled) == .success,
       let enabled = rawEnabled as? Bool, !enabled {
        return ["status": "ineligible", "reason": "disabled"]
    }
    var rawActions: CFArray?
    guard AXUIElementCopyActionNames(target, &rawActions) == .success,
          let actions = rawActions as? [String],
          actions.contains(kAXPressAction as String) else {
        return ["status": "ineligible", "reason": "no_press_action"]
    }
    AXUIElementSetMessagingTimeout(target, 0.5)
    let pressErr = AXUIElementPerformAction(target, kAXPressAction as CFString)
    if pressErr == .success {
        return ["status": "pressed", "role": role]
    }
    switch pressErr {
    case .actionUnsupported, .attributeUnsupported, .illegalArgument, .invalidUIElement, .notImplemented, .apiDisabled, .parameterizedAttributeUnsupported:
        return ["status": "press_not_applied", "ax_error": Int(pressErr.rawValue), "role": role]
    default:
        return ["status": "press_unknown", "ax_error": Int(pressErr.rawValue), "role": role]
    }
}

private let pointAXProtectedAttribute = "AXProtected" as CFString
private let pointSecureRoleNames: Set<String> = [
    "AXSecureTextField",
    "AXSecureTextArea",
    "AXPasswordField",
]
private let pointExcludedWindowOwners: Set<String> = [
    "window server",
    "windowserver",
    "dock",
    "lingerwindowshare",
    "linger-window-share",
    "linger window share",
]
private let pointElectronBundlePrefixes: [String] = [
    "com.tinyspeck.slackmacgap",
    "notion.id",
    "com.notion.",
    "com.microsoft.vscode",
    "md.obsidian",
    "com.linear",
    "com.hnc.discord",
    "com.figma.",
    "com.todesktop.230313mzl4w4u92",
    "com.cursor.",
    "com.exafunction.windsurf",
    "com.codeium.windsurf",
    "com.electron.lark",
    "com.bytedance.lark",
    "com.bytedance.feishu",
    "com.larksuite.",
    "com.google.chrome",
    "com.microsoft.edgemac",
    "company.thebrowser.browser",
    "com.brave.browser",
    "com.github.electron",
    "org.chromium.",
]

private struct PointWindowHit {
    let pid: Int
    let windowID: Int64
    let appName: String
    let bundleID: String
    let appPath: String
    var windowTitle: String
    let bounds: CGRect
}

private struct PointChainNode {
    let element: AXUIElement
    let role: String
    let subrole: String
    let isSelfSecure: Bool
    let canReadSelfValue: Bool
}

private final class PointCachedEntry {
    let token: String
    let windowHit: PointWindowHit
    let nodes: [PointChainNode]
    let hitWasSecure: Bool
    var depthIndex: Int
    var browserURL: String

    init(
        token: String,
        windowHit: PointWindowHit,
        nodes: [PointChainNode],
        hitWasSecure: Bool,
        depthIndex: Int,
        browserURL: String
    ) {
        self.token = token
        self.windowHit = windowHit
        self.nodes = nodes
        self.hitWasSecure = hitWasSecure
        self.depthIndex = depthIndex
        self.browserURL = browserURL
    }
}

private final class PointQueryState {
    private var nextTokenSeq: UInt64 = 0
    private var boostedPIDs: Set<pid_t> = []
    private var entriesByToken: [String: PointCachedEntry] = [:]
    private var tokenOrder: [String] = []
    private let maxEntries = 8

    func maybeBoostElectronAX(pid: Int, bundleID: String) {
        guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
            return
        }
        let pidKey = pid_t(pid)
        guard !boostedPIDs.contains(pidKey), pointNeedsElectronAXBoost(bundleID: bundleID) else {
            return
        }
        boostedPIDs.insert(pidKey)
        _ = enableElectronAccessibility(pid: pid, timeout: 0.04)
    }

    func store(
        windowHit: PointWindowHit,
        nodes: [PointChainNode],
        hitWasSecure: Bool,
        browserURL: String
    ) -> PointCachedEntry {
        nextTokenSeq &+= 1
        let token = "pt_\(nextTokenSeq)"
        let entry = PointCachedEntry(
            token: token,
            windowHit: windowHit,
            nodes: nodes,
            hitWasSecure: hitWasSecure,
            depthIndex: 0,
            browserURL: browserURL
        )
        entriesByToken[token] = entry
        tokenOrder.append(token)
        while tokenOrder.count > maxEntries {
            let evicted = tokenOrder.removeFirst()
            entriesByToken.removeValue(forKey: evicted)
        }
        return entry
    }

    func lookup(_ token: String) -> PointCachedEntry? {
        guard let entry = entriesByToken[token] else {
            return nil
        }
        if let idx = tokenOrder.firstIndex(of: token) {
            tokenOrder.remove(at: idx)
            tokenOrder.append(token)
        }
        return entry
    }
}

private func pointNeedsElectronAXBoost(bundleID: String) -> Bool {
    let lower = bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !lower.isEmpty else {
        return false
    }
    if lower.contains("electron") {
        return true
    }
    for prefix in pointElectronBundlePrefixes where lower.hasPrefix(prefix) {
        return true
    }
    return false
}

private func pointRectDict(_ rect: CGRect) -> [String: Any] {
    [
        "x": sanitizeFiniteDouble(Double(rect.origin.x)),
        "y": sanitizeFiniteDouble(Double(rect.origin.y)),
        "width": sanitizeFiniteDouble(Double(rect.size.width)),
        "height": sanitizeFiniteDouble(Double(rect.size.height)),
    ]
}

private func pointTruncateText(_ text: String, maxChars: Int) -> (text: String, truncated: Bool) {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard maxChars > 0 else {
        return ("", !trimmed.isEmpty)
    }
    if trimmed.count <= maxChars {
        return (trimmed, false)
    }
    let idx = trimmed.index(trimmed.startIndex, offsetBy: maxChars)
    return (String(trimmed[..<idx]), true)
}

private func pointAXCopyParent(_ element: AXUIElement, timeout: Float) -> AXUIElement? {
    AXUIElementSetMessagingTimeout(element, timeout)
    var rawParent: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, kAXParentAttribute as CFString, &rawParent) == .success,
          let ref = rawParent,
          CFGetTypeID(ref) == AXUIElementGetTypeID() else {
        return nil
    }
    let parent = unsafeBitCast(ref, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(parent, timeout)
    return parent
}

private func pointAXDisplayValue(_ element: AXUIElement, _ attr: CFString) -> String {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
          let value = raw else {
        return ""
    }
    if let str = value as? String {
        return str
    }
    if let attrStr = value as? NSAttributedString {
        return attrStr.string
    }
    if let num = value as? NSNumber {
        if CFGetTypeID(num) == CFBooleanGetTypeID() {
            return num.boolValue ? "true" : "false"
        }
        return num.stringValue
    }
    return ""
}

private func pointAXURLString(_ element: AXUIElement, _ attr: CFString) -> String {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
          let value = raw else {
        return ""
    }
    if let url = value as? URL {
        return url.absoluteString.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let nsurl = value as? NSURL, let abs = nsurl.absoluteString {
        return abs.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let str = value as? String {
        return str.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return ""
}

private func pointInspectElementSecurity(
    _ element: AXUIElement,
    timeout: Float
) -> (role: String, subrole: String, isSecure: Bool, canReadValue: Bool) {
    AXUIElementSetMessagingTimeout(element, timeout)
    let (role, roleErr) = axCopyStringAttr(element, kAXRoleAttribute as CFString)
    let roleReadable = roleErr == .success && !role.isEmpty
    let (subrole, subroleErr) = axCopyStringAttr(element, kAXSubroleAttribute as CFString)
    let subroleOk = subroleErr == .success || subroleErr == .attributeUnsupported || subroleErr == .noValue
    var isProtected = false
    var rawProtected: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, pointAXProtectedAttribute, &rawProtected) == .success,
       let protVal = rawProtected {
        if let flag = protVal as? Bool, flag {
            isProtected = true
        } else if let num = protVal as? NSNumber, num.boolValue {
            isProtected = true
        }
    }
    let secureByRole = pointSecureRoleNames.contains(role) || pointSecureRoleNames.contains(subrole)
    let secureByName = subrole.range(of: "secure", options: .caseInsensitive) != nil ||
        subrole.range(of: "password", options: .caseInsensitive) != nil ||
        role.range(of: "secure", options: .caseInsensitive) != nil ||
        role.range(of: "password", options: .caseInsensitive) != nil
    let isSecure = isProtected || secureByRole || secureByName
    let canReadValue = !isSecure && roleReadable && subroleOk
    return (role: role, subrole: subrole, isSecure: isSecure, canReadValue: canReadValue)
}

private func pointChainIsSecure(_ nodes: [PointChainNode], hitWasSecure: Bool = false) -> Bool {
    if hitWasSecure {
        return true
    }
    for idx in 0..<nodes.count where nodes[idx].isSelfSecure {
        return true
    }
    return false
}

private func pointChainCanReadValue(_ nodes: [PointChainNode], fromIndex: Int, hitWasSecure: Bool = false) -> Bool {
    if pointChainIsSecure(nodes, hitWasSecure: hitWasSecure) {
        return false
    }
    guard fromIndex >= 0, fromIndex < nodes.count else {
        return false
    }
    for idx in fromIndex..<nodes.count {
        if nodes[idx].isSelfSecure || !nodes[idx].canReadSelfValue {
            return false
        }
    }
    return true
}

private func findPointTargetWindow(x: Double, y: Double, excludePIDs: Set<Int>) -> PointWindowHit? {
    guard x.isFinite, y.isFinite else {
        return nil
    }
    let selfPID = Int(ProcessInfo.processInfo.processIdentifier)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let pt = CGPoint(x: x, y: y)
    for w in list {
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
        if ownerPID <= 0 || ownerPID == selfPID || excludePIDs.contains(ownerPID) {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer < 0 || layer > 25 {
            continue
        }
        let boundsDict = w[kCGWindowBounds as String] as? [String: Any]
        let wx = sanitizeFiniteDouble((boundsDict?["X"] as? NSNumber)?.doubleValue ?? 0.0)
        let wy = sanitizeFiniteDouble((boundsDict?["Y"] as? NSNumber)?.doubleValue ?? 0.0)
        let ww = sanitizeFiniteDouble((boundsDict?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let wh = sanitizeFiniteDouble((boundsDict?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if ww <= 4.0 || wh <= 4.0 {
            continue
        }
        let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let lowerOwner = ownerName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if pointExcludedWindowOwners.contains(lowerOwner) {
            continue
        }
        let rect = CGRect(x: wx, y: wy, width: ww, height: wh)
        if !rect.contains(pt) {
            continue
        }
        let running = NSRunningApplication(processIdentifier: pid_t(ownerPID))
        let bundleID = running?.bundleIdentifier ?? ""
        let lowerBundle = bundleID.lowercased()
        if lowerBundle == "com.heylinger.window-share" ||
            lowerBundle == "dev.oldwinter.lingerx.window-share" ||
            lowerBundle == "com.apple.dock" ||
            lowerBundle == "com.apple.windowserver" {
            continue
        }
        let localizedName = running?.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let appName = localizedName.isEmpty ? ownerName : localizedName
        let appPath = running?.bundleURL?.path ?? ""
        let windowID = (w[kCGWindowNumber as String] as? NSNumber)?.int64Value ?? 0
        let windowTitle = (w[kCGWindowName as String] as? String) ?? ""
        return PointWindowHit(
            pid: ownerPID,
            windowID: windowID,
            appName: appName,
            bundleID: bundleID,
            appPath: appPath,
            windowTitle: windowTitle,
            bounds: rect
        )
    }
    return nil
}

private func pointCollectChain(
    hitElement: AXUIElement,
    windowHit: PointWindowHit,
    timeout: Float
) -> (nodes: [PointChainNode], hitWasSecure: Bool, browserURL: String, resolvedWindowTitle: String) {
    var current = hitElement
    AXUIElementSetMessagingTimeout(current, timeout)
    var hitWasSecure = false
    var liftSteps = 0
    while liftSteps < 16 {
        if pointInspectElementSecurity(current, timeout: timeout).isSecure {
            hitWasSecure = true
        }
        if let frame = axElementFrame(current), frame.width >= 4.0, frame.height >= 4.0 {
            break
        }
        guard let parent = pointAXCopyParent(current, timeout: timeout) else {
            break
        }
        let parentRole = axStringAttr(parent, kAXRoleAttribute as CFString)
        if parentRole == "AXApplication" {
            break
        }
        current = parent
        liftSteps += 1
    }

    var nodes: [PointChainNode] = []
    var browserURL = ""
    var resolvedWindowTitle = windowHit.windowTitle
    var cursor: AXUIElement? = current
    while let el = cursor, nodes.count < 16 {
        let info = pointInspectElementSecurity(el, timeout: timeout)
        if info.isSecure {
            hitWasSecure = true
        }
        if info.role == "AXApplication" {
            break
        }
        if browserURL.isEmpty {
            if info.role == "AXWebArea" {
                browserURL = pointAXURLString(el, kAXURLAttribute as CFString)
            } else if info.role == "AXWindow" {
                browserURL = pointAXURLString(el, kAXDocumentAttribute as CFString)
            }
        }
        if resolvedWindowTitle.isEmpty && info.role == "AXWindow" {
            resolvedWindowTitle = axStringAttr(el, kAXTitleAttribute as CFString)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        }
        nodes.append(
            PointChainNode(
                element: el,
                role: info.role,
                subrole: info.subrole,
                isSelfSecure: info.isSecure,
                canReadSelfValue: info.canReadValue
            )
        )
        if info.role == "AXWindow" {
            break
        }
        cursor = pointAXCopyParent(el, timeout: timeout)
    }
    return (
        nodes: nodes,
        hitWasSecure: hitWasSecure,
        browserURL: browserURL,
        resolvedWindowTitle: resolvedWindowTitle
    )
}

private func pointBuildHoverPayload(reqID: Any, entry: PointCachedEntry) -> [String: Any] {
    let idx = max(0, min(entry.nodes.count - 1, entry.depthIndex))
    let node = entry.nodes[idx]
    let isSecure = pointChainIsSecure(entry.nodes, hitWasSecure: entry.hitWasSecure)
    let canReadValue = pointChainCanReadValue(
        entry.nodes,
        fromIndex: idx,
        hitWasSecure: entry.hitWasSecure
    )
    AXUIElementSetMessagingTimeout(node.element, 0.020)
    let roleDescription = axStringAttr(node.element, kAXRoleDescriptionAttribute as CFString)
    let title = axStringAttr(node.element, kAXTitleAttribute as CFString)
    let desc = axStringAttr(node.element, kAXDescriptionAttribute as CFString)
    let valuePreview: String
    if canReadValue {
        valuePreview = pointTruncateText(
            pointAXDisplayValue(node.element, kAXValueAttribute as CFString),
            maxChars: 240
        ).text
    } else {
        valuePreview = ""
    }
    let resolvedBounds: CGRect
    if let frame = axElementFrame(node.element), frame.width >= 4.0, frame.height >= 4.0 {
        resolvedBounds = frame
    } else {
        resolvedBounds = entry.windowHit.bounds
    }
    return [
        "id": reqID,
        "ok": true,
        "found": true,
        "kind": "ax_element",
        "token": entry.token,
        "pid": entry.windowHit.pid,
        "window_id": entry.windowHit.windowID,
        "app_name": entry.windowHit.appName,
        "bundle_id": entry.windowHit.bundleID,
        "app_path": entry.windowHit.appPath,
        "window_title": entry.windowHit.windowTitle,
        "role": node.role,
        "subrole": node.subrole,
        "role_description": roleDescription,
        "title": title,
        "description": desc,
        "value_preview": valuePreview,
        "is_secure": isSecure,
        "bounds": pointRectDict(resolvedBounds),
        "depth_index": idx,
        "max_depth_index": max(0, entry.nodes.count - 1),
        "browser_url": entry.browserURL,
    ]
}

private func pointWindowFallbackHoverPayload(
    reqID: Any,
    windowHit: PointWindowHit,
    isSecure: Bool = false
) -> [String: Any] {
    [
        "id": reqID,
        "ok": true,
        "found": true,
        "kind": "window_fallback",
        "pid": windowHit.pid,
        "window_id": windowHit.windowID,
        "app_name": windowHit.appName,
        "bundle_id": windowHit.bundleID,
        "app_path": windowHit.appPath,
        "window_title": windowHit.windowTitle,
        "is_secure": isSecure,
        "bounds": pointRectDict(windowHit.bounds),
        "depth_index": 0,
        "max_depth_index": 0,
    ]
}

private func pointElementAt(
    reqID: Any,
    x: Double,
    y: Double,
    excludePIDs: [Int],
    state: PointQueryState
) -> [String: Any] {
    guard var windowHit = findPointTargetWindow(x: x, y: y, excludePIDs: Set(excludePIDs)) else {
        return ["id": reqID, "ok": true, "found": false]
    }
    state.maybeBoostElectronAX(pid: windowHit.pid, bundleID: windowHit.bundleID)
    guard AXIsProcessTrusted(), windowHit.pid > 0, windowHit.pid <= Int(Int32.max) else {
        return pointWindowFallbackHoverPayload(reqID: reqID, windowHit: windowHit)
    }
    let appEl = AXUIElementCreateApplication(pid_t(windowHit.pid))
    AXUIElementSetMessagingTimeout(appEl, 0.020)
    var hitEl: AXUIElement?
    guard AXUIElementCopyElementAtPosition(appEl, Float(x), Float(y), &hitEl) == .success,
          let resolvedHit = hitEl else {
        return pointWindowFallbackHoverPayload(reqID: reqID, windowHit: windowHit)
    }
    let collected = pointCollectChain(hitElement: resolvedHit, windowHit: windowHit, timeout: 0.020)
    guard !collected.nodes.isEmpty else {
        return pointWindowFallbackHoverPayload(
            reqID: reqID,
            windowHit: windowHit,
            isSecure: collected.hitWasSecure
        )
    }
    windowHit.windowTitle = collected.resolvedWindowTitle
    let entry = state.store(
        windowHit: windowHit,
        nodes: collected.nodes,
        hitWasSecure: collected.hitWasSecure,
        browserURL: collected.browserURL
    )
    return pointBuildHoverPayload(reqID: reqID, entry: entry)
}

private func pointAdjustDepth(
    reqID: Any,
    token: String,
    delta: Int,
    state: PointQueryState
) -> [String: Any] {
    guard !token.isEmpty,
          let entry = state.lookup(token),
          !entry.nodes.isEmpty else {
        return ["id": reqID, "ok": true, "found": false]
    }
    let clamped = max(0, min(entry.nodes.count - 1, entry.depthIndex + delta))
    entry.depthIndex = clamped
    return pointBuildHoverPayload(reqID: reqID, entry: entry)
}

private func pointResolveBrowserURL(
    entry: PointCachedEntry,
    remainingTimeout: () -> Float?
) -> String {
    if !entry.browserURL.isEmpty {
        return entry.browserURL
    }
    var windowEl: AXUIElement?
    for node in entry.nodes {
        guard let timeout = remainingTimeout() else {
            return ""
        }
        AXUIElementSetMessagingTimeout(node.element, timeout)
        if node.role == "AXWebArea" {
            let url = pointAXURLString(node.element, kAXURLAttribute as CFString)
            if !url.isEmpty {
                entry.browserURL = url
                return url
            }
        }
        if node.role == "AXWindow" {
            windowEl = node.element
            let doc = pointAXURLString(node.element, kAXDocumentAttribute as CFString)
            if !doc.isEmpty {
                entry.browserURL = doc
                return doc
            }
        }
    }
    if windowEl == nil, var cursor = entry.nodes.last?.element {
        for _ in 0..<16 {
            guard let timeout = remainingTimeout(),
                  let parent = pointAXCopyParent(cursor, timeout: timeout) else {
                break
            }
            let role = axStringAttr(parent, kAXRoleAttribute as CFString)
            if role == "AXWebArea" {
                let url = pointAXURLString(parent, kAXURLAttribute as CFString)
                if !url.isEmpty {
                    entry.browserURL = url
                    return url
                }
            }
            if role == "AXWindow" {
                windowEl = parent
                let doc = pointAXURLString(parent, kAXDocumentAttribute as CFString)
                if !doc.isEmpty {
                    entry.browserURL = doc
                    return doc
                }
                break
            }
            if role == "AXApplication" {
                break
            }
            cursor = parent
        }
    }
    guard let rootWin = windowEl else {
        return ""
    }
    var queue: [AXUIElement] = [rootWin]
    var head = 0
    while head < queue.count && head < 24 {
        guard let timeout = remainingTimeout() else {
            break
        }
        let el = queue[head]
        head += 1
        AXUIElementSetMessagingTimeout(el, timeout)
        let role = axStringAttr(el, kAXRoleAttribute as CFString)
        if role == "AXWebArea" {
            let url = pointAXURLString(el, kAXURLAttribute as CFString)
            if !url.isEmpty {
                entry.browserURL = url
                return url
            }
            continue
        }
        var rawKids: CFTypeRef?
        if AXUIElementCopyAttributeValue(el, kAXChildrenAttribute as CFString, &rawKids) == .success,
           let kids = rawKids as? [AXUIElement] {
            for kid in kids where queue.count < 24 {
                queue.append(kid)
            }
        }
    }
    return ""
}

private func pointSiblingSnippet(_ element: AXUIElement, maxChars: Int) -> (text: String, truncated: Bool) {
    let title = axStringAttr(element, kAXTitleAttribute as CFString).trimmingCharacters(in: .whitespacesAndNewlines)
    let value = pointAXDisplayValue(element, kAXValueAttribute as CFString).trimmingCharacters(in: .whitespacesAndNewlines)
    let desc = axStringAttr(element, kAXDescriptionAttribute as CFString).trimmingCharacters(in: .whitespacesAndNewlines)
    var parts: [String] = []
    for candidate in [title, value, desc] where !candidate.isEmpty {
        if !parts.contains(candidate) {
            parts.append(candidate)
        }
    }
    let joined = parts.joined(separator: " ")
    return pointTruncateText(joined, maxChars: maxChars)
}

private func pointExtractContext(
    reqID: Any,
    token: String?,
    x: Double,
    y: Double,
    excludePIDs: [Int],
    requestedMaxChars: Int?,
    requestedMaxSiblings: Int?,
    state: PointQueryState
) -> [String: Any] {
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ 180_000_000
    func remainingTimeout(cap: Float = 0.020) -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs {
            return nil
        }
        let rem = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return rem > 0.001 ? min(cap, rem) : nil
    }

    let maxChars = max(64, min(32_000, requestedMaxChars ?? 3200))
    let maxSiblings = max(0, min(64, requestedMaxSiblings ?? 12))

    var resolvedEntry: PointCachedEntry?
    if let tok = token, !tok.isEmpty, let cached = state.lookup(tok), !cached.nodes.isEmpty {
        resolvedEntry = cached
    } else {
        guard var windowHit = findPointTargetWindow(x: x, y: y, excludePIDs: Set(excludePIDs)) else {
            return ["id": reqID, "ok": true, "found": false]
        }
        state.maybeBoostElectronAX(pid: windowHit.pid, bundleID: windowHit.bundleID)
        var fallbackSecure = false
        if AXIsProcessTrusted(),
           windowHit.pid > 0,
           windowHit.pid <= Int(Int32.max),
           let timeout = remainingTimeout(cap: 0.020) {
            let appEl = AXUIElementCreateApplication(pid_t(windowHit.pid))
            AXUIElementSetMessagingTimeout(appEl, timeout)
            var hitEl: AXUIElement?
            if AXUIElementCopyElementAtPosition(appEl, Float(x), Float(y), &hitEl) == .success,
               let resolvedHit = hitEl,
               let chainTimeout = remainingTimeout(cap: 0.020) {
                let collected = pointCollectChain(hitElement: resolvedHit, windowHit: windowHit, timeout: chainTimeout)
                fallbackSecure = collected.hitWasSecure
                if !collected.nodes.isEmpty {
                    windowHit.windowTitle = collected.resolvedWindowTitle
                    resolvedEntry = state.store(
                        windowHit: windowHit,
                        nodes: collected.nodes,
                        hitWasSecure: collected.hitWasSecure,
                        browserURL: collected.browserURL
                    )
                }
            }
        }
        if resolvedEntry == nil {
            return [
                "id": reqID,
                "ok": true,
                "found": true,
                "kind": "window_fallback",
                "pid": windowHit.pid,
                "window_id": windowHit.windowID,
                "app_name": windowHit.appName,
                "bundle_id": windowHit.bundleID,
                "app_path": windowHit.appPath,
                "window_title": windowHit.windowTitle,
                "browser_url": "",
                "role": "",
                "subrole": "",
                "role_description": "",
                "title": "",
                "description": "",
                "value": "",
                "selected_text": "",
                "is_secure": fallbackSecure,
                "bounds": pointRectDict(windowHit.bounds),
                "surrounding": [],
                "truncated": false,
            ]
        }
    }

    guard let entry = resolvedEntry else {
        return ["id": reqID, "ok": true, "found": false]
    }
    let idx = max(0, min(entry.nodes.count - 1, entry.depthIndex))
    let targetNode = entry.nodes[idx]
    let isSecure = pointChainIsSecure(entry.nodes, hitWasSecure: entry.hitWasSecure)
    let canReadValue = pointChainCanReadValue(
        entry.nodes,
        fromIndex: idx,
        hitWasSecure: entry.hitWasSecure
    )

    var truncated = false
    var roleDescription = ""
    var title = ""
    var desc = ""
    var value = ""
    var selectedText = ""
    var resolvedBounds = entry.windowHit.bounds

    if let timeout = remainingTimeout(cap: 0.020) {
        AXUIElementSetMessagingTimeout(targetNode.element, timeout)
        roleDescription = axStringAttr(targetNode.element, kAXRoleDescriptionAttribute as CFString)
        title = axStringAttr(targetNode.element, kAXTitleAttribute as CFString)
        desc = axStringAttr(targetNode.element, kAXDescriptionAttribute as CFString)
        if let frame = axElementFrame(targetNode.element), frame.width >= 4.0, frame.height >= 4.0 {
            resolvedBounds = frame
        }
        if canReadValue {
            let rawVal = pointAXDisplayValue(targetNode.element, kAXValueAttribute as CFString)
            let clippedVal = pointTruncateText(rawVal, maxChars: maxChars)
            value = clippedVal.text
            if clippedVal.truncated {
                truncated = true
            }
            if let selTimeout = remainingTimeout(cap: 0.020) {
                AXUIElementSetMessagingTimeout(targetNode.element, selTimeout)
                let rawSel = pointAXDisplayValue(targetNode.element, kAXSelectedTextAttribute as CFString)
                let clippedSel = pointTruncateText(rawSel, maxChars: maxChars)
                selectedText = clippedSel.text
                if clippedSel.truncated {
                    truncated = true
                }
            } else {
                truncated = true
            }
        }
    } else {
        truncated = true
    }

    let browserURL = pointResolveBrowserURL(entry: entry, remainingTimeout: { remainingTimeout(cap: 0.020) })

    var surrounding: [[String: String]] = []
    var remainingChars = max(0, maxChars - value.count)
    if !isSecure && maxSiblings > 0 {
        var containers: [(container: AXUIElement, skipSelf: AXUIElement?)] = []
        let parentEl: AXUIElement?
        if idx + 1 < entry.nodes.count {
            parentEl = entry.nodes[idx + 1].element
        } else if let timeout = remainingTimeout(cap: 0.020) {
            parentEl = pointAXCopyParent(targetNode.element, timeout: timeout)
        } else {
            parentEl = nil
            truncated = true
        }
        if let parent = parentEl {
            containers.append((container: parent, skipSelf: nil))
            let grandparentEl: AXUIElement?
            if idx + 2 < entry.nodes.count {
                grandparentEl = entry.nodes[idx + 2].element
            } else if let timeout = remainingTimeout(cap: 0.020) {
                grandparentEl = pointAXCopyParent(parent, timeout: timeout)
            } else {
                grandparentEl = nil
                truncated = true
            }
            if let grandparent = grandparentEl {
                containers.append((container: grandparent, skipSelf: parent))
            }
        }

        outer: for spec in containers {
            guard let timeout = remainingTimeout(cap: 0.020) else {
                truncated = true
                break
            }
            AXUIElementSetMessagingTimeout(spec.container, timeout)
            var rawKids: CFTypeRef?
            guard AXUIElementCopyAttributeValue(spec.container, kAXChildrenAttribute as CFString, &rawKids) == .success,
                  let kids = rawKids as? [AXUIElement] else {
                continue
            }
            for child in kids {
                if CFEqual(child, targetNode.element) {
                    continue
                }
                if let skip = spec.skipSelf, CFEqual(child, skip) {
                    continue
                }
                guard let childTimeout = remainingTimeout(cap: 0.020) else {
                    truncated = true
                    break outer
                }
                let sec = pointInspectElementSecurity(child, timeout: childTimeout)
                if sec.isSecure || !sec.canReadValue {
                    continue
                }
                if surrounding.count >= maxSiblings || remainingChars <= 0 {
                    truncated = true
                    break outer
                }
                let itemCap = min(320, remainingChars)
                let snippet = pointSiblingSnippet(child, maxChars: itemCap)
                if snippet.text.isEmpty {
                    continue
                }
                if snippet.truncated {
                    truncated = true
                }
                surrounding.append([
                    "role": sec.role,
                    "text": snippet.text,
                ])
                remainingChars = max(0, remainingChars - snippet.text.count)
            }
        }
    }

    return [
        "id": reqID,
        "ok": true,
        "found": true,
        "kind": "ax_element",
        "pid": entry.windowHit.pid,
        "window_id": entry.windowHit.windowID,
        "app_name": entry.windowHit.appName,
        "bundle_id": entry.windowHit.bundleID,
        "app_path": entry.windowHit.appPath,
        "window_title": entry.windowHit.windowTitle,
        "browser_url": browserURL,
        "role": targetNode.role,
        "subrole": targetNode.subrole,
        "role_description": roleDescription,
        "title": title,
        "description": desc,
        "value": value,
        "selected_text": selectedText,
        "is_secure": isSecure,
        "bounds": pointRectDict(resolvedBounds),
        "surrounding": surrounding,
        "truncated": truncated,
    ]
}

private func extractMacCGQueryRequestID(_ object: [String: Any]) -> Any? {
    if let str = object["id"] as? String, !str.isEmpty {
        return str
    }
    if let num = object["id"] as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
        return num
    }
    return nil
}

private func runMacCGQueryDaemon() {
    let pointState = PointQueryState()
    emitMacCGQueryJSON(["ready": macCGQueryReadyProtocol])
    while let line = readLine(strippingNewline: true) {
        autoreleasepool {
            guard let data = line.data(using: .utf8),
                  let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let reqID = extractMacCGQueryRequestID(object) else {
                return
            }
            let op = (object["op"] as? String) ?? ""
            switch op {
            case "window_display_info":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryWindowDisplayInfo(pid: pid, windowID: wid),
                ])
            case "modal_panels":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let layers = (object["layers"] as? [NSNumber])?.map(\.intValue) ?? [8, 3]
                let allowAX = (object["allow_ax_fallback"] as? Bool) == true
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryModalPanels(pid: pid, layers: layers, allowAXFallback: allowAX),
                ])
            case "all_floating_panels":
                let layer = (object["layer"] as? NSNumber)?.intValue ?? 3
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryAllFloatingPanels(layer: layer),
                ])
            case "app_path_by_name":
                let name = (object["name"] as? String) ?? ""
                let customDirs = object["dirs"] as? [String]
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": queryAppPathByName(name, customDirs: customDirs),
                ])
            case "activate_pid":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": activateProcessPID(pid),
                ])
            case "ax_trusted":
                let probePID = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": isAXTrustedForWindows(probePID: probePID),
                ])
            case "enable_electron_ax":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": enableElectronAccessibility(pid: pid),
                ])
            case "background_ax_type":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                let text = (object["text"] as? String) ?? ""
                let replaceAll = (object["replace_all"] as? Bool) == true
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": backgroundAXTypeText(pid: pid, windowID: wid, text: text, replaceAll: replaceAll),
                ])
            case "background_ax_press":
                let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                let wid = (object["window_id"] as? NSNumber)?.int64Value ?? 0
                let role = (object["role"] as? String) ?? ""
                let identifier = (object["identifier"] as? String) ?? ""
                let label = (object["label"] as? String) ?? ""
                let hasPoint = (object["has_point"] as? Bool) == true
                let screenX = sanitizeFiniteDouble((object["screen_x"] as? NSNumber)?.doubleValue ?? 0.0)
                let screenY = sanitizeFiniteDouble((object["screen_y"] as? NSNumber)?.doubleValue ?? 0.0)
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": backgroundAXPress(
                        pid: pid,
                        windowID: wid,
                        role: role,
                        identifier: identifier,
                        label: label,
                        hasPoint: hasPoint,
                        screenX: screenX,
                        screenY: screenY
                    ),
                ])
            case "point_element_at":
                let x = (object["x"] as? NSNumber)?.doubleValue ?? Double.nan
                let y = (object["y"] as? NSNumber)?.doubleValue ?? Double.nan
                let excludePIDs = (object["exclude_pids"] as? [NSNumber])?.map(\.intValue) ?? []
                emitMacCGQueryJSON(
                    pointElementAt(reqID: reqID, x: x, y: y, excludePIDs: excludePIDs, state: pointState)
                )
            case "point_adjust_depth":
                let token = (object["token"] as? String) ?? ""
                let delta = (object["delta"] as? NSNumber)?.intValue ?? 0
                emitMacCGQueryJSON(
                    pointAdjustDepth(reqID: reqID, token: token, delta: delta, state: pointState)
                )
            case "point_extract_context":
                let token = object["token"] as? String
                let x = (object["x"] as? NSNumber)?.doubleValue ?? Double.nan
                let y = (object["y"] as? NSNumber)?.doubleValue ?? Double.nan
                let excludePIDs = (object["exclude_pids"] as? [NSNumber])?.map(\.intValue) ?? []
                let maxChars = (object["max_chars"] as? NSNumber)?.intValue
                let maxSiblings = (object["max_siblings"] as? NSNumber)?.intValue
                emitMacCGQueryJSON(
                    pointExtractContext(
                        reqID: reqID,
                        token: token,
                        x: x,
                        y: y,
                        excludePIDs: excludePIDs,
                        requestedMaxChars: maxChars,
                        requestedMaxSiblings: maxSiblings,
                        state: pointState
                    )
                )
            default:
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": false,
                    "error": "unsupported_op",
                ])
            }
        }
    }
}
// END LINGER_MAC_CG_QUERY

// powerd uses the same clamshell flag in docked mode. Clearing it there can
// put a working external display to sleep as soon as Linger quits.
private func runningDocked() -> Bool {
    guard let sources = IOPSCopyPowerSourcesInfo()?.takeRetainedValue(),
          IOPSGetProvidingPowerSourceType(sources)?.takeUnretainedValue() as String? == kIOPSACPowerValue
    else { return false }
    var count: UInt32 = 0
    guard CGGetOnlineDisplayList(0, nil, &count) == .success else { return false }
    var displays = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetOnlineDisplayList(count, &displays, &count) == .success else { return false }
    return displays.prefix(Int(count)).contains { CGDisplayIsBuiltin($0) == 0 }
}

// This mode runs without NSApplication or a capture session. The pipe belongs
// to Electron, so even a crashed parent releases its claim by closing stdin.
private func holdClosedLid(restoreOnly: Bool) -> Int32 {
    let path = FileManager.default.temporaryDirectory.appendingPathComponent("com.heylinger.closed-lid.lock").path
    if restoreOnly && access(path, F_OK) != 0 && errno == ENOENT { return EX_OK }
    let root = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPMrootDomain"))
    guard root != 0 else { return EX_UNAVAILABLE }
    defer { IOObjectRelease(root) }
    guard let lid = IORegistryEntryCreateCFProperty(root, kAppleClamshellStateKey as CFString, nil, 0)
    else { return EX_OK } // A Mac without a lid needs only the idle assertion.

    _ = lid.takeRetainedValue()
    let connection = IOPMFindPowerManagement(kIOMainPortDefault)
    guard connection != 0 else { return EX_UNAVAILABLE }
    defer { IOServiceClose(connection) }
    func setHold(_ enabled: Bool) -> Bool {
        var input: UInt64 = enabled ? 1 : 0
        let status = IOConnectCallScalarMethod(connection, UInt32(kPMSetClamshellSleepState),
                                                &input, 1, nil, nil)
        if status != KERN_SUCCESS { fputs("clamshell request failed (\(status))\n", stderr) }
        return status == KERN_SUCCESS
    }
    return runLidHold(path: path, restoreOnly: restoreOnly, docked: runningDocked, setHold: setHold)
}

// The shared flag outlives a killed helper. A nonempty lock file identifies
// an outstanding Linger claim. Never clear it under another live holder.
private func runLidHold(path: String, restoreOnly: Bool, docked: () -> Bool, setHold: (Bool) -> Bool) -> Int32 {
    let lock = open(path, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
    guard lock >= 0 else { return EX_OSERR }
    defer { close(lock) }
    var info = stat()
    guard fstat(lock, &info) == 0, info.st_uid == getuid(), info.st_nlink == 1,
          info.st_mode & S_IFMT == S_IFREG else { return EX_OSERR }

    // Serialize first claims and releases. Only a live holder can then block recovery.
    func withChangeLock(_ operation: () -> Int32) -> Int32 {
        let gate = open(path + ".change", O_CREAT | O_RDWR | O_NOFOLLOW | O_EXLOCK, 0o600)
        guard gate >= 0 else { return EX_OSERR }
        defer { close(gate) }
        return operation()
    }

    func release() -> Int32 {
        guard flock(lock, LOCK_EX | LOCK_NB) == 0 else {
            return errno == EWOULDBLOCK ? EX_OK : EX_OSERR
        }
        defer { _ = flock(lock, LOCK_UN) }
        guard fstat(lock, &info) == 0 else { return EX_OSERR }
        if info.st_size == 0 { return EX_OK }
        if !docked() && !setHold(false) { return EX_IOERR }
        return ftruncate(lock, 0) == 0 ? EX_OK : EX_OSERR
    }
    if restoreOnly { return withChangeLock(release) }

    // Closing stdin from a signal handler lets the next signal close a reused lock fd.
    enum Stop { static var writer: Int32 = -1 }
    var wake = [Int32](repeating: -1, count: 2)
    guard Darwin.pipe(&wake) == 0 else { return EX_OSERR }
    defer { close(wake[1]); close(wake[0]) }
    guard fcntl(wake[1], F_SETFL, O_NONBLOCK) == 0 else { return EX_OSERR }
    Stop.writer = wake[1]
    let signals = [SIGTERM, SIGINT, SIGHUP]
    for sig in signals {
        signal(sig) { _ in
            let saved = errno
            var byte: UInt8 = 1
            _ = Darwin.write(Stop.writer, &byte, 1)
            errno = saved
        }
    }
    defer { for sig in signals { signal(sig, SIG_IGN) } }
    var inputs = [STDIN_FILENO, wake[0]].map { pollfd(fd: $0, events: Int16(POLLIN), revents: 0) }
    func waitForInput(_ timeout: Int32) -> Int32 {
        var count: Int32
        repeat { count = poll(&inputs, 2, timeout) } while count < 0 && errno == EINTR
        return count
    }
    var acquired = false
    let status = withChangeLock {
        // A cancellation while waiting for the gate must still recover an older claim.
        let initial = waitForInput(0)
        guard initial >= 0 else { return EX_OSERR }
        if initial > 0 { return release() }
        guard flock(lock, LOCK_SH) == 0, fstat(lock, &info) == 0 else { return EX_OSERR }
        // Mark before IOKit so a crash is recoverable. Never erase an older claim.
        let fresh = info.st_size == 0
        if fresh && ftruncate(lock, 1) != 0 { return EX_OSERR }
        guard setHold(true) else {
            if fresh && ftruncate(lock, 0) != 0 { return EX_OSERR }
            return EX_UNAVAILABLE
        }
        acquired = true
        return EX_OK
    }
    guard acquired else { return status }
    signal(SIGPIPE, SIG_IGN)
    var result = EX_OK
    // Reassert immediately on power-source changes and wake. Keep the timer
    // for display transitions and delayed powerd updates without an event.
    var refresh = [UInt8](repeating: 0, count: 64)
    var acknowledged = false
    while true {
        let event = waitForInput(acknowledged ? 1000 : 0)
        if event < 0 { result = EX_OSERR; break }
        if inputs[1].revents != 0 { break }
        if event > 0 {
            let count = read(STDIN_FILENO, &refresh, refresh.count)
            if count < 0 && errno == EINTR { continue }
            if count < 0 { result = EX_IOERR; break }
            if count == 0 { break }
        }
        if !acknowledged {
            // A signal or EOF during IOKit acquisition must not report an active hold.
            try? FileHandle.standardOutput.write(contentsOf: Data([1]))
            acknowledged = true
            continue
        }
        if !setHold(true) {
            result = EX_UNAVAILABLE
            break
        }
    }
    guard flock(lock, LOCK_UN) == 0 else { return EX_OSERR }
    let released = withChangeLock(release)
    return released == EX_OK ? result : released
}

@main
enum LingerWindowShareMain {
    static func main() {
        if let mode = CommandLine.arguments.dropFirst().first, mode == "--keep-online" || mode == "--restore-power" {
            exit(holdClosedLid(restoreOnly: mode == "--restore-power"))
        }
        if CommandLine.arguments.dropFirst().contains("--query-daemon") {
            signal(SIGPIPE, SIG_IGN)
            _ = CGMainDisplayID()
            runMacCGQueryDaemon()
            exit(0)
        }

        if #available(macOS 14.0, *) {
            signal(SIGPIPE, SIG_IGN)
            // Initialize the CoreGraphics / AppKit WindowServer connection on the main
            // thread before ScreenCaptureKit touches CGS (prevents CGS_REQUIRE_INIT
            // SIGABRT) while keeping the helper hidden from the Dock and Cmd+Tab.
            _ = CGMainDisplayID()
            let app = NSApplication.shared
            app.setActivationPolicy(.accessory)

            let pipEnabled = CommandLine.arguments.dropFirst().contains("--pip")
            let manager = WindowShareManager(pipEnabled: pipEnabled)
            DispatchQueue.global(qos: .userInitiated).async {
                while let line = readLine(strippingNewline: true) {
                    guard let data = line.data(using: .utf8),
                          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                        continue
                    }
                    if let raw = object["watch"] as? NSNumber {
                        let pid = (object["pid"] as? NSNumber)?.intValue ?? 0
                        let appName = (object["app_name"] as? String) ?? ""
                        let bundleID = (object["bundle_id"] as? String) ?? ""
                        let taskID = (object["task_id"] as? String) ?? ""
                        manager.watch(
                            windowID: raw.uint32Value,
                            pid: pid,
                            appName: appName,
                            bundleID: bundleID,
                            taskID: taskID
                        )
                    } else if let activity = object["activity"] as? [String: Any],
                              let rawWID = activity["window_id"] as? NSNumber {
                        let taskID = (activity["task_id"] as? String) ?? ""
                        let nx = (activity["nx"] as? NSNumber)?.doubleValue ?? 0.5
                        let ny = (activity["ny"] as? NSNumber)?.doubleValue ?? 0.5
                        let sx = (activity["sx"] as? NSNumber)?.doubleValue
                        let sy = (activity["sy"] as? NSNumber)?.doubleValue
                        manager.handleActivity(taskID: taskID, windowID: rawWID.uint32Value, nx: nx, ny: ny, sx: sx, sy: sy)
                    } else if let paused = object["paused"] as? Bool {
                        manager.setPaused(paused)
                    } else if let visible = object["pip_visible"] as? Bool {
                        manager.setPiPVisible(visible)
                    } else if let taskID = object["stop_task"] as? String {
                        manager.stopTask(taskID)
                    } else if let raw = object["stop"] as? NSNumber {
                        manager.stop(windowID: raw.uint32Value)
                    } else if let stopApp = object["stop_app"] as? [String: Any] {
                        let pid = (stopApp["pid"] as? NSNumber)?.intValue ?? 0
                        let bundleID = (stopApp["bundle_id"] as? String) ?? ""
                        manager.stopApp(pid: pid, bundleID: bundleID)
                    } else if (object["stop_all"] as? Bool) == true {
                        manager.stopAll(wait: false)
                    }
                }
                manager.stopAll(wait: true)
                DispatchQueue.main.async {
                    app.terminate(nil)
                }
            }
            app.run()
        } else {
            exit(0)
        }
    }
}
