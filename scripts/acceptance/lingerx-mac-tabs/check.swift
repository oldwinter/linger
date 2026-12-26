import AppKit
import ApplicationServices

// No attach mode, PID argument, global input, permission request or AX setter.
enum Stop: Error {
    case unverified(String)
    case failed(String)
}

enum RetryableAX: Error {
    case unverified(String)
    case failed(String)
}

var interrupted: sig_atomic_t = 0
for signalNumber in [SIGINT, SIGTERM, SIGHUP] {
    signal(signalNumber) { _ in interrupted = 1 }
}

func preflight(console: Bool, trusted: Bool) throws {
    guard console else { throw Stop.unverified("no unlocked local GUI session") }
    guard trusted else { throw Stop.unverified("no existing Accessibility trust") }
}

func checkSession() throws {
    guard interrupted == 0 else { throw Stop.unverified("interrupted") }
    let session = CGSessionCopyCurrentDictionary() as? [String: Any]
    try preflight(
        console: getuid() != 0 && session?[kCGSessionUserIDKey] as? uid_t == getuid()
            && session?[kCGSessionOnConsoleKey] as? Bool == true
            && session?[kCGSessionLoginDoneKey] as? Bool == true
            && session?["CGSSessionScreenIsLocked"] as? Bool != true
            && ProcessInfo.processInfo.environment["SSH_CONNECTION"] == nil,
        trusted: AXIsProcessTrusted())
}

func requireOwner(pid: pid_t, actual: pid_t, running: Bool, executable: Bool) throws {
    guard pid > 1, actual == pid, running, executable else {
        throw Stop.unverified("child identity mismatch")
    }
}

func requireReadOnlyValue(_ result: AXError, writable: Bool) throws {
    if result == .invalidUIElement {
        throw RetryableAX.unverified("stale AXValue capability query")
    }
    guard result == .success else {
        throw Stop.unverified("AXValue capability query failed (\(result.rawValue))")
    }
    guard !writable else { throw Stop.failed("migration button advertises writable AXValue") }
}

enum Press {
    case control, view(Int), repeatCurrent
}

struct Probe {
    let child: Process
    let binary: URL
    let root: URL

    let retryableAttributes: Set<String> = [
        "AXWindows", "AXChildren", "AXValue", "AXFocused",
    ]

    func ensureChildRunning(_ context: String) throws {
        guard child.isRunning else {
            return try classifyStoppedChild(
                context,
                reason: child.terminationReason,
                status: child.terminationStatus)
        }
    }

    func checkOwner(_ pid: pid_t) throws {
        try checkSession()
        try ensureChildRunning("child identity")
        let app = NSRunningApplication(processIdentifier: child.processIdentifier)
        do {
            try requireOwner(
                pid: child.processIdentifier, actual: pid, running: child.isRunning,
                executable: app?.executableURL?.resolvingSymlinksInPath() == binary)
        } catch {
            try ensureChildRunning("child identity")
            throw error
        }
    }

    func validate(_ element: AXUIElement) throws {
        try checkSession()
        try ensureChildRunning("AX query")
        AXUIElementSetMessagingTimeout(element, 0.5)
        var owner: pid_t = 0
        let result = AXUIElementGetPid(element, &owner)
        guard result == .success, owner == child.processIdentifier else {
            try ensureChildRunning("AX ownership")
            throw Stop.unverified("foreign AX object")
        }
    }

    func read(_ element: AXUIElement, _ key: String, immediate: Bool = false) throws -> CFTypeRef? {
        let deadline = ProcessInfo.processInfo.systemUptime + 0.5
        while true {
            try validate(element)
            var value: CFTypeRef?
            let result = AXUIElementCopyAttributeValue(element, key as CFString, &value)
            if result == .success {
                try ensureChildRunning("AX \(key)")
                return value
            }
            try ensureChildRunning("AX \(key)")
            try checkSession()
            switch classifyAXReadError(key, result: result, retryableAttributes: retryableAttributes) {
            case .returnNil:
                return value
            case .reacquire(let reason):
                throw RetryableAX.unverified(reason)
            case .stopUnverified(let reason):
                throw Stop.unverified(reason)
            case .retrySameElement:
                guard !immediate else { throw Stop.unverified("first AX \(key) read unavailable") }
                guard ProcessInfo.processInfo.systemUptime < deadline else {
                    throw RetryableAX.unverified("AX \(key) did not converge")
                }
                Thread.sleep(forTimeInterval: 0.04)
            }
        }
    }

    func children(_ element: AXUIElement) throws -> [AXUIElement] {
        try read(element, "AXChildren") as? [AXUIElement] ?? []
    }

    func name(_ element: AXUIElement) throws -> String? {
        let title = try read(element, "AXTitle") as? String
        if let title, !title.isEmpty { return title }
        return try read(element, "AXDescription") as? String
    }

    func checkRepeat(_ buttons: [AXUIElement], selected: Int, step: String) throws {
        // Read the pressed button first, before waiting for any renderer receipt.
        // A stale node after a successful action must never replay the press.
        do {
            for index in [selected, 1 - selected] {
                let current = try read(buttons[index], "AXARIACurrent", immediate: true) as? String
                let focused = try read(buttons[index], "AXFocused", immediate: true) as? Bool
                guard current == (index == selected ? "page" : nil), focused == (index == selected)
                else { throw Stop.failed("\(step) immediate repeat changed selection or focus") }
            }
        } catch is RetryableAX {
            throw Stop.unverified("\(step) immediate repeat lost its AX element")
        }
        print("OK  \(step) immediate repeat  AXARIACurrent=page  AXFocused=true  peer=inactive")
    }

