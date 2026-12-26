import AppKit
import ApplicationServices
import CoreGraphics
import Darwin
import Foundation

// Standalone macOS CoreGraphics / AppKit / Foundation JSON-line query helper.
// Invoked with `--query-daemon` when compiled into the user cache directory on
// developer hosts without a sibling LingerWindowShare.app bundle.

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

    // Walk native AX descendants of targetWindow, skipping AXWebArea, AXMenuBar,
    // and deep file-list containers (AXOutline/AXBrowser/AXTable/AXList) so
    // Save/Open sheet buttons (e.g. OKButton) are reached before maxNodes.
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
        if elRole == "AXWebArea" || elRole == "AXMenuBar" || elRole == "AXOutline" || elRole == "AXBrowser" || elRole == "AXTable" || elRole == "AXList" {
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
private let pointAXFrameAttribute = "AXFrame" as CFString
private let pointSecureRoleNames: Set<String> = [
    "AXSecureTextField",
    "AXSecureTextArea",
    "AXPasswordField",
]
private let pointExcludedWindowOwners: Set<String> = [
    "window server",
    "windowserver",
    "dock",
    "notificationcenter",
    "notification center",
    "controlcenter",
    "control center",
    "systemuiserver",
    "wallpaper",
    "windowmanager",
    "window manager",
    "menubaragent",
    "menu bar agent",
    "lingerwindowshare",
    "linger-window-share",
    "linger window share",
]
private let pointExcludedBundleExact: Set<String> = [
    "com.apple.dock",
    "com.apple.windowserver",
    "com.apple.notificationcenterui",
    "com.apple.controlcenter",
    "com.apple.systemuiserver",
    "com.apple.wallpaper.agent",
    "com.apple.windowmanager",
    "com.heylinger",
]
private let pointExcludedBundlePrefixes: [String] = [
    "com.heylinger.",
    "dev.oldwinter.lingerx",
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
private let pointElectronFrameworkRelPaths: [String] = [
    "Contents/Frameworks/Electron Framework.framework",
    "Contents/Frameworks/Chromium Embedded Framework.framework",
    "Contents/Frameworks/Google Chrome Framework.framework",
    "Contents/Frameworks/Microsoft Edge Framework.framework",
    "Contents/Frameworks/Brave Browser Framework.framework",
    "Contents/Resources/app.asar",
    "Contents/Resources/app.asar.unpacked",
]
private let pointAnonymousContainerRoles: Set<String> = [
    "AXGroup",
    "AXScrollArea",
    "AXSplitGroup",
    "AXLayoutArea",
    "AXWebArea",
    "AXUnknown",
    "AXWindow",
]
private let pointContainerRoles: Set<String> = [
    "AXGroup",
    "AXScrollArea",
    "AXSplitGroup",
    "AXLayoutArea",
    "AXWebArea",
    "AXUnknown",
    "AXWindow",
    "AXList",
    "AXOutline",
    "AXTable",
    "AXTabGroup",
    "AXToolbar",
    "AXSheet",
    "AXDrawer",
]
private let pointDecorativeRoles: Set<String> = [
    "AXStaticText",
    "AXImage",
    "AXUnknown",
    "AXGroup",
    "AXLayoutItem",
    "AXGenericElement",
]
private let pointActionableRoles: Set<String> = [
    "AXButton",
    "AXLink",
    "AXMenuItem",
    "AXTab",
    "AXCheckBox",
    "AXRadioButton",
    "AXPopUpButton",
    "AXMenuButton",
    "AXTextField",
    "AXTextArea",
    "AXSearchField",
    "AXComboBox",
    "AXSlider",
    "AXSwitch",
    "AXToolbarButton",
    "AXRow",
    "AXCell",
    "AXDisclosureTriangle",
    "AXColorWell",
    "AXStepper",
]
private let pointSnapshotAttrs: CFArray = [
    kAXRoleAttribute as CFString,
    kAXSubroleAttribute as CFString,
    kAXRoleDescriptionAttribute as CFString,
    kAXTitleAttribute as CFString,
    kAXDescriptionAttribute as CFString,
    kAXIdentifierAttribute as CFString,
    pointAXProtectedAttribute,
    pointAXFrameAttribute,
    kAXPositionAttribute as CFString,
    kAXSizeAttribute as CFString,
    kAXChildrenAttribute as CFString,
    kAXURLAttribute as CFString,
    kAXDocumentAttribute as CFString,
] as CFArray

private let pointMaxTreeDepth = 48
private let pointSnapshotMaxElements = 900
private let pointSnapshotMaxVisited = 8000
private let pointSnapshotBudgetNs: UInt64 = 220_000_000
private let pointSnapshotTTLMs: Int64 = 4_000
private let pointSnapshotMaxCount = 6
private let pointElectronRetryCooldownMs: Int64 = 300
private let pointElectronMaxRetries = 2
private let pointWindowGeomTolerance: CGFloat = 3.0
private let pointWrapperCollapseTolerance: CGFloat = 2.0

private func pointMonotonicMs() -> Int64 {
    Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
}

private struct PointAppMeta {
    let appName: String
    let bundleID: String
    let appPath: String
}

private struct PointWindowHit {
    let pid: Int
    let windowID: Int64
    let appName: String
    let bundleID: String
    let appPath: String
    var windowTitle: String
    let bounds: CGRect
    let snapshotTimestampMs: Int64
}

private struct PointChainNode {
    let element: AXUIElement
    let role: String
    let subrole: String
    let roleDescription: String
    let title: String
    let description: String
    let isSelfSecure: Bool
    let canReadSelfValue: Bool
    let clippedBounds: CGRect?
    let rawIndex: Int
}

private struct PointSnapshotNode {
    let index: Int
    let parentIndex: Int?
    let depth: Int
    let element: AXUIElement
    let role: String
    let subrole: String
    let roleDescription: String
    let title: String
    let description: String
    let identifier: String
    let isSelfSecure: Bool
    let canReadSelfValue: Bool
    let clippedBounds: CGRect?
}

private struct PointWindowSnapshot {
    let windowID: Int64
    let pid: Int
    let windowBounds: CGRect
    let matchQuality: String
    let capturedAtMs: Int64
    let nodes: [PointSnapshotNode]
    let hittableIndices: [Int]
    let browserURL: String
    let resolvedWindowTitle: String
    let truncated: Bool
    let needsBoostRetry: Bool
}

private final class PointCachedEntry {
    let token: String
    let windowHit: PointWindowHit
    let nodes: [PointChainNode]
    let rawNodes: [PointChainNode]
    let hitWasSecure: Bool
    let matchQuality: String
    var depthIndex: Int
    var browserURL: String

    init(
        token: String,
        windowHit: PointWindowHit,
        nodes: [PointChainNode],
        rawNodes: [PointChainNode],
        hitWasSecure: Bool,
        matchQuality: String,
        depthIndex: Int,
        browserURL: String
    ) {
        self.token = token
        self.windowHit = windowHit
        self.nodes = nodes
        self.rawNodes = rawNodes
        self.hitWasSecure = hitWasSecure
        self.matchQuality = matchQuality
        self.depthIndex = depthIndex
        self.browserURL = browserURL
    }
}

private final class PointQueryState {
    private var nextTokenSeq: UInt64 = 0
    private var boostedPIDs: Set<pid_t> = []
    private var boostRetryCountByPID: [pid_t: Int] = [:]
    private var electronPathCache: [String: Bool] = [:]
    private var appMetaByPID: [Int: PointAppMeta] = [:]
    private var entriesByToken: [String: PointCachedEntry] = [:]
    private var tokenOrder: [String] = []
    private var snapshotsByWindowID: [Int64: PointWindowSnapshot] = [:]
    private var snapshotOrder: [Int64] = []
    private var sessionActive = false
    private let maxEntries = 8
    private let maxAppMeta = 128

    func beginSession() {
        sessionActive = true
        snapshotsByWindowID.removeAll()
        snapshotOrder.removeAll()
        boostRetryCountByPID.removeAll()
        appMetaByPID.removeAll()
    }

    func endSession() {
        sessionActive = false
        snapshotsByWindowID.removeAll()
        snapshotOrder.removeAll()
        boostRetryCountByPID.removeAll()
        appMetaByPID.removeAll()
    }

    func appMeta(forPID pid: Int, fallbackOwnerName: String) -> PointAppMeta {
        if let cached = appMetaByPID[pid] {
            return cached
        }
        let running = NSRunningApplication(processIdentifier: pid_t(pid))
        let bundleID = running?.bundleIdentifier ?? ""
        let localizedName = running?.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let appName = localizedName.isEmpty ? fallbackOwnerName : localizedName
        let appPath = running?.bundleURL?.path ?? ""
        let meta = PointAppMeta(appName: appName, bundleID: bundleID, appPath: appPath)
        if appMetaByPID.count >= maxAppMeta {
            appMetaByPID.removeAll()
        }
        appMetaByPID[pid] = meta
        return meta
    }

    func isElectronOrChromiumApp(bundleID: String, appPath: String) -> Bool {
        if pointNeedsElectronAXBoost(bundleID: bundleID) {
            return true
        }
        let trimmedPath = appPath.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedPath.isEmpty else {
            return false
        }
        if let cached = electronPathCache[trimmedPath] {
            return cached
        }
        let fm = FileManager.default
        var detected = false
        for rel in pointElectronFrameworkRelPaths {
            if fm.fileExists(atPath: (trimmedPath as NSString).appendingPathComponent(rel)) {
                detected = true
                break
            }
        }
        electronPathCache[trimmedPath] = detected
        return detected
    }

    @discardableResult
    func maybeBoostElectronAX(pid: Int, bundleID: String, appPath: String = "") -> Bool {
        guard pid > 0, pid <= Int(Int32.max), AXIsProcessTrusted() else {
            return false
        }
        let isElectron = isElectronOrChromiumApp(bundleID: bundleID, appPath: appPath)
        guard isElectron else {
            return false
        }
        let pidKey = pid_t(pid)
        if !boostedPIDs.contains(pidKey) {
            boostedPIDs.insert(pidKey)
            _ = enableElectronAccessibility(pid: pid, timeout: 0.04)
        }
        return true
    }

    func lookupSnapshot(windowHit: PointWindowHit, nowMs: Int64) -> PointWindowSnapshot? {
        guard let snap = snapshotsByWindowID[windowHit.windowID] else {
            return nil
        }
        if snap.pid != windowHit.pid ||
            !pointRectsNearEqual(snap.windowBounds, windowHit.bounds, tolerance: pointWindowGeomTolerance) ||
            (nowMs - snap.capturedAtMs) > pointSnapshotTTLMs {
            invalidateSnapshot(windowID: windowHit.windowID)
            return nil
        }
        if snap.needsBoostRetry {
            let pidKey = pid_t(windowHit.pid)
            let retries = boostRetryCountByPID[pidKey] ?? 0
            if retries < pointElectronMaxRetries && (nowMs - snap.capturedAtMs) >= pointElectronRetryCooldownMs {
                boostRetryCountByPID[pidKey] = retries + 1
                _ = enableElectronAccessibility(pid: windowHit.pid, timeout: 0.04)
                invalidateSnapshot(windowID: windowHit.windowID)
                return nil
            }
        }
        if let idx = snapshotOrder.firstIndex(of: windowHit.windowID) {
            snapshotOrder.remove(at: idx)
            snapshotOrder.append(windowHit.windowID)
        }
        return snap
    }

    func storeSnapshot(_ snapshot: PointWindowSnapshot) {
        snapshotsByWindowID[snapshot.windowID] = snapshot
        if let idx = snapshotOrder.firstIndex(of: snapshot.windowID) {
            snapshotOrder.remove(at: idx)
        }
        snapshotOrder.append(snapshot.windowID)
        while snapshotOrder.count > pointSnapshotMaxCount {
            let evicted = snapshotOrder.removeFirst()
            snapshotsByWindowID.removeValue(forKey: evicted)
        }
    }

    func invalidateSnapshot(windowID: Int64) {
        snapshotsByWindowID.removeValue(forKey: windowID)
        if let idx = snapshotOrder.firstIndex(of: windowID) {
            snapshotOrder.remove(at: idx)
        }
    }

    func store(
        windowHit: PointWindowHit,
        nodes: [PointChainNode],
        rawNodes: [PointChainNode],
        hitWasSecure: Bool,
        matchQuality: String,
        initialDepthIndex: Int = 0,
        browserURL: String
    ) -> PointCachedEntry {
        nextTokenSeq &+= 1
        let token = "pt_\(nextTokenSeq)"
        let clampedDepth = max(0, min(max(0, nodes.count - 1), initialDepthIndex))
        let entry = PointCachedEntry(
            token: token,
            windowHit: windowHit,
            nodes: nodes,
            rawNodes: rawNodes,
            hitWasSecure: hitWasSecure,
            matchQuality: matchQuality,
            depthIndex: clampedDepth,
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

private func pointIsExcludedBundleID(_ lowerBundle: String) -> Bool {
    guard !lowerBundle.isEmpty else {
        return false
    }
    if pointExcludedBundleExact.contains(lowerBundle) {
        return true
    }
    for prefix in pointExcludedBundlePrefixes where lowerBundle.hasPrefix(prefix) {
        return true
    }
    return false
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

private func pointDisplayArea(containing pt: CGPoint) -> Double {
    var displayID: CGDirectDisplayID = 0
    var count: UInt32 = 0
    if CGGetDisplaysWithPoint(pt, 1, &displayID, &count) == .success, count > 0 {
        let b = CGDisplayBounds(displayID)
        let area = Double(b.width * b.height)
        if area.isFinite && area > 0 {
            return area
        }
    }
    let mainBounds = CGDisplayBounds(CGMainDisplayID())
    let mainArea = Double(mainBounds.width * mainBounds.height)
    return (mainArea.isFinite && mainArea > 0) ? mainArea : (1440.0 * 900.0)
}

private func pointRectDict(_ rect: CGRect) -> [String: Any] {
    [
        "x": sanitizeFiniteDouble(Double(rect.origin.x)),
        "y": sanitizeFiniteDouble(Double(rect.origin.y)),
        "width": sanitizeFiniteDouble(Double(rect.size.width)),
        "height": sanitizeFiniteDouble(Double(rect.size.height)),
    ]
}

private func pointClipToWindow(_ rect: CGRect, windowBounds: CGRect) -> CGRect? {
    guard rect.origin.x.isFinite, rect.origin.y.isFinite,
          rect.size.width.isFinite, rect.size.height.isFinite,
          rect.size.width > 0, rect.size.height > 0 else {
        return nil
    }
    let clipped = rect.intersection(windowBounds)
    guard !clipped.isNull, !clipped.isEmpty,
          clipped.size.width >= 4.0, clipped.size.height >= 4.0 else {
        return nil
    }
    return clipped
}

private func pointRectsNearEqual(_ a: CGRect, _ b: CGRect, tolerance: CGFloat) -> Bool {
    abs(a.minX - b.minX) <= tolerance &&
        abs(a.minY - b.minY) <= tolerance &&
        abs(a.maxX - b.maxX) <= tolerance &&
        abs(a.maxY - b.maxY) <= tolerance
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

private func pointAXFastFrame(_ element: AXUIElement) -> CGRect? {
    var rawFrame: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, pointAXFrameAttribute, &rawFrame) == .success,
       let frameRef = rawFrame,
       CFGetTypeID(frameRef) == AXValueGetTypeID() {
        let axVal = unsafeBitCast(frameRef, to: AXValue.self)
        if AXValueGetType(axVal) == .cgRect {
            var rect = CGRect.zero
            if AXValueGetValue(axVal, .cgRect, &rect),
               rect.origin.x.isFinite, rect.origin.y.isFinite,
               rect.size.width.isFinite, rect.size.height.isFinite,
               rect.size.width > 0, rect.size.height > 0 {
                return rect
            }
        }
    }
    return axElementFrame(element)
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

private func pointExtractURLValue(_ value: AnyObject?) -> String {
    guard let value else {
        return ""
    }
    if pointAXErrorValue(value) != nil {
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

private func pointAXURLString(_ element: AXUIElement, _ attr: CFString) -> String {
    var raw: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, attr, &raw) == .success,
          let value = raw else {
        return ""
    }
    return pointExtractURLValue(value)
}

private func pointAXErrorValue(_ obj: AnyObject?) -> AXError? {
    guard let obj, CFGetTypeID(obj) == AXValueGetTypeID() else {
        return nil
    }
    let axVal = unsafeBitCast(obj, to: AXValue.self)
    guard AXValueGetType(axVal) == .axError else {
        return nil
    }
    var errCode: AXError = .failure
    if AXValueGetValue(axVal, .axError, &errCode) {
        return errCode
    }
    return .failure
}

private func pointRoleIsSecure(role: String, subrole: String, isProtected: Bool) -> Bool {
    if isProtected {
        return true
    }
    if pointSecureRoleNames.contains(role) || pointSecureRoleNames.contains(subrole) {
        return true
    }
    return subrole.range(of: "secure", options: .caseInsensitive) != nil ||
        subrole.range(of: "password", options: .caseInsensitive) != nil ||
        role.range(of: "secure", options: .caseInsensitive) != nil ||
        role.range(of: "password", options: .caseInsensitive) != nil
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
    let isSecure = pointRoleIsSecure(role: role, subrole: subrole, isProtected: isProtected)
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

private struct PointBatchedNodeAttrs {
    let role: String
    let subrole: String
    let roleDescription: String
    let title: String
    let description: String
    let identifier: String
    let isSecure: Bool
    let canReadValue: Bool
    let rawFrame: CGRect?
    let children: [AXUIElement]
    let urlString: String
    let docString: String
}

private func pointCopyBatchedNodeAttrs(_ element: AXUIElement, timeout: Float) -> PointBatchedNodeAttrs {
    AXUIElementSetMessagingTimeout(element, timeout)
    var rawValues: CFArray?
    let err = AXUIElementCopyMultipleAttributeValues(
        element,
        pointSnapshotAttrs,
        AXCopyMultipleAttributeOptions(rawValue: 0),
        &rawValues
    )
    if err == .success, let array = rawValues, CFArrayGetCount(array) >= 13 {
        func itemAt(_ idx: Int) -> AnyObject? {
            guard let ptr = CFArrayGetValueAtIndex(array, idx) else {
                return nil
            }
            return Unmanaged<AnyObject>.fromOpaque(ptr).takeUnretainedValue()
        }
        func stringAt(_ idx: Int) -> String {
            guard let obj = itemAt(idx), pointAXErrorValue(obj) == nil else {
                return ""
            }
            return (obj as? String) ?? ""
        }

        let roleObj = itemAt(0)
        let role = (pointAXErrorValue(roleObj) == nil) ? ((roleObj as? String) ?? "") : ""
        let roleReadable = !role.isEmpty

        let subroleObj = itemAt(1)
        let subroleErr = pointAXErrorValue(subroleObj)
        let subrole = (subroleErr == nil) ? ((subroleObj as? String) ?? "") : ""
        let subroleOk = (subroleErr == nil && subroleObj is String) ||
            subroleErr == .attributeUnsupported ||
            subroleErr == .noValue

        let roleDescription = stringAt(2)
        let title = stringAt(3)
        let desc = stringAt(4)
        let identifier = stringAt(5)

        var isProtected = false
        if let protObj = itemAt(6), pointAXErrorValue(protObj) == nil {
            if let flag = protObj as? Bool, flag {
                isProtected = true
            } else if let num = protObj as? NSNumber, num.boolValue {
                isProtected = true
            }
        }

        var rawFrame: CGRect?
        if let frameObj = itemAt(7),
           pointAXErrorValue(frameObj) == nil,
           CFGetTypeID(frameObj) == AXValueGetTypeID() {
            let axVal = unsafeBitCast(frameObj, to: AXValue.self)
            if AXValueGetType(axVal) == .cgRect {
                var rect = CGRect.zero
                if AXValueGetValue(axVal, .cgRect, &rect),
                   rect.origin.x.isFinite, rect.origin.y.isFinite,
                   rect.size.width.isFinite, rect.size.height.isFinite,
                   rect.size.width > 0, rect.size.height > 0 {
                    rawFrame = rect
                }
            }
        }
        if rawFrame == nil,
           let posObj = itemAt(8), let sizeObj = itemAt(9),
           pointAXErrorValue(posObj) == nil, pointAXErrorValue(sizeObj) == nil,
           CFGetTypeID(posObj) == AXValueGetTypeID(), CFGetTypeID(sizeObj) == AXValueGetTypeID() {
            let posVal = unsafeBitCast(posObj, to: AXValue.self)
            let sizeVal = unsafeBitCast(sizeObj, to: AXValue.self)
            var pt = CGPoint.zero
            var sz = CGSize.zero
            if AXValueGetValue(posVal, .cgPoint, &pt),
               AXValueGetValue(sizeVal, .cgSize, &sz),
               pt.x.isFinite, pt.y.isFinite,
               sz.width.isFinite, sz.height.isFinite,
               sz.width > 0, sz.height > 0 {
                rawFrame = CGRect(origin: pt, size: sz)
            }
        }

        var children: [AXUIElement] = []
        if let kidsObj = itemAt(10), pointAXErrorValue(kidsObj) == nil,
           let kids = kidsObj as? [AXUIElement] {
            children = kids
        }
        let urlString = pointExtractURLValue(itemAt(11))
        let docString = pointExtractURLValue(itemAt(12))

        let isSecure = pointRoleIsSecure(role: role, subrole: subrole, isProtected: isProtected)
        let canReadValue = !isSecure && roleReadable && subroleOk
        return PointBatchedNodeAttrs(
            role: role,
            subrole: subrole,
            roleDescription: roleDescription,
            title: title,
            description: desc,
            identifier: identifier,
            isSecure: isSecure,
            canReadValue: canReadValue,
            rawFrame: rawFrame,
            children: children,
            urlString: urlString,
            docString: docString
        )
    }

    // Fallback for apps that do not support AXUIElementCopyMultipleAttributeValues.
    let sec = pointInspectElementSecurity(element, timeout: timeout)
    let roleDescription = axStringAttr(element, kAXRoleDescriptionAttribute as CFString)
    let title = axStringAttr(element, kAXTitleAttribute as CFString)
    let desc = axStringAttr(element, kAXDescriptionAttribute as CFString)
    let identifier = axStringAttr(element, kAXIdentifierAttribute as CFString)
    let rawFrame = pointAXFastFrame(element)
    var children: [AXUIElement] = []
    var rawKids: CFTypeRef?
    if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &rawKids) == .success,
       let kids = rawKids as? [AXUIElement] {
        children = kids
    }
    let urlString = sec.role == "AXWebArea" ? pointAXURLString(element, kAXURLAttribute as CFString) : ""
    let docString = sec.role == "AXWindow" ? pointAXURLString(element, kAXDocumentAttribute as CFString) : ""
    return PointBatchedNodeAttrs(
        role: sec.role,
        subrole: sec.subrole,
        roleDescription: roleDescription,
        title: title,
        description: desc,
        identifier: identifier,
        isSecure: sec.isSecure,
        canReadValue: sec.canReadValue,
        rawFrame: rawFrame,
        children: children,
        urlString: urlString,
        docString: docString
    )
}

private func findPointTargetWindow(
    x: Double,
    y: Double,
    excludePIDs: Set<Int>,
    state: PointQueryState? = nil
) -> PointWindowHit? {
    guard x.isFinite, y.isFinite else {
        return nil
    }
    let selfPID = Int(ProcessInfo.processInfo.processIdentifier)
    let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    let pt = CGPoint(x: x, y: y)
    var cachedDisplayArea: Double?
    let nowMs = pointMonotonicMs()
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
        if layer != 0 && layer != 3 && layer != 8 {
            continue
        }
        let boundsDict = w[kCGWindowBounds as String] as? [String: Any]
        let wx = sanitizeFiniteDouble((boundsDict?["X"] as? NSNumber)?.doubleValue ?? 0.0)
        let wy = sanitizeFiniteDouble((boundsDict?["Y"] as? NSNumber)?.doubleValue ?? 0.0)
        let ww = sanitizeFiniteDouble((boundsDict?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
        let wh = sanitizeFiniteDouble((boundsDict?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
        if ww < 8.0 || wh < 8.0 {
            continue
        }
        let rect = CGRect(x: wx, y: wy, width: ww, height: wh)
        if !rect.contains(pt) {
            continue
        }
        let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let lowerOwner = ownerName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if pointExcludedWindowOwners.contains(lowerOwner) {
            continue
        }
        if layer == 3 || layer == 8 {
            let displayArea = cachedDisplayArea ?? {
                let area = pointDisplayArea(containing: pt)
                cachedDisplayArea = area
                return area
            }()
            if Double(ww * wh) >= 0.9 * displayArea {
                continue
            }
        }
        let meta: PointAppMeta
        if let state {
            meta = state.appMeta(forPID: ownerPID, fallbackOwnerName: ownerName)
        } else {
            let running = NSRunningApplication(processIdentifier: pid_t(ownerPID))
            let bundleID = running?.bundleIdentifier ?? ""
            let localizedName = running?.localizedName?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            meta = PointAppMeta(
                appName: localizedName.isEmpty ? ownerName : localizedName,
                bundleID: bundleID,
                appPath: running?.bundleURL?.path ?? ""
            )
        }
        let lowerBundle = meta.bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if pointIsExcludedBundleID(lowerBundle) {
            continue
        }
        let windowID = (w[kCGWindowNumber as String] as? NSNumber)?.int64Value ?? 0
        let windowTitle = (w[kCGWindowName as String] as? String) ?? ""
        return PointWindowHit(
            pid: ownerPID,
            windowID: windowID,
            appName: meta.appName,
            bundleID: meta.bundleID,
            appPath: meta.appPath,
            windowTitle: windowTitle,
            bounds: rect,
            snapshotTimestampMs: nowMs
        )
    }
    return nil
}

private enum PointWindowValidation {
    case valid(liveBounds: CGRect, drifted: Bool)
    case changed
}

private func pointRevalidateWindowHit(_ hit: PointWindowHit) -> PointWindowValidation {
    guard hit.windowID > 0, hit.windowID <= Int64(UInt32.max) else {
        return .valid(liveBounds: hit.bounds, drifted: false)
    }
    let list = CGWindowListCopyWindowInfo([.optionIncludingWindow], CGWindowID(hit.windowID)) as? [[String: Any]] ?? []
    guard let w = list.first else {
        return .changed
    }
    guard let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue,
          ownerPID == hit.pid else {
        return .changed
    }
    guard (w[kCGWindowIsOnscreen as String] as? Bool) == true else {
        return .changed
    }
    let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
    guard alpha > 0.01 else {
        return .changed
    }
    let boundsDict = w[kCGWindowBounds as String] as? [String: Any]
    let wx = sanitizeFiniteDouble((boundsDict?["X"] as? NSNumber)?.doubleValue ?? 0.0)
    let wy = sanitizeFiniteDouble((boundsDict?["Y"] as? NSNumber)?.doubleValue ?? 0.0)
    let ww = sanitizeFiniteDouble((boundsDict?["Width"] as? NSNumber)?.doubleValue ?? 0.0)
    let wh = sanitizeFiniteDouble((boundsDict?["Height"] as? NSNumber)?.doubleValue ?? 0.0)
    guard ww >= 8.0, wh >= 8.0 else {
        return .changed
    }
    let liveBounds = CGRect(x: wx, y: wy, width: ww, height: wh)
    let drifted = !pointRectsNearEqual(liveBounds, hit.bounds, tolerance: pointWindowGeomTolerance)
    return .valid(liveBounds: liveBounds, drifted: drifted)
}

private func pointBindAXWindow(
    appEl: AXUIElement,
    windowHit: PointWindowHit,
    remainingTimeout: () -> Float?
) -> (axWindow: AXUIElement?, matchQuality: String) {
    guard let t = remainingTimeout() else {
        return (nil, "window_fallback")
    }
    AXUIElementSetMessagingTimeout(appEl, t)
    var candidateWindows: [AXUIElement] = []
    var rawWindows: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXWindowsAttribute as CFString, &rawWindows) == .success,
       let axWindows = rawWindows as? [AXUIElement] {
        candidateWindows = axWindows
    }
    if candidateWindows.isEmpty {
        for attr in [kAXFocusedWindowAttribute as CFString, kAXMainWindowAttribute as CFString] {
            var rawWin: CFTypeRef?
            if AXUIElementCopyAttributeValue(appEl, attr, &rawWin) == .success,
               let winRef = rawWin,
               CFGetTypeID(winRef) == AXUIElementGetTypeID() {
                let winEl = unsafeBitCast(winRef, to: AXUIElement.self)
                if !candidateWindows.contains(where: { CFEqual($0, winEl) }) {
                    candidateWindows.append(winEl)
                }
            }
        }
    }
    guard !candidateWindows.isEmpty else {
        return (nil, "window_fallback")
    }

    // Pass 1: exact _AXUIElementGetWindow ID match.
    if windowHit.windowID > 0 && windowHit.windowID <= Int64(UInt32.max) {
        let wantWID = CGWindowID(windowHit.windowID)
        for axWin in candidateWindows {
            guard let winT = remainingTimeout() else {
                break
            }
            AXUIElementSetMessagingTimeout(axWin, winT)
            var wid: CGWindowID = 0
            if lingerCGQueryAXGetWindow(axWin, &wid) == .success, wid == wantWID {
                return (axWin, "exact")
            }
        }
    }

    // Pass 2: unique 4-component geometry match within 3pt (never title matching).
    var geomMatches: [AXUIElement] = []
    for axWin in candidateWindows {
        guard let winT = remainingTimeout() else {
            break
        }
        AXUIElementSetMessagingTimeout(axWin, winT)
        if let frame = pointAXFastFrame(axWin),
           pointRectsNearEqual(frame, windowHit.bounds, tolerance: pointWindowGeomTolerance) {
            geomMatches.append(axWin)
        }
    }
    if geomMatches.count == 1 {
        return (geomMatches[0], "geometry")
    }
    if geomMatches.count > 1 {
        return (nil, "ambiguous")
    }
    return (nil, "window_fallback")
}

private func pointBuildWindowSnapshot(
    windowHit: PointWindowHit,
    isElectron: Bool,
    budgetNs: UInt64 = pointSnapshotBudgetNs
) -> PointWindowSnapshot {
    let nowMs = pointMonotonicMs()
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ budgetNs
    func remainingTimeout(cap: Float = 0.15) -> Float? {
        let now = DispatchTime.now().uptimeNanoseconds
        if now >= deadlineNs {
            return nil
        }
        let rem = Float(Double(deadlineNs - now) / 1_000_000_000.0)
        return rem > 0.002 ? min(cap, rem) : nil
    }

    let appEl = AXUIElementCreateApplication(pid_t(windowHit.pid))
    let bound = pointBindAXWindow(appEl: appEl, windowHit: windowHit, remainingTimeout: { remainingTimeout(cap: 0.15) })
    guard let rootWin = bound.axWindow else {
        return PointWindowSnapshot(
            windowID: windowHit.windowID,
            pid: windowHit.pid,
            windowBounds: windowHit.bounds,
            matchQuality: bound.matchQuality,
            capturedAtMs: nowMs,
            nodes: [],
            hittableIndices: [],
            browserURL: "",
            resolvedWindowTitle: windowHit.windowTitle,
            truncated: false,
            needsBoostRetry: isElectron
        )
    }

    var nodes: [PointSnapshotNode] = []
    var hittableIndices: [Int] = []
    var browserURL = ""
    var resolvedWindowTitle = windowHit.windowTitle
    var truncated = false

    var queue: [(element: AXUIElement, parentIndex: Int?, depth: Int)] = [(rootWin, nil, 0)]
    var head = 0
    var visited = 0

    while head < queue.count && visited < pointSnapshotMaxVisited {
        guard let timeout = remainingTimeout(cap: 0.15) else {
            truncated = true
            break
        }
        let item = queue[head]
        head += 1
        visited += 1

        let attrs = pointCopyBatchedNodeAttrs(item.element, timeout: timeout)
        if item.depth > 0 && attrs.role == "AXApplication" {
            continue
        }
        if item.depth > 0, let rawFrame = attrs.rawFrame {
            // Prune entire off-screen subtrees scrolled completely outside the window.
            if rawFrame.intersection(windowHit.bounds).isNull {
                continue
            }
        }
        let clippedBounds: CGRect?
        if item.depth == 0 {
            clippedBounds = attrs.rawFrame.flatMap { pointClipToWindow($0, windowBounds: windowHit.bounds) } ?? windowHit.bounds
        } else {
            clippedBounds = attrs.rawFrame.flatMap { pointClipToWindow($0, windowBounds: windowHit.bounds) }
        }

        let nodeIndex = nodes.count
        let role = attrs.role.isEmpty && item.depth == 0 ? "AXWindow" : attrs.role
        if browserURL.isEmpty {
            if role == "AXWebArea" && !attrs.urlString.isEmpty {
                browserURL = attrs.urlString
            } else if role == "AXWindow" && !attrs.docString.isEmpty {
                browserURL = attrs.docString
            }
        }
        if resolvedWindowTitle.isEmpty && role == "AXWindow" {
            resolvedWindowTitle = attrs.title.trimmingCharacters(in: .whitespacesAndNewlines)
        }

        nodes.append(
            PointSnapshotNode(
                index: nodeIndex,
                parentIndex: item.parentIndex,
                depth: item.depth,
                element: item.element,
                role: role,
                subrole: attrs.subrole,
                roleDescription: attrs.roleDescription,
                title: attrs.title,
                description: attrs.description,
                identifier: attrs.identifier,
                isSelfSecure: attrs.isSecure,
                canReadSelfValue: attrs.canReadValue,
                clippedBounds: clippedBounds
            )
        )
        if clippedBounds != nil {
            hittableIndices.append(nodeIndex)
            if hittableIndices.count >= pointSnapshotMaxElements {
                truncated = true
                break
            }
        }
        if item.depth < pointMaxTreeDepth {
            for child in attrs.children {
                if queue.count < pointSnapshotMaxVisited {
                    queue.append((child, nodeIndex, item.depth + 1))
                } else {
                    truncated = true
                    break
                }
            }
        } else if !attrs.children.isEmpty {
            truncated = true
        }
    }
    if head < queue.count {
        truncated = true
    }

    let needsBoostRetry = isElectron && hittableIndices.count <= 2
    return PointWindowSnapshot(
        windowID: windowHit.windowID,
        pid: windowHit.pid,
        windowBounds: windowHit.bounds,
        matchQuality: bound.matchQuality,
        capturedAtMs: nowMs,
        nodes: nodes,
        hittableIndices: hittableIndices,
        browserURL: browserURL,
        resolvedWindowTitle: resolvedWindowTitle,
        truncated: truncated,
        needsBoostRetry: needsBoostRetry
    )
}

private func pointIsUnlabeledAnonymousWrapper(_ node: PointChainNode) -> Bool {
    pointAnonymousContainerRoles.contains(node.role) &&
        node.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
        node.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
}

private func pointBuildScopeLadder(
    rawChain: [PointChainNode],
    windowBounds: CGRect
) -> (ladder: [PointChainNode], initialDepthIndex: Int) {
    guard !rawChain.isEmpty else {
        return ([], 0)
    }

    // Pinpoint decorative -> actionable promotion: inspect up to 3 ancestors for
    // the first actionable control within 4x clipped area of the leaf.
    var promotedRawIndex = 0
    let leaf = rawChain[0]
    if pointDecorativeRoles.contains(leaf.role) {
        let leafBounds = leaf.clippedBounds ?? windowBounds
        let leafArea = max(1.0, Double(leafBounds.width * leafBounds.height))
        let maxCheck = min(4, rawChain.count)
        if maxCheck > 1 {
            for i in 1..<maxCheck {
                let anc = rawChain[i]
                guard pointActionableRoles.contains(anc.role),
                      let ab = anc.clippedBounds else {
                    continue
                }
                let ancArea = Double(ab.width * ab.height)
                if ancArea <= leafArea * 4.0 {
                    promotedRawIndex = i
                    break
                }
            }
        }
    }

    // Collapse consecutive wrapper nodes with near-identical clipped bounds (<= 2pt)
    // while keeping leaf (0) and promoted actionable ancestor reachable via delta -1/+1.
    var ladder: [PointChainNode] = []
    for i in 0..<rawChain.count {
        let node = rawChain[i]
        let isLeaf = (i == 0)
        let isPromoted = (i == promotedRawIndex && promotedRawIndex > 0)
        let isWindow = (i == rawChain.count - 1 && node.role == "AXWindow")
        guard let nodeBounds = node.clippedBounds ?? (isLeaf || isWindow ? windowBounds : nil) else {
            continue
        }
        guard let prev = ladder.last else {
            ladder.append(node)
            continue
        }
        let prevBounds = prev.clippedBounds ?? windowBounds
        let nearSame = pointRectsNearEqual(nodeBounds, prevBounds, tolerance: pointWrapperCollapseTolerance)
        if !nearSame {
            ladder.append(node)
            continue
        }
        if isPromoted {
            // Keep both leaf and promoted actionable ancestor so delta -1 steps down to leaf.
            ladder.append(node)
            continue
        }
        if isWindow {
            let prevIsProtectedSlot = (prev.rawIndex == 0 || prev.rawIndex == promotedRawIndex)
            if !prevIsProtectedSlot && pointIsUnlabeledAnonymousWrapper(prev) {
                ladder[ladder.count - 1] = node
            } else if prev.role != "AXWindow" && ladder.count == 1 && pointIsUnlabeledAnonymousWrapper(prev) {
                ladder[0] = node
            }
            continue
        }
        // Both nodes share near-identical bounds; prefer labeled/actionable over anonymous wrapper.
        let prevIsProtectedSlot = (prev.rawIndex == 0 || prev.rawIndex == promotedRawIndex)
        if !prevIsProtectedSlot && pointIsUnlabeledAnonymousWrapper(prev) && !pointIsUnlabeledAnonymousWrapper(node) {
            ladder[ladder.count - 1] = node
        }
    }

    if ladder.isEmpty {
        ladder = [rawChain[0]]
    }
    let initialDepthIndex = ladder.firstIndex(where: { $0.rawIndex == promotedRawIndex }) ?? 0
    return (ladder: ladder, initialDepthIndex: initialDepthIndex)
}

private struct PointResolvedHit {
    let ladder: [PointChainNode]
    let rawChain: [PointChainNode]
    let initialDepthIndex: Int
    let hitWasSecure: Bool
    let matchQuality: String
    let browserURL: String
    let resolvedWindowTitle: String
}

private func pointHitTestSnapshot(
    snapshot: PointWindowSnapshot,
    x: Double,
    y: Double
) -> PointResolvedHit? {
    guard !snapshot.hittableIndices.isEmpty else {
        return nil
    }
    let pt = CGPoint(x: x, y: y)
    let windowArea = max(1.0, Double(snapshot.windowBounds.width * snapshot.windowBounds.height))

    var matching: [PointSnapshotNode] = []
    for idx in snapshot.hittableIndices {
        let node = snapshot.nodes[idx]
        guard let rect = node.clippedBounds, rect.contains(pt) else {
            continue
        }
        matching.append(node)
    }
    guard !matching.isEmpty else {
        return nil
    }

    func isFullWindowAnonymous(_ node: PointSnapshotNode) -> Bool {
        guard let rect = node.clippedBounds else { return false }
        let area = Double(rect.width * rect.height)
        return pointAnonymousContainerRoles.contains(node.role) &&
            node.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            node.description.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            (area / windowArea) >= 0.85
    }

    let focused = matching.filter { !isFullWindowAnonymous($0) }
    let candidates = focused.isEmpty ? matching : focused

    // If snapshot only hit a window-sized wrapper and the tree was truncated or tiny,
    // allow hybrid fallback to try AXUIElementCopyElementAtPosition for deeper nodes.
    if focused.isEmpty && (snapshot.truncated || snapshot.hittableIndices.count <= 2) {
        return nil
    }

    let sorted = candidates.sorted { a, b in
        let rectA = a.clippedBounds ?? snapshot.windowBounds
        let rectB = b.clippedBounds ?? snapshot.windowBounds
        let areaA = Double(rectA.width * rectA.height)
        let areaB = Double(rectB.width * rectB.height)
        let maxArea = max(areaA, areaB)
        let withinBand = maxArea > 0 && abs(areaA - areaB) / maxArea <= 0.04
        if !withinBand {
            return areaA < areaB
        }
        if a.depth != b.depth {
            return a.depth > b.depth
        }
        let aContainer = pointContainerRoles.contains(a.role)
        let bContainer = pointContainerRoles.contains(b.role)
        if aContainer != bContainer {
            return !aContainer
        }
        return areaA < areaB
    }

    guard let winner = sorted.first else {
        return nil
    }

    var rawChain: [PointChainNode] = []
    var hitWasSecure = false
    var cursorIdx: Int? = winner.index
    while let idx = cursorIdx, rawChain.count < pointMaxTreeDepth {
        let sn = snapshot.nodes[idx]
        if sn.isSelfSecure {
            hitWasSecure = true
        }
        rawChain.append(
            PointChainNode(
                element: sn.element,
                role: sn.role,
                subrole: sn.subrole,
                roleDescription: sn.roleDescription,
                title: sn.title,
                description: sn.description,
                isSelfSecure: sn.isSelfSecure,
                canReadSelfValue: sn.canReadSelfValue,
                clippedBounds: sn.clippedBounds,
                rawIndex: rawChain.count
            )
        )
        if sn.role == "AXWindow" {
            break
        }
        cursorIdx = sn.parentIndex
    }
    guard !rawChain.isEmpty else {
        return nil
    }
    let built = pointBuildScopeLadder(rawChain: rawChain, windowBounds: snapshot.windowBounds)
    return PointResolvedHit(
        ladder: built.ladder,
        rawChain: rawChain,
        initialDepthIndex: built.initialDepthIndex,
        hitWasSecure: hitWasSecure,
        matchQuality: snapshot.matchQuality,
        browserURL: snapshot.browserURL,
        resolvedWindowTitle: snapshot.resolvedWindowTitle
    )
}

private func pointCollectChainFallback(
    hitElement: AXUIElement,
    windowHit: PointWindowHit,
    timeout: Float
) -> PointResolvedHit? {
    var current = hitElement
    AXUIElementSetMessagingTimeout(current, timeout)

    // Verify _AXUIElementGetWindow directly if available so cross-window hits are rejected.
    var directWindowMatch = false
    if windowHit.windowID > 0 && windowHit.windowID <= Int64(UInt32.max) {
        var hitWID: CGWindowID = 0
        if lingerCGQueryAXGetWindow(current, &hitWID) == .success {
            if hitWID != CGWindowID(windowHit.windowID) {
                return nil
            }
            directWindowMatch = true
        }
    }

    var hitWasSecure = false
    var liftSteps = 0
    while liftSteps < pointMaxTreeDepth {
        if pointInspectElementSecurity(current, timeout: timeout).isSecure {
            hitWasSecure = true
        }
        if let frame = pointAXFastFrame(current),
           pointClipToWindow(frame, windowBounds: windowHit.bounds) != nil {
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

    var rawChain: [PointChainNode] = []
    var browserURL = ""
    var resolvedWindowTitle = windowHit.windowTitle
    var windowMatchQuality = directWindowMatch ? "exact" : ""
    var cursor: AXUIElement? = current
    while let el = cursor, rawChain.count < pointMaxTreeDepth {
        let info = pointInspectElementSecurity(el, timeout: timeout)
        if info.isSecure {
            hitWasSecure = true
        }
        if info.role == "AXApplication" {
            break
        }
        let roleDescription = axStringAttr(el, kAXRoleDescriptionAttribute as CFString)
        let title = axStringAttr(el, kAXTitleAttribute as CFString)
        let desc = axStringAttr(el, kAXDescriptionAttribute as CFString)
        let rawFrame = pointAXFastFrame(el)
        let clipped = rawFrame.flatMap { pointClipToWindow($0, windowBounds: windowHit.bounds) }

        if browserURL.isEmpty {
            if info.role == "AXWebArea" {
                browserURL = pointAXURLString(el, kAXURLAttribute as CFString)
            } else if info.role == "AXWindow" {
                browserURL = pointAXURLString(el, kAXDocumentAttribute as CFString)
            }
        }
        if info.role == "AXWindow" {
            if windowHit.windowID > 0 && windowHit.windowID <= Int64(UInt32.max) {
                var winWID: CGWindowID = 0
                if lingerCGQueryAXGetWindow(el, &winWID) == .success {
                    if winWID != CGWindowID(windowHit.windowID) {
                        return nil
                    }
                    windowMatchQuality = "exact"
                } else if let rf = rawFrame,
                          pointRectsNearEqual(rf, windowHit.bounds, tolerance: pointWindowGeomTolerance) {
                    if windowMatchQuality.isEmpty {
                        windowMatchQuality = "geometry"
                    }
                } else if !directWindowMatch {
                    return nil
                }
            }
            if resolvedWindowTitle.isEmpty {
                resolvedWindowTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
            }
        }
        rawChain.append(
            PointChainNode(
                element: el,
                role: info.role,
                subrole: info.subrole,
                roleDescription: roleDescription,
                title: title,
                description: desc,
                isSelfSecure: info.isSecure,
                canReadSelfValue: info.canReadValue,
                clippedBounds: clipped ?? (info.role == "AXWindow" ? windowHit.bounds : nil),
                rawIndex: rawChain.count
            )
        )
        if info.role == "AXWindow" {
            break
        }
        cursor = pointAXCopyParent(el, timeout: timeout)
    }

    guard !rawChain.isEmpty else {
        return nil
    }
    // Reject hits whose window identity could not be verified and whose frame lies outside the window.
    if windowMatchQuality.isEmpty {
        guard rawChain[0].clippedBounds != nil else {
            return nil
        }
        windowMatchQuality = "geometry"
    }
    let built = pointBuildScopeLadder(rawChain: rawChain, windowBounds: windowHit.bounds)
    return PointResolvedHit(
        ladder: built.ladder,
        rawChain: rawChain,
        initialDepthIndex: built.initialDepthIndex,
        hitWasSecure: hitWasSecure,
        matchQuality: windowMatchQuality,
        browserURL: browserURL,
        resolvedWindowTitle: resolvedWindowTitle
    )
}

private func pointResolveElementAt(
    windowHit: inout PointWindowHit,
    x: Double,
    y: Double,
    state: PointQueryState
) -> (entry: PointCachedEntry?, matchQuality: String, isSecure: Bool) {
    let isElectron = state.maybeBoostElectronAX(
        pid: windowHit.pid,
        bundleID: windowHit.bundleID,
        appPath: windowHit.appPath
    )
    guard AXIsProcessTrusted(), windowHit.pid > 0, windowHit.pid <= Int(Int32.max) else {
        return (nil, "window_fallback", false)
    }

    let nowMs = pointMonotonicMs()
    let snapshot: PointWindowSnapshot
    if let cached = state.lookupSnapshot(windowHit: windowHit, nowMs: nowMs) {
        snapshot = cached
    } else {
        let built = pointBuildWindowSnapshot(windowHit: windowHit, isElectron: isElectron)
        state.storeSnapshot(built)
        snapshot = built
    }

    if let snapHit = pointHitTestSnapshot(snapshot: snapshot, x: x, y: y) {
        windowHit.windowTitle = snapHit.resolvedWindowTitle
        let entry = state.store(
            windowHit: windowHit,
            nodes: snapHit.ladder,
            rawNodes: snapHit.rawChain,
            hitWasSecure: snapHit.hitWasSecure,
            matchQuality: snapHit.matchQuality,
            initialDepthIndex: snapHit.initialDepthIndex,
            browserURL: snapHit.browserURL
        )
        return (entry, snapHit.matchQuality, snapHit.hitWasSecure)
    }

    // Hybrid fallback: AXUIElementCopyElementAtPosition (80ms timeout) + _AXUIElementGetWindow verification.
    let appEl = AXUIElementCreateApplication(pid_t(windowHit.pid))
    AXUIElementSetMessagingTimeout(appEl, 0.080)
    var hitEl: AXUIElement?
    if AXUIElementCopyElementAtPosition(appEl, Float(x), Float(y), &hitEl) == .success,
       let resolvedHit = hitEl,
       let fallbackHit = pointCollectChainFallback(hitElement: resolvedHit, windowHit: windowHit, timeout: 0.050) {
        windowHit.windowTitle = fallbackHit.resolvedWindowTitle
        let entry = state.store(
            windowHit: windowHit,
            nodes: fallbackHit.ladder,
            rawNodes: fallbackHit.rawChain,
            hitWasSecure: fallbackHit.hitWasSecure,
            matchQuality: fallbackHit.matchQuality,
            initialDepthIndex: fallbackHit.initialDepthIndex,
            browserURL: fallbackHit.browserURL
        )
        return (entry, fallbackHit.matchQuality, fallbackHit.hitWasSecure)
    }

    let fallbackQuality = snapshot.matchQuality == "ambiguous" ? "ambiguous" : "window_fallback"
    return (nil, fallbackQuality, false)
}

private func pointBuildHoverPayload(reqID: Any, entry: PointCachedEntry) -> [String: Any] {
    let idx = max(0, min(entry.nodes.count - 1, entry.depthIndex))
    let node = entry.nodes[idx]
    let isSecure = pointChainIsSecure(entry.rawNodes, hitWasSecure: entry.hitWasSecure)
    let canReadValue = pointChainCanReadValue(
        entry.rawNodes,
        fromIndex: node.rawIndex,
        hitWasSecure: entry.hitWasSecure
    )

    var roleDescription = node.roleDescription
    var title = node.title
    var desc = node.description
    if roleDescription.isEmpty && title.isEmpty && desc.isEmpty {
        AXUIElementSetMessagingTimeout(node.element, 0.025)
        roleDescription = axStringAttr(node.element, kAXRoleDescriptionAttribute as CFString)
        title = axStringAttr(node.element, kAXTitleAttribute as CFString)
        desc = axStringAttr(node.element, kAXDescriptionAttribute as CFString)
    }

    let valuePreview: String
    if canReadValue {
        AXUIElementSetMessagingTimeout(node.element, 0.025)
        valuePreview = pointTruncateText(
            pointAXDisplayValue(node.element, kAXValueAttribute as CFString),
            maxChars: 240
        ).text
    } else {
        valuePreview = ""
    }

    let resolvedBounds: CGRect
    if let cachedClipped = node.clippedBounds {
        resolvedBounds = cachedClipped
    } else if let frame = pointAXFastFrame(node.element),
              let clipped = pointClipToWindow(frame, windowBounds: entry.windowHit.bounds) {
        resolvedBounds = clipped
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
        "window_bounds": pointRectDict(entry.windowHit.bounds),
        "match_quality": entry.matchQuality,
        "depth_index": idx,
        "max_depth_index": max(0, entry.nodes.count - 1),
        "browser_url": entry.browserURL,
    ]
}

private func pointWindowFallbackHoverPayload(
    reqID: Any,
    windowHit: PointWindowHit,
    isSecure: Bool = false,
    matchQuality: String = "window_fallback"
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
        "window_bounds": pointRectDict(windowHit.bounds),
        "match_quality": matchQuality,
        "depth_index": 0,
        "max_depth_index": 0,
    ]
}

private func pointListVisibleWindows(
    reqID: Any,
    bounds: CGRect?,
    excludePIDs: [Int],
    state: PointQueryState
) -> [String: Any] {
    let selfPID = Int(ProcessInfo.processInfo.processIdentifier)
    let excludeSet = Set(excludePIDs)
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else {
        return ["id": reqID, "ok": true, "complete": false, "windows": []]
    }
    var complete = true
    var out: [[String: Any]] = []
    for w in list {
        if (w[kCGWindowIsOnscreen as String] as? Bool) == false {
            continue
        }
        let alpha = sanitizeFiniteDouble((w[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0, fallback: 1.0)
        if alpha <= 0.01 {
            continue
        }
        let layer = (w[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer < 0 {
            continue
        }
        guard let boundsDict = w[kCGWindowBounds as String] as? [String: Any],
              let wx = (boundsDict["X"] as? NSNumber)?.doubleValue,
              let wy = (boundsDict["Y"] as? NSNumber)?.doubleValue,
              let ww = (boundsDict["Width"] as? NSNumber)?.doubleValue,
              let wh = (boundsDict["Height"] as? NSNumber)?.doubleValue,
              wx.isFinite, wy.isFinite, ww.isFinite, wh.isFinite else {
            complete = false
            continue
        }
        if ww <= 0.0 || wh <= 0.0 {
            continue
        }
        let rect = CGRect(x: wx, y: wy, width: ww, height: wh)
        if let filterRect = bounds, !rect.intersects(filterRect) {
            continue
        }
        let ownerPID = (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue ?? 0
        if ownerPID == selfPID || excludeSet.contains(ownerPID) {
            continue
        }
        if ownerPID <= 0 {
            complete = false
            continue
        }
        let ownerName = (w[kCGWindowOwnerName as String] as? String) ?? ""
        let meta = state.appMeta(forPID: ownerPID, fallbackOwnerName: ownerName)
        if meta.appName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            meta.bundleID.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            meta.appPath.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            complete = false
        }
        let windowID = (w[kCGWindowNumber as String] as? NSNumber)?.int64Value ?? 0
        let windowTitle = (w[kCGWindowName as String] as? String) ?? ""
        out.append([
            "window_id": windowID,
            "pid": ownerPID,
            "app_name": meta.appName,
            "bundle_id": meta.bundleID,
            "app_path": meta.appPath,
            "window_title": windowTitle,
            "bounds": pointRectDict(rect),
        ])
    }
    return ["id": reqID, "ok": true, "complete": complete, "windows": out]
}

private func pointWindowAt(
    reqID: Any,
    x: Double,
    y: Double,
    excludePIDs: [Int],
    state: PointQueryState
) -> [String: Any] {
    guard let windowHit = findPointTargetWindow(x: x, y: y, excludePIDs: Set(excludePIDs), state: state) else {
        return ["id": reqID, "ok": true, "found": false]
    }
    return pointWindowFallbackHoverPayload(
        reqID: reqID,
        windowHit: windowHit,
        isSecure: false,
        matchQuality: "exact"
    )
}

private func pointElementAt(
    reqID: Any,
    x: Double,
    y: Double,
    excludePIDs: [Int],
    state: PointQueryState
) -> [String: Any] {
    guard var windowHit = findPointTargetWindow(x: x, y: y, excludePIDs: Set(excludePIDs), state: state) else {
        return ["id": reqID, "ok": true, "found": false]
    }
    let resolved = pointResolveElementAt(windowHit: &windowHit, x: x, y: y, state: state)
    guard let entry = resolved.entry else {
        return pointWindowFallbackHoverPayload(
            reqID: reqID,
            windowHit: windowHit,
            isSecure: resolved.isSecure,
            matchQuality: resolved.matchQuality
        )
    }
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
    for node in entry.rawNodes {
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
    if windowEl == nil, var cursor = entry.rawNodes.last?.element {
        for _ in 0..<pointMaxTreeDepth {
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
    let deadlineNs = DispatchTime.now().uptimeNanoseconds &+ 240_000_000
    func remainingTimeout(cap: Float = 0.040) -> Float? {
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
    var effectiveWindowBounds: CGRect?
    var windowDrifted = false

    if let tok = token, !tok.isEmpty, let cached = state.lookup(tok), !cached.nodes.isEmpty {
        switch pointRevalidateWindowHit(cached.windowHit) {
        case .changed:
            state.invalidateSnapshot(windowID: cached.windowHit.windowID)
            return ["id": reqID, "ok": true, "found": false, "reason": "window_changed"]
        case let .valid(liveBounds, drifted):
            effectiveWindowBounds = liveBounds
            windowDrifted = drifted
            resolvedEntry = cached
        }
    } else {
        guard var windowHit = findPointTargetWindow(x: x, y: y, excludePIDs: Set(excludePIDs), state: state) else {
            return ["id": reqID, "ok": true, "found": false]
        }
        let resolved = pointResolveElementAt(windowHit: &windowHit, x: x, y: y, state: state)
        resolvedEntry = resolved.entry
        effectiveWindowBounds = windowHit.bounds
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
                "is_secure": resolved.isSecure,
                "bounds": pointRectDict(windowHit.bounds),
                "window_bounds": pointRectDict(windowHit.bounds),
                "match_quality": resolved.matchQuality,
                "surrounding": [],
                "truncated": false,
            ]
        }
    }

    guard let entry = resolvedEntry else {
        return ["id": reqID, "ok": true, "found": false]
    }
    let windowBounds = effectiveWindowBounds ?? entry.windowHit.bounds
    let idx = max(0, min(entry.nodes.count - 1, entry.depthIndex))
    let targetNode = entry.nodes[idx]
    let isSecure = pointChainIsSecure(entry.rawNodes, hitWasSecure: entry.hitWasSecure)
    let canReadValue = pointChainCanReadValue(
        entry.rawNodes,
        fromIndex: targetNode.rawIndex,
        hitWasSecure: entry.hitWasSecure
    )

    var truncated = false
    var roleDescription = targetNode.roleDescription
    var title = targetNode.title
    var desc = targetNode.description
    var value = ""
    var selectedText = ""
    var resolvedBounds = targetNode.clippedBounds.flatMap { pointClipToWindow($0, windowBounds: windowBounds) } ?? windowBounds

    if let timeout = remainingTimeout(cap: 0.040) {
        AXUIElementSetMessagingTimeout(targetNode.element, timeout)
        let liveRoleDesc = axStringAttr(targetNode.element, kAXRoleDescriptionAttribute as CFString)
        if !liveRoleDesc.isEmpty { roleDescription = liveRoleDesc }
        let liveTitle = axStringAttr(targetNode.element, kAXTitleAttribute as CFString)
        if !liveTitle.isEmpty { title = liveTitle }
        let liveDesc = axStringAttr(targetNode.element, kAXDescriptionAttribute as CFString)
        if !liveDesc.isEmpty { desc = liveDesc }
        if let frame = pointAXFastFrame(targetNode.element),
           let clipped = pointClipToWindow(frame, windowBounds: windowBounds) {
            resolvedBounds = clipped
        } else if windowDrifted {
            // The window moved/resized beyond tolerance and this element no longer maps inside it.
            state.invalidateSnapshot(windowID: entry.windowHit.windowID)
            return ["id": reqID, "ok": true, "found": false, "reason": "window_changed"]
        }
        if canReadValue {
            let rawVal = pointAXDisplayValue(targetNode.element, kAXValueAttribute as CFString)
            let clippedVal = pointTruncateText(rawVal, maxChars: maxChars)
            value = clippedVal.text
            if clippedVal.truncated {
                truncated = true
            }
            if let selTimeout = remainingTimeout(cap: 0.030) {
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
    } else if windowDrifted {
        state.invalidateSnapshot(windowID: entry.windowHit.windowID)
        return ["id": reqID, "ok": true, "found": false, "reason": "window_changed"]
    } else {
        truncated = true
    }

    let browserURL = pointResolveBrowserURL(entry: entry, remainingTimeout: { remainingTimeout(cap: 0.030) })

    var surrounding: [[String: String]] = []
    var remainingChars = max(0, maxChars - value.count)
    if !isSecure && maxSiblings > 0 {
        var containers: [(container: AXUIElement, skipSelf: AXUIElement?)] = []
        let rawIdx = targetNode.rawIndex
        let parentEl: AXUIElement?
        if rawIdx + 1 < entry.rawNodes.count {
            parentEl = entry.rawNodes[rawIdx + 1].element
        } else if let timeout = remainingTimeout(cap: 0.025) {
            parentEl = pointAXCopyParent(targetNode.element, timeout: timeout)
        } else {
            parentEl = nil
            truncated = true
        }
        if let parent = parentEl {
            containers.append((container: parent, skipSelf: nil))
            let grandparentEl: AXUIElement?
            if rawIdx + 2 < entry.rawNodes.count {
                grandparentEl = entry.rawNodes[rawIdx + 2].element
            } else if let timeout = remainingTimeout(cap: 0.025) {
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
            guard let timeout = remainingTimeout(cap: 0.025) else {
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
        "window_bounds": pointRectDict(windowBounds),
        "match_quality": entry.matchQuality,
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

private func pasteboardChangeCount() -> Int {
    NSPasteboard.general.changeCount
}

private func pasteboardSaveAndSet(_ text: String) -> [String: Any] {
    let pb = NSPasteboard.general
    var saved: [[String: Data]] = []
    if let items = pb.pasteboardItems {
        saved.reserveCapacity(items.count)
        for item in items {
            var kept: [String: Data] = [:]
            for type in item.types {
                if let data = item.data(forType: type) {
                    kept[type.rawValue] = data
                }
            }
            saved.append(kept)
        }
    }
    guard let archivedData = try? PropertyListSerialization.data(
        fromPropertyList: saved,
        format: .binary,
        options: 0
    ) else {
        return ["ok": false, "error": "archive_failed"]
    }
    let archiveBase64 = archivedData.base64EncodedString()
    // Stay well under Go's 4 MiB JSON-line scanner cap; leave clipboard
    // untouched so caller can safely fall back without losing user data.
    if archiveBase64.utf8.count > 2 * 1024 * 1024 {
        return ["ok": false, "error": "archive_too_large"]
    }
    pb.clearContents()
    pb.setString(text, forType: .string)
    pb.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.TransientType"))
    pb.setString("", forType: NSPasteboard.PasteboardType("org.nspasteboard.ConcealedType"))
    return [
        "ok": true,
        "change_count": pb.changeCount,
        "archive": archiveBase64,
    ]
}

private func pasteboardRestore(expectedCount: Int, archiveBase64: String) -> [String: Any] {
    let pb = NSPasteboard.general
    if pb.changeCount != expectedCount {
        return ["status": "changed"]
    }
    guard let data = Data(base64Encoded: archiveBase64, options: .ignoreUnknownCharacters),
          let raw = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil),
          let saved = raw as? [[String: Data]] else {
        return ["status": "invalid_archive"]
    }
    var items: [NSPasteboardItem] = []
    items.reserveCapacity(saved.count)
    for kept in saved {
        let item = NSPasteboardItem()
        for (typeRaw, bytes) in kept {
            item.setData(bytes, forType: NSPasteboard.PasteboardType(typeRaw))
        }
        items.append(item)
    }
    pb.clearContents()
    if !items.isEmpty {
        pb.writeObjects(items)
    }
    return ["status": "restored"]
}

private func runMacCGQueryDaemon(
    customOpHandler: ((String, Any, [String: Any]) -> [String: Any]?)? = nil
) {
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
            case "point_begin_session":
                pointState.beginSession()
                emitMacCGQueryJSON(["id": reqID, "ok": true])
            case "point_end_session":
                pointState.endSession()
                emitMacCGQueryJSON(["id": reqID, "ok": true])
            case "point_list_windows":
                let excludePIDs = (object["exclude_pids"] as? [NSNumber])?.map(\.intValue) ?? []
                var filterBounds: CGRect? = nil
                if let b = object["bounds"] as? [String: Any] {
                    let bx = (b["x"] as? NSNumber)?.doubleValue ?? Double.nan
                    let by = (b["y"] as? NSNumber)?.doubleValue ?? Double.nan
                    let bw = (b["width"] as? NSNumber)?.doubleValue ?? Double.nan
                    let bh = (b["height"] as? NSNumber)?.doubleValue ?? Double.nan
                    if bx.isFinite, by.isFinite, bw.isFinite, bh.isFinite, bw > 0, bh > 0 {
                        filterBounds = CGRect(x: bx, y: by, width: bw, height: bh)
                    }
                }
                emitMacCGQueryJSON(
                    pointListVisibleWindows(reqID: reqID, bounds: filterBounds, excludePIDs: excludePIDs, state: pointState)
                )
            case "point_window_at":
                let x = (object["x"] as? NSNumber)?.doubleValue ?? Double.nan
                let y = (object["y"] as? NSNumber)?.doubleValue ?? Double.nan
                let excludePIDs = (object["exclude_pids"] as? [NSNumber])?.map(\.intValue) ?? []
                emitMacCGQueryJSON(
                    pointWindowAt(reqID: reqID, x: x, y: y, excludePIDs: excludePIDs, state: pointState)
                )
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
            case "pasteboard_change_count":
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": pasteboardChangeCount(),
                ])
            case "pasteboard_save_set":
                let text = (object["text"] as? String) ?? ""
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": pasteboardSaveAndSet(text),
                ])
            case "pasteboard_restore":
                let expectedCount = (object["expected_count"] as? NSNumber)?.intValue ?? -1
                let archive = (object["archive"] as? String) ?? ""
                emitMacCGQueryJSON([
                    "id": reqID,
                    "ok": true,
                    "result": pasteboardRestore(expectedCount: expectedCount, archiveBase64: archive),
                ])
            default:
                if let customReply = customOpHandler?(op, reqID, object) {
                    emitMacCGQueryJSON(customReply)
                } else {
                    emitMacCGQueryJSON([
                        "id": reqID,
                        "ok": false,
                        "error": "unsupported_op",
                    ])
                }
            }
        }
    }
}
// END LINGER_MAC_CG_QUERY

if CommandLine.arguments.dropFirst().contains("--query-daemon") || CommandLine.arguments.count == 1 {
    signal(SIGPIPE, SIG_IGN)
    _ = CGMainDisplayID()
    runMacCGQueryDaemon()
}