    func check(_ step: String, selected: Int, focused: Int? = nil, press: Press? = nil) throws {
        let receipt = root.appendingPathComponent(step)
        let deadline = ProcessInfo.processInfo.systemUptime + 12
        while !FileManager.default.fileExists(atPath: receipt.path) {
            guard interrupted == 0 else { throw Stop.unverified("interrupted") }
            try ensureChildRunning("\(step) receipt")
            guard ProcessInfo.processInfo.systemUptime < deadline else {
                throw Stop.unverified("\(step) timeout waiting for child receipt")
            }
            Thread.sleep(forTimeInterval: 0.025)
        }
        let markerValue = try String(contentsOf: receipt, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let pid = pid_t(markerValue) ?? 0
        try checkOwner(pid)
        let axDeadline = ProcessInfo.processInfo.systemUptime + 4
        while true {
            do {
                try checkOwner(pid)
                let app = AXUIElementCreateApplication(pid)
                AXUIElementSetMessagingTimeout(app, 0.5)
                guard let windows = try read(app, "AXWindows"),
                    let windowList = windows as? [AXUIElement], windowList.count == 1,
                    try name(windowList[0]) == root.lastPathComponent,
                    try read(windowList[0], "AXMain") as? Bool == true
                else {
                    throw RetryableAX.unverified("window mismatch")
                }

                // Reacquire from this window after each React transition. Reject ambiguity.
                var queue = [windowList[0]]
                var groups: [AXUIElement] = []
                var controls: [AXUIElement] = []
                var visited = 0
                while let node = queue.popLast() {
                    visited += 1
                    guard visited <= 500 else { throw Stop.unverified("unexpected tree size") }
                    let role = try read(node, "AXRole") as? String
                    if role == "AXGroup", try name(node) == "Data & Migration" {
                        groups.append(node)
                    } else if role == "AXButton",
                        try read(node, "AXDOMIdentifier") as? String == "control"
                    {
                        controls.append(node)
                    } else {
                        queue.append(contentsOf: try children(node))
                    }
                }
                guard groups.count == 1, controls.count == 1,
                    try name(controls[0]) == "Control",
                    try name(groups[0]) == "Data & Migration"
                else {
                    throw RetryableAX.unverified("\(step) control or view group mismatch")
                }
                let buttons = try children(groups[0])
                guard buttons.count == 2 else {
                    throw RetryableAX.failed("expected two migration buttons")
                }
                let names = ["Export", "Import"]
                for (index, button) in buttons.enumerated() {
                    guard try read(button, "AXRole") as? String == "AXButton",
                        try name(button) == names[index],
                        try read(button, "AXEnabled") as? Bool == true
                    else {
                        throw RetryableAX.failed("\(step) migration button mismatch")
                    }
                    try validate(button)
                    var writable: DarwinBoolean = false
                    let result = AXUIElementIsAttributeSettable(
                        button, kAXValueAttribute as CFString, &writable)
                    try requireReadOnlyValue(result, writable: writable.boolValue)
                    let current = try read(button, "AXARIACurrent") as? String
                    guard current == (index == selected ? "page" : nil),
                        try read(button, "AXFocused") as? Bool == (index == focused)
                    else {
                        if step.hasPrefix("repeat-") || step.hasPrefix("settled-") {
                            throw Stop.failed("\(step) repeat changed selection or focus")
                        }
                        throw RetryableAX.failed("\(step) selection or focus")
                    }
                }
                guard try read(controls[0], "AXFocused") as? Bool == (step == "AXPress-Control")
                else {
                    throw RetryableAX.failed("\(step) control focus")
                }
                switch press {
                case .control:
                    print("Desktop platform=darwin  AXGroup=Data & Migration  AXButton=Export,Import")
                    try performPress(step, pid: pid, target: controls[0])
                case .view(let index):
                    try performPress(step, pid: pid, target: buttons[index])
                case .repeatCurrent:
                    try performPress(step, pid: pid, target: buttons[selected])
                    try checkRepeat(buttons, selected: selected, step: step)
                case nil:
                    break
                }
                guard interrupted == 0 else { throw Stop.unverified("interrupted") }
                try ensureChildRunning("\(step) acknowledgement")
                try Data().write(to: receipt.appendingPathExtension("ack"), options: .atomic)
                let focus = focused.map { names[$0] }
                    ?? (step == "AXPress-Control" ? "Control" : "outside buttons")
                print("OK  \(step)  AXARIACurrent=page on \(names[selected]) only  focus=\(focus)  AXValue writable=false/false")
                return
            } catch let retry as RetryableAX {
                try checkSession()
                try ensureChildRunning("\(step) AX retry")
                guard interrupted == 0 else { throw Stop.unverified("interrupted") }
                guard ProcessInfo.processInfo.systemUptime < axDeadline else {
                    switch retry {
                    case .unverified(let reason): throw Stop.unverified(reason)
                    case .failed(let reason): throw Stop.failed(reason)
                    }
                }
                Thread.sleep(forTimeInterval: 0.05)
            }
        }
    }

    func isTargetWindowAlive(_ pid: pid_t, target: AXUIElement) -> Bool {
        var owner: pid_t = 0
        guard AXUIElementGetPid(target, &owner) == .success, owner == pid else {
            return false
        }
        let app = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(app, 0.25)
        var windowsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(app, "AXWindows" as CFString, &windowsRef) == .success,
            let windows = windowsRef as? [AXUIElement], windows.count == 1
        else {
            return false
        }
        AXUIElementSetMessagingTimeout(windows[0], 0.25)
        var titleRef: CFTypeRef?
        let rawTitle =
            AXUIElementCopyAttributeValue(windows[0], "AXTitle" as CFString, &titleRef) == .success
            ? (titleRef as? String) : nil
        let windowName: String?
        if let rawTitle, !rawTitle.isEmpty {
            windowName = rawTitle
        } else {
            var descRef: CFTypeRef?
            windowName =
                AXUIElementCopyAttributeValue(windows[0], "AXDescription" as CFString, &descRef)
                == .success ? (descRef as? String) : nil
        }
        var mainRef: CFTypeRef?
        let isMain =
            AXUIElementCopyAttributeValue(windows[0], "AXMain" as CFString, &mainRef) == .success
            ? (mainRef as? Bool) : nil
        return windowName == root.lastPathComponent && isMain == true
    }

    func performPress(_ step: String, pid: pid_t, target: AXUIElement) throws {
        guard interrupted == 0 else { throw Stop.unverified("interrupted") }
        try checkSession()
        try validate(target)
        guard try read(target, "AXEnabled") as? Bool == true else {
            throw Stop.unverified("disabled AX target")
        }
        guard interrupted == 0 else { throw Stop.unverified("interrupted") }
        try checkSession()
        try validate(target)
        let action = AXUIElementPerformAction(target, kAXPressAction as CFString)
        guard interrupted == 0 else { throw Stop.unverified("interrupted during \(step) AXPress") }
        if action != .success {
            let settleDeadline = ProcessInfo.processInfo.systemUptime + 0.15
            while child.isRunning && ProcessInfo.processInfo.systemUptime < settleDeadline {
                guard interrupted == 0 else {
                    throw Stop.unverified("interrupted during \(step) AXPress")
                }
                Thread.sleep(forTimeInterval: 0.015)
            }
        }
        try ensureChildRunning("\(step) AXPress")
        try checkSession()
        let windowAlive = action == .success ? true : isTargetWindowAlive(pid, target: target)
        try classifyAXPressOutcome(
            step,
            action: action,
            interrupted: interrupted != 0,
            sessionTrusted: true,
            windowAlive: windowAlive
        )
    }
}

enum AXReadDecision: Equatable {
    case retrySameElement
    case reacquire(String)
    case returnNil
    case stopUnverified(String)
}

func classifyAXReadError(
    _ key: String,
    result: AXError,
    retryableAttributes: Set<String>
) -> AXReadDecision {
    switch result {
    case .apiDisabled:
        return .stopUnverified("Accessibility became unavailable")
    case .invalidUIElement:
        return .reacquire("AX \(key) element changed")
    case .cannotComplete:
        return .retrySameElement
    case .noValue:
        if key == "AXChildren" {
            return .returnNil
        }
        if retryableAttributes.contains(key) {
            return .retrySameElement
        }
        return .returnNil
    case .attributeUnsupported:
        return .returnNil
    default:
        return .stopUnverified("AX \(key) read unavailable")
    }
}

func classifyAXPressOutcome(
    _ step: String,
    action: AXError,
    interrupted: Bool,
    sessionTrusted: Bool,
    windowAlive: Bool
) throws {
    guard !interrupted else {
        throw Stop.unverified("interrupted during \(step) AXPress")
    }
    guard sessionTrusted else {
        throw Stop.unverified("GUI session or Accessibility trust lost during \(step) AXPress")
    }
    switch action {
    case .success:
        return
    case .apiDisabled:
        throw Stop.unverified("Accessibility became unavailable during \(step) AXPress")
    case .invalidUIElement:
        if windowAlive {
            throw RetryableAX.unverified("\(step) AXPress target became stale (invalidUIElement)")
        }
        throw Stop.unverified("\(step) AXPress target lost with window (invalidUIElement)")
    case .cannotComplete:
        throw Stop.unverified("\(step) AXPress could not complete (cannotComplete)")
    default:
        guard windowAlive else {
            throw Stop.unverified("\(step) AXPress interrupted by external window close")
        }
        throw Stop.failed("\(step) AXPress (\(action.rawValue))")
    }
}

func classifyStoppedChild(
    _ context: String, reason: Process.TerminationReason, status: Int32
) throws {
    guard reason == .exit else {
        if reason == .uncaughtSignal {
            throw Stop.failed("\(context) child terminated by signal \(status)")
        }
        throw Stop.failed("\(context) child terminated by \(String(describing: reason))")
    }
    guard status == 2 else { throw Stop.failed("\(context) child exited \(status)") }
    throw Stop.unverified("\(context) child exited normally with status 2")
}

func waitForCommand(_ process: Process, _ context: String, timeout: TimeInterval = 30) throws {
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    while process.isRunning {
        guard interrupted == 0 else {
            _ = terminateUnownedChild(process)
            throw Stop.unverified("interrupted during \(context)")
        }
        guard ProcessInfo.processInfo.systemUptime < deadline else {
            _ = terminateUnownedChild(process)
            throw Stop.unverified("\(context) timed out")
        }
        Thread.sleep(forTimeInterval: 0.025)
    }
    guard interrupted == 0 else { throw Stop.unverified("interrupted during \(context)") }
    guard process.terminationReason == .exit else {
        if process.terminationReason == .uncaughtSignal {
            throw Stop.failed("\(context) terminated by signal \(process.terminationStatus)")
        }
        throw Stop.failed(
            "\(context) terminated by \(String(describing: process.terminationReason))"
        )
    }
    guard process.terminationStatus == 0 else {
        throw Stop.failed("\(context) exited \(process.terminationStatus)")
    }
}

func requireCleanShutdown(_ process: Process) throws {
    guard !process.isRunning else { throw Stop.failed("unclean Electron shutdown") }
    guard process.terminationReason == .exit else {
        if process.terminationReason == .uncaughtSignal {
            throw Stop.failed("Electron shutdown terminated by signal \(process.terminationStatus)")
        }
        throw Stop.failed(
            "Electron shutdown terminated by \(String(describing: process.terminationReason))"
        )
    }
    if process.terminationStatus == 2 {
        throw Stop.unverified("Electron shutdown exited normally with status 2")
    }
    guard process.terminationStatus == 0 else {
        throw Stop.failed("Electron shutdown exited \(process.terminationStatus)")
    }
}

let files = FileManager.default
let source = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
let apps = source.appendingPathComponent("../../../apps").standardizedFileURL
var cleanupFailure: String?

func recordCleanupFailure(_ detail: String) {
    if let existing = cleanupFailure {
        cleanupFailure = "\(existing); \(detail)"
    } else {
        cleanupFailure = detail
    }
}

struct ExitPlan: Equatable {
    let code: Int32
    let lines: [String]
}

func resolveExitPlan(error: Error?, cleanupFailure: String?) -> ExitPlan {
    if let error {
        switch error {
        case Stop.unverified(let reason):
            if let cleanupFailure {
                return ExitPlan(
                    code: 1,
                    lines: ["UNVERIFIED  \(reason)", "FAIL  \(cleanupFailure)"]
                )
            }
            return ExitPlan(code: 2, lines: ["UNVERIFIED  \(reason)"])
        case Stop.failed(let reason):
            if let cleanupFailure, cleanupFailure != reason {
                return ExitPlan(
                    code: 1,
                    lines: ["FAIL  \(reason)", "FAIL  \(cleanupFailure)"]
                )
            }
            return ExitPlan(code: 1, lines: ["FAIL  \(reason)"])
        default:
            if let cleanupFailure {
                return ExitPlan(
                    code: 1,
                    lines: [
                        "UNVERIFIED  local process or file unavailable",
                        "FAIL  \(cleanupFailure)",
                    ]
                )
            }
            return ExitPlan(code: 2, lines: ["UNVERIFIED  local process or file unavailable"])
        }
    }
    if let cleanupFailure {
        return ExitPlan(code: 1, lines: ["FAIL  \(cleanupFailure)"])
    }
    return ExitPlan(code: 0, lines: ["PASS  isolated Electron exited cleanly"])
}

func processGroupMembers(_ group: pid_t) -> [pid_t]? {
    let query = Process()
    query.executableURL = URL(fileURLWithPath: "/usr/bin/pgrep")
    query.arguments = ["-g", "\(group)"]
    let output = Pipe()
    query.standardOutput = output
    query.standardError = FileHandle.nullDevice
    do {
        try query.run()
        query.waitUntilExit()
    } catch {
        return nil
    }
    guard query.terminationReason == .exit else { return nil }
    guard query.terminationStatus == 0 || query.terminationStatus == 1 else { return nil }
    guard let text = String(
        data: output.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8
    ) else { return nil }
    return text.split(whereSeparator: { $0.isWhitespace }).compactMap { pid_t($0) }
}

let processGroupLauncherScript = """
    use strict;
    use warnings;
    use POSIX ();
    my $ready = shift @ARGV;
    die "missing ready path\\n" unless defined($ready) && length($ready);
    $! = 0;
    my $session = POSIX::setsid();
    if (!defined($session) || $session == -1) {
        $! = 0;
        my $group = POSIX::setpgid(0, 0);
        if (!defined($group) || $group == -1 || $! != 0) {
            die "setpgid failed: $!\\n";
        }
    }
    die "process group mismatch\\n" unless getpgrp(0) == $$;
    my $tmp = "$ready.$$.tmp";
    open(my $fh, ">", $tmp) or die "ready open: $!\\n";
    print {$fh} "$$\\n" or die "ready write: $!\\n";
    close($fh) or die "ready close: $!\\n";
    rename($tmp, $ready) or die "ready rename: $!\\n";
    exec @ARGV or die "exec failed: $!\\n";
    """

func waitForOwnedProcessGroup(
    _ child: Process,
    readyFile: URL,
    timeout: TimeInterval = 5
) throws -> Bool {
    let pid = child.processIdentifier
    guard pid > 1 else { return false }
    let deadline = ProcessInfo.processInfo.systemUptime + timeout
    func hasMatchingReadyMarker() -> Bool {
        guard FileManager.default.fileExists(atPath: readyFile.path),
            let marker = try? String(contentsOf: readyFile, encoding: .utf8)
                .trimmingCharacters(in: .whitespacesAndNewlines)
        else { return false }
        return pid_t(marker) == pid
    }
    while ProcessInfo.processInfo.systemUptime < deadline {
        guard interrupted == 0 else {
            throw Stop.unverified("interrupted during process group setup")
        }
        if hasMatchingReadyMarker() {
            if getpgid(pid) == pid || !child.isRunning {
                return true
            }
        } else if !child.isRunning {
            return false
        }
        Thread.sleep(forTimeInterval: 0.01)
    }
    return hasMatchingReadyMarker() && (getpgid(pid) == pid || !child.isRunning)
}

@discardableResult
func terminateUnownedChild(_ child: Process) -> Bool {
    if child.isRunning {
        child.terminate()
        let deadline = ProcessInfo.processInfo.systemUptime + 2
        while child.isRunning && ProcessInfo.processInfo.systemUptime < deadline {
            Thread.sleep(forTimeInterval: 0.05)
        }
        if child.isRunning {
            _ = kill(child.processIdentifier, SIGKILL)
        }
    }
    child.waitUntilExit()
    return !child.isRunning
}

func terminateProcessGroup(
    _ child: Process,
    owned: Bool,
    queryMembers: (pid_t) -> [pid_t]? = processGroupMembers
) -> Bool {
    let group = child.processIdentifier
    guard owned, group > 1 else {
        _ = terminateUnownedChild(child)
        return false
    }
    let initialMembers = queryMembers(group)
    if let members = initialMembers, !child.isRunning && members.isEmpty {
        child.waitUntilExit()
        return true
    }
    var signalFailed = false
    if kill(-group, SIGTERM) != 0 && errno != ESRCH {
        signalFailed = true
        if child.isRunning { child.terminate() }
    }
    for _ in 0..<40 {
        if let current = queryMembers(group) {
            if !child.isRunning && current.isEmpty {
                child.waitUntilExit()
                return !signalFailed
            }
        } else if !child.isRunning {
            break
        }
        Thread.sleep(forTimeInterval: 0.05)
    }
    let finalBeforeKill = queryMembers(group)
    let needsKill = child.isRunning || finalBeforeKill == nil || !(finalBeforeKill?.isEmpty ?? false)
    if needsKill {
        if kill(-group, SIGKILL) != 0 && errno != ESRCH {
            signalFailed = true
            if child.isRunning { _ = kill(group, SIGKILL) }
        }
    }
    child.waitUntilExit()
    for _ in 0..<20 {
        guard let current = queryMembers(group) else {
            return false
        }
        if current.isEmpty {
            return !child.isRunning && !signalFailed
        }
        Thread.sleep(forTimeInterval: 0.05)
    }
    return false
}

func run() throws {
    try checkSession()
    let electron = apps.appendingPathComponent("desktop/node_modules/electron/dist/Electron.app")
    let manifest = try Data(contentsOf: apps.appendingPathComponent("desktop/package.json"))
    let deps =
        (try JSONSerialization.jsonObject(with: manifest) as? [String: Any])?["devDependencies"]
        as? [String: String]
    let builder = apps.appendingPathComponent("web/node_modules/esbuild/bin/esbuild")
    let launcher = URL(fileURLWithPath: "/usr/bin/perl")
    guard let bundle = Bundle(url: electron), bundle.bundleIdentifier == "com.github.Electron",
        let version = bundle.infoDictionary?["CFBundleShortVersionString"] as? String,
        version == deps?["electron"],
        let binary = bundle.executableURL?.resolvingSymlinksInPath(),
        files.isExecutableFile(atPath: binary.path), files.isExecutableFile(atPath: builder.path),
        files.isExecutableFile(atPath: launcher.path),
        files.isExecutableFile(atPath: "/usr/bin/pgrep")
    else {
        throw Stop.unverified("pinned local Electron or esbuild unavailable")
    }
    let build = Process()
    build.executableURL = builder
    let root = URL(fileURLWithPath: "/private/tmp/lingerx-tabs-\(UUID().uuidString)")
    guard mkdir(root.path, 0o700) == 0 else { throw Stop.unverified("private directory unavailable") }
    defer {
        do { try files.removeItem(at: root) } catch {
            recordCleanupFailure("temporary cleanup")
        }
    }
    let profile = root.appendingPathComponent("profile")
    try files.createDirectory(at: profile, withIntermediateDirectories: false)
    let html = """
        <!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'">
        <title>\(root.lastPathComponent)</title><div id="root"></div><script src="fixture.js"></script>
        """
    try html.write(to: root.appendingPathComponent("index.html"), atomically: true, encoding: .utf8)
    build.currentDirectoryURL = root
    build.environment = [
        "NODE_PATH": apps.appendingPathComponent("web/node_modules").path, "GOMAXPROCS": "2",
    ]
    build.arguments = [
        source.appendingPathComponent("fixture.tsx").path, "--bundle", "--jsx=automatic",
        "--alias:@=\(apps.path)/web/src", "--loader:.css=empty", "--define:import.meta.env={}",
        "--define:process.env.NODE_ENV=\"production\"", "--outfile=fixture.js", "--log-level=error",
    ]
    build.standardError = FileHandle.nullDevice
    try build.run()
    try waitForCommand(build, "fixture bundle")

    let readyFile = root.appendingPathComponent("pgid.ready")
    let child = Process()
    child.executableURL = launcher
    child.currentDirectoryURL = root
    child.environment = ["HOME": root.path, "CFFIXED_USER_HOME": root.path, "TMPDIR": root.path]
    child.arguments = [
        "-e",
        processGroupLauncherScript,
        readyFile.path,
        binary.path,
        "--user-data-dir=\(profile.path)", "--enable-sandbox",
        "--force-renderer-accessibility=complete", "--disable-background-networking",
        source.appendingPathComponent("electron.mjs").path,
    ]
    child.standardOutput = FileHandle.nullDevice
    child.standardError = FileHandle.nullDevice
    try checkSession()
    print("Local GUI + AX trusted  |  Electron \(version)  |  temporary profile")
    try child.run()
    var processGroupOwned = false
    defer {
        let owned =
            processGroupOwned || getpgid(child.processIdentifier) == child.processIdentifier
        if owned {
            if !terminateProcessGroup(child, owned: true) {
                recordCleanupFailure("owned process-group cleanup")
            }
        } else {
            if !terminateUnownedChild(child) {
                recordCleanupFailure("child process cleanup")
            }
        }
    }
    processGroupOwned = try waitForOwnedProcessGroup(child, readyFile: readyFile)
    if !processGroupOwned {
        if !child.isRunning && child.terminationReason == .uncaughtSignal {
            try classifyStoppedChild(
                "process group setup",
                reason: child.terminationReason,
                status: child.terminationStatus)
        }
        throw Stop.unverified("owned process group unavailable")
    }
    let probe = Probe(child: child, binary: binary, root: root)
    try probe.check("initial", selected: 0, press: .control)
    print("Renderer sandbox + child ownership verified  |  DOM + native AX")
    try probe.check("AXPress-Control", selected: 0)
    try probe.check("Tab", selected: 0, focused: 1)
    try probe.check("Enter", selected: 1, focused: 1)
    try probe.check("Shift-Tab", selected: 1, focused: 0)
    try probe.check("Space", selected: 0, focused: 0)
    try probe.check("filtered", selected: 0)
    try probe.check("restored", selected: 0, press: .view(1))
    try probe.check("AXPress-Import", selected: 1, focused: 1, press: .repeatCurrent)
    try probe.check("repeat-Import", selected: 1, focused: 1)
    try probe.check("settled-Import", selected: 1, focused: 1, press: .view(0))
    try probe.check("AXPress-Export", selected: 0, focused: 0, press: .repeatCurrent)
    try probe.check("repeat-Export", selected: 0, focused: 0)
    try probe.check("settled-Export", selected: 0, focused: 0)
    try probe.check("click-Import", selected: 1, focused: 1)
    try probe.check("click-Export", selected: 0, focused: 0)
    for _ in 0..<100 {
        guard interrupted == 0 else { throw Stop.unverified("interrupted during shutdown") }
        if !child.isRunning { break }
        Thread.sleep(forTimeInterval: 0.05)
    }
    guard interrupted == 0 else { throw Stop.unverified("interrupted during shutdown") }
    try requireCleanShutdown(child)
}

func runSelfTests() throws {
    var passed = 0
    func expectUnverified(_ label: String, _ block: () throws -> Void) throws {
        do {
            try block()
            throw Stop.failed("\(label) did not classify as unverified")
        } catch Stop.unverified {
            passed += 1
        }
    }
    func expectFailed(_ label: String, _ block: () throws -> Void) throws {
        do {
            try block()
        } catch Stop.failed {
            passed += 1
            return
        }
        throw Stop.failed("\(label) did not classify as failed")
    }

    func expectRetryableUnverified(_ label: String, _ block: () throws -> Void) throws {
        do {
            try block()
            throw Stop.failed("\(label) did not classify as retryable unverified")
        } catch RetryableAX.unverified {
            passed += 1
        }
    }

    // A classifier returning normally must not pass a negative assertion.
    var rejectedSuccess = false
    do {
        try expectFailed("negative control") {}
    } catch Stop.failed {
        rejectedSuccess = true
    }
    guard rejectedSuccess else { throw Stop.failed("negative control unexpectedly passed") }
    passed += 1
    try expectUnverified("no console") { try preflight(console: false, trusted: true) }
    try expectUnverified("no trust") { try preflight(console: true, trusted: false) }
    try expectUnverified("pid mismatch") {
        try requireOwner(pid: 41, actual: 42, running: true, executable: true)
    }
    try expectUnverified("not running") {
        try requireOwner(pid: 41, actual: 41, running: false, executable: true)
    }
    try expectUnverified("wrong executable") {
        try requireOwner(pid: 41, actual: 41, running: true, executable: false)
    }
    try expectUnverified("normal exit 2") {
        try classifyStoppedChild("normal", reason: .exit, status: 2)
    }
    try expectFailed("signal status 2") {
        try classifyStoppedChild("signal", reason: .uncaughtSignal, status: 2)
    }
    try expectFailed("normal exit 0 mid-run") {
        try classifyStoppedChild("normal", reason: .exit, status: 0)
    }
    try expectFailed("normal exit 1 mid-run") {
        try classifyStoppedChild("normal", reason: .exit, status: 1)
    }

    try requireReadOnlyValue(.success, writable: false)
    passed += 1
    try expectFailed("writable AXValue") { try requireReadOnlyValue(.success, writable: true) }
    try expectUnverified("missing AXValue query") {
        try requireReadOnlyValue(.attributeUnsupported, writable: false)
    }
    try expectRetryableUnverified("stale AXValue query") {
        try requireReadOnlyValue(.invalidUIElement, writable: false)
    }

    // AX read classification across retryable and non-retryable attributes
    let retryable: Set<String> = ["AXWindows", "AXChildren", "AXValue", "AXFocused"]
    for attr in ["AXMain", "AXRole", "AXDOMIdentifier", "AXTitle", "AXDescription", "AXEnabled", "AXValue", "AXARIACurrent"] {
        guard case .reacquire = classifyAXReadError(attr, result: .invalidUIElement, retryableAttributes: retryable)
        else {
            throw Stop.failed("stale invalidUIElement on \(attr) did not trigger reacquire")
        }
        guard classifyAXReadError(attr, result: .cannotComplete, retryableAttributes: retryable)
            == .retrySameElement
        else {
            throw Stop.failed("cannotComplete on \(attr) did not retry")
        }
    }
    guard classifyAXReadError("AXChildren", result: .noValue, retryableAttributes: retryable) == .returnNil,
        classifyAXReadError("AXValue", result: .noValue, retryableAttributes: retryable) == .retrySameElement,
        classifyAXReadError("AXTitle", result: .noValue, retryableAttributes: retryable) == .returnNil,
        classifyAXReadError("AXDOMIdentifier", result: .attributeUnsupported, retryableAttributes: retryable) == .returnNil,
        case .stopUnverified = classifyAXReadError("AXRole", result: .apiDisabled, retryableAttributes: retryable),
        case .stopUnverified = classifyAXReadError("AXRole", result: .failure, retryableAttributes: retryable)
    else {
        throw Stop.failed("AX read error classification mismatch")
    }
    passed += 1

    // AXPress classification regressions
    try expectUnverified("AXPress interrupted") {
        try classifyAXPressOutcome(
            "initial", action: .success, interrupted: true, sessionTrusted: true, windowAlive: true)
    }
    try expectUnverified("AXPress session untrusted") {
        try classifyAXPressOutcome(
            "initial", action: .success, interrupted: false, sessionTrusted: false, windowAlive: true
        )
    }
    try expectRetryableUnverified("AXPress stale invalidUIElement with live window") {
        try classifyAXPressOutcome(
            "initial", action: .invalidUIElement, interrupted: false, sessionTrusted: true,
            windowAlive: true)
    }
    try expectUnverified("AXPress stale invalidUIElement with closed window") {
        try classifyAXPressOutcome(
            "initial", action: .invalidUIElement, interrupted: false, sessionTrusted: true,
            windowAlive: false)
    }
    try expectUnverified("AXPress cannotComplete") {
        try classifyAXPressOutcome(
            "restored", action: .cannotComplete, interrupted: false, sessionTrusted: true,
            windowAlive: true)
    }
    try expectUnverified("AXPress apiDisabled") {
        try classifyAXPressOutcome(
            "restored", action: .apiDisabled, interrupted: false, sessionTrusted: true,
            windowAlive: true)
    }
    try expectUnverified("AXPress external window close race") {
        try classifyAXPressOutcome(
            "restored", action: .failure, interrupted: false, sessionTrusted: true,
            windowAlive: false)
    }
    try expectFailed("AXPress real failure with live window") {
        try classifyAXPressOutcome(
            "restored", action: .actionUnsupported, interrupted: false, sessionTrusted: true,
            windowAlive: true)
    }
    try classifyAXPressOutcome(
        "initial", action: .success, interrupted: false, sessionTrusted: true, windowAlive: true)
    passed += 1

    // Top-level exit plan: cleanupFailure must never be masked by PASS, Stop.unverified or generic Error
    enum DummyError: Error { case boom }
    guard resolveExitPlan(error: nil, cleanupFailure: nil).code == 0,
        resolveExitPlan(error: nil, cleanupFailure: "temporary cleanup").code == 1,
        resolveExitPlan(error: Stop.unverified("interrupted"), cleanupFailure: nil).code == 2,
        resolveExitPlan(
            error: Stop.unverified("interrupted"),
            cleanupFailure: "owned process-group cleanup"
        ) == ExitPlan(code: 1, lines: ["UNVERIFIED  interrupted", "FAIL  owned process-group cleanup"]),
        resolveExitPlan(
            error: DummyError.boom,
            cleanupFailure: "temporary cleanup"
        ) == ExitPlan(
            code: 1,
            lines: ["UNVERIFIED  local process or file unavailable", "FAIL  temporary cleanup"]
        ),
        resolveExitPlan(error: DummyError.boom, cleanupFailure: nil).code == 2,
        resolveExitPlan(error: Stop.failed("check"), cleanupFailure: "temporary cleanup").code == 1
    else {
        throw Stop.failed("cleanupFailure exit-plan precedence regression")
    }
    passed += 1

    // Perl POSIX::setpgid undef/errno and process-group synchronization regressions
    let tempDir = URL(fileURLWithPath: "/private/tmp/lingerx-tabs-selftest-\(UUID().uuidString)")
    guard mkdir(tempDir.path, 0o700) == 0 else {
        throw Stop.unverified("self-test private directory unavailable")
    }
    defer { try? files.removeItem(at: tempDir) }

    // 1) setpgid returning undef + EPERM must abort before ready marker or exec
    let failReady = tempDir.appendingPathComponent("fail.ready")
    let failSentinel = tempDir.appendingPathComponent("must-not-run")
    let failLauncher = Process()
    failLauncher.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    failLauncher.arguments = [
        "-MPOSIX",
        "-e",
        "no warnings 'redefine'; *POSIX::setsid = sub { $! = 1; return -1; }; *POSIX::setpgid = sub { $! = 1; return undef; };",
        "-e",
        processGroupLauncherScript,
        failReady.path,
        "/usr/bin/touch",
        failSentinel.path,
    ]
    failLauncher.standardOutput = FileHandle.nullDevice
    failLauncher.standardError = FileHandle.nullDevice
    try failLauncher.run()
    let failOwned = try waitForOwnedProcessGroup(failLauncher, readyFile: failReady, timeout: 3)
    failLauncher.waitUntilExit()
    guard !failOwned,
        failLauncher.terminationReason == .exit,
        failLauncher.terminationStatus != 0,
        !files.fileExists(atPath: failReady.path),
        !files.fileExists(atPath: failSentinel.path)
    else {
        throw Stop.failed("Perl setpgid undef/errno failure was not caught")
    }
    passed += 1

    // 2) Fallback POSIX::setpgid(0, 0) success synchronizes owned process group and cleans up
    let fallbackReady = tempDir.appendingPathComponent("fallback.ready")
    let fallbackChild = Process()
    fallbackChild.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    fallbackChild.arguments = [
        "-MPOSIX",
        "-e",
        "no warnings 'redefine'; *POSIX::setsid = sub { $! = 1; return -1; };",
        "-e",
        processGroupLauncherScript,
        fallbackReady.path,
        "/bin/sleep",
        "10",
    ]
    fallbackChild.standardOutput = FileHandle.nullDevice
    fallbackChild.standardError = FileHandle.nullDevice
    try fallbackChild.run()
    var fallbackOwned = false
    defer { _ = terminateProcessGroup(fallbackChild, owned: fallbackOwned) }
    fallbackOwned = try waitForOwnedProcessGroup(
        fallbackChild, readyFile: fallbackReady, timeout: 3)
    guard fallbackOwned,
        getpgid(fallbackChild.processIdentifier) == fallbackChild.processIdentifier,
        terminateProcessGroup(fallbackChild, owned: true)
    else {
        throw Stop.failed("Perl setpgid fallback process-group sync failed")
    }
    passed += 1

    // 3) Standard setsid launcher synchronizes owned process group and cleans up
    let syncReady = tempDir.appendingPathComponent("sync.ready")
    let syncChild = Process()
    syncChild.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    syncChild.arguments = [
        "-e",
        processGroupLauncherScript,
        syncReady.path,
        "/bin/sleep",
        "10",
    ]
    syncChild.standardOutput = FileHandle.nullDevice
    syncChild.standardError = FileHandle.nullDevice
    try syncChild.run()
    var syncOwned = false
    defer { _ = terminateProcessGroup(syncChild, owned: syncOwned) }
    syncOwned = try waitForOwnedProcessGroup(syncChild, readyFile: syncReady, timeout: 3)
    guard syncOwned,
        getpgid(syncChild.processIdentifier) == syncChild.processIdentifier,
        terminateProcessGroup(syncChild, owned: true)
    else {
        throw Stop.failed("Perl setsid process-group sync failed")
    }
    passed += 1

    // 4) Owned process-group cleanup still kills live processes even when pgrep returns nil
    let nilQueryReady = tempDir.appendingPathComponent("nilquery.ready")
    let nilQueryChild = Process()
    nilQueryChild.executableURL = URL(fileURLWithPath: "/usr/bin/perl")
    nilQueryChild.arguments = [
        "-e",
        processGroupLauncherScript,
        nilQueryReady.path,
        "/bin/sleep",
        "10",
    ]
    nilQueryChild.standardOutput = FileHandle.nullDevice
    nilQueryChild.standardError = FileHandle.nullDevice
    try nilQueryChild.run()
    var nilQueryOwned = false
    defer { _ = terminateProcessGroup(nilQueryChild, owned: nilQueryOwned) }
    nilQueryOwned = try waitForOwnedProcessGroup(
        nilQueryChild, readyFile: nilQueryReady, timeout: 3)
    guard nilQueryOwned else {
        throw Stop.failed("nil-query cleanup test process group failed to start")
    }
    let nilQueryVerified = terminateProcessGroup(
        nilQueryChild, owned: true, queryMembers: { _ in nil })
    guard !nilQueryVerified,
        !nilQueryChild.isRunning,
        processGroupMembers(nilQueryChild.processIdentifier) == []
    else {
        throw Stop.failed("owned process-group cleanup failed to kill processes when pgrep was nil")
    }
    passed += 1

    // 5) Unowned cleanup (owned == false) still terminates live child via SIGTERM/SIGKILL
    let unownedChild = Process()
    unownedChild.executableURL = URL(fileURLWithPath: "/bin/sleep")
    unownedChild.arguments = ["10"]
    unownedChild.standardOutput = FileHandle.nullDevice
    unownedChild.standardError = FileHandle.nullDevice
    try unownedChild.run()
    defer { _ = terminateUnownedChild(unownedChild) }
    let unownedVerified = terminateProcessGroup(unownedChild, owned: false)
    guard !unownedVerified, !unownedChild.isRunning else {
        throw Stop.failed("unowned cleanup failed to stop live child")
    }
    passed += 1

    print("Guard tests passed (\(passed)). Native AX NOT RUN.")
}

if CommandLine.arguments.dropFirst() == ["--self-test"] {
    do {
        try runSelfTests()
    } catch {
        let plan = resolveExitPlan(error: error, cleanupFailure: nil)
        for line in plan.lines { print(line) }
        exit(plan.code)
    }
} else {
    var runError: Error?
    do {
        guard CommandLine.arguments.count == 1 else { throw Stop.unverified("unexpected arguments") }
        try run()
    } catch {
        runError = error
    }
    let plan = resolveExitPlan(error: runError, cleanupFailure: cleanupFailure)
    for line in plan.lines { print(line) }
    exit(plan.code)
}
