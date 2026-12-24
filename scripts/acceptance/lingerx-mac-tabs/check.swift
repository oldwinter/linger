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

    func read(_ element: AXUIElement, _ key: String) throws -> CFTypeRef? {
        let deadline = ProcessInfo.processInfo.systemUptime + 2
        while true {
            try validate(element)
            var value: CFTypeRef?
            let result = AXUIElementCopyAttributeValue(element, key as CFString, &value)
            if result == .success {
                try ensureChildRunning("AX \(key)")
                return value
            }
            try ensureChildRunning("AX \(key)")
            if result == .apiDisabled {
                throw Stop.unverified("Accessibility became unavailable")
            }
            let transient =
                result == .cannotComplete || result == .invalidUIElement || result == .noValue
            if result == .noValue && key == "AXChildren" {
                return nil
            }
            if retryableAttributes.contains(key) && transient {
                try checkSession()
                try ensureChildRunning("AX \(key)")
                guard ProcessInfo.processInfo.systemUptime < deadline else {
                    if result == .invalidUIElement {
                        throw RetryableAX.unverified("AX \(key) element changed")
                    }
                    throw Stop.unverified("AX \(key) did not converge")
                }
                Thread.sleep(forTimeInterval: 0.04)
                continue
            }
            guard result == .attributeUnsupported || result == .noValue else {
                throw Stop.unverified("AX \(key) read unavailable")
            }
            return value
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

    func check(_ step: String, selected: Int, focused: Int? = nil) throws {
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
                    if role == "AXTabGroup" {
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
                    throw RetryableAX.unverified("\(step) control or tab group mismatch")
                }
                let tabs = try children(groups[0])
                guard tabs.count == 2 else {
                    throw RetryableAX.unverified("expected two tabs")
                }
                let names = ["Export", "Import"]
                for (index, tab) in tabs.enumerated() {
                    guard try read(tab, "AXRole") as? String == "AXRadioButton",
                        try name(tab) == names[index]
                    else {
                        throw RetryableAX.unverified("\(step) tab identity mismatch")
                    }
                    guard try read(tab, "AXValue") as? Int == (index == selected ? 1 : 0),
                        try read(tab, "AXFocused") as? Bool == (index == focused)
                    else {
                        throw RetryableAX.failed("\(step) selection or focus")
                    }
                }
                guard try read(controls[0], "AXFocused") as? Bool == (step == "AXPress-Control")
                else {
                    throw RetryableAX.failed("\(step) control focus")
                }
                if step == "initial" || step == "restored" {
                    guard interrupted == 0 else { throw Stop.unverified("interrupted") }
                    let target = step == "initial" ? controls[0] : tabs[1]
                    try validate(target)
                    guard try read(target, "AXEnabled") as? Bool == true,
                        interrupted == 0
                    else { throw Stop.unverified("interrupted or disabled AX target") }
                    let action = AXUIElementPerformAction(target, kAXPressAction as CFString)
                    try ensureChildRunning("\(step) AXPress")
                    if action == .apiDisabled {
                        throw Stop.unverified("Accessibility became unavailable during AXPress")
                    }
                    guard action == .success else {
                        throw Stop.failed("\(step) AXPress")
                    }
                }
                guard interrupted == 0 else { throw Stop.unverified("interrupted") }
                try ensureChildRunning("\(step) acknowledgement")
                try Data().write(to: receipt.appendingPathExtension("ack"), options: .atomic)
                let focus = focused.map { names[$0] }
                    ?? (step == "AXPress-Control" ? "Control" : "outside tabs")
                print("OK  \(step)  selected=\(names[selected])  focus=\(focus)")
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

func waitForCommand(_ process: Process, _ context: String) throws {
    while process.isRunning {
        guard interrupted == 0 else {
            process.terminate()
            process.waitUntilExit()
            throw Stop.unverified("interrupted during \(context)")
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

func terminateProcessGroup(_ child: Process, owned: Bool) -> Bool {
    let group = child.processIdentifier
    guard owned else {
        if child.isRunning { child.terminate() }
        child.waitUntilExit()
        return false
    }
    guard var members = processGroupMembers(group) else { return false }
    guard child.isRunning || !members.isEmpty else {
        child.waitUntilExit()
        return true
    }
    guard kill(-group, SIGTERM) == 0 || errno == ESRCH else { return false }
    for _ in 0..<40 {
        guard let current = processGroupMembers(group) else { return false }
        members = current
        if !child.isRunning && members.isEmpty { break }
        Thread.sleep(forTimeInterval: 0.05)
    }
    guard !child.isRunning && members.isEmpty || kill(-group, SIGKILL) == 0 || errno == ESRCH
    else { return false }
    child.waitUntilExit()
    for _ in 0..<20 {
        guard let current = processGroupMembers(group) else { return false }
        members = current
        if members.isEmpty { return !child.isRunning }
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
            print("FAIL  temporary cleanup")
            cleanupFailure = cleanupFailure ?? "temporary cleanup"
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

    let child = Process()
    child.executableURL = launcher
    child.currentDirectoryURL = root
    child.environment = ["HOME": root.path, "CFFIXED_USER_HOME": root.path, "TMPDIR": root.path]
    child.arguments = [
        "-MPOSIX", "-e",
        "my $session = POSIX::setsid(); if ($session == -1) { my $group = POSIX::setpgid(0, 0); die $! if $group == -1; } exec @ARGV or die $!;",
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
    let processGroupOwned = getpgid(child.processIdentifier) == child.processIdentifier
    defer {
        if !terminateProcessGroup(child, owned: processGroupOwned) {
            cleanupFailure = cleanupFailure ?? "owned process-group cleanup"
            print("FAIL  owned process-group cleanup")
        }
    }
    guard processGroupOwned else { throw Stop.unverified("owned process group unavailable") }
    let probe = Probe(child: child, binary: binary, root: root)
    try probe.check("initial", selected: 0)
    print("Renderer sandbox + child ownership verified  |  DOM + native AX")
    try probe.check("AXPress-Control", selected: 0)
    try probe.check("Tab", selected: 0, focused: 1)
    try probe.check("Enter", selected: 1, focused: 1)
    try probe.check("Shift-Tab", selected: 1, focused: 0)
    try probe.check("Space", selected: 0, focused: 0)
    try probe.check("filtered", selected: 0)
    try probe.check("restored", selected: 0)
    try probe.check("AXPress-Import", selected: 1, focused: 1)
    try probe.check("click-Export", selected: 0, focused: 0)
    try probe.check("click-Import", selected: 1, focused: 1)
    for _ in 0..<100 {
        guard interrupted == 0 else { throw Stop.unverified("interrupted during shutdown") }
        if !child.isRunning { break }
        Thread.sleep(forTimeInterval: 0.05)
    }
    guard interrupted == 0 else { throw Stop.unverified("interrupted during shutdown") }
    try requireCleanShutdown(child)
}

do {
    if CommandLine.arguments.dropFirst() == ["--self-test"] {
        for test in [
            { try preflight(console: false, trusted: true) },
            { try preflight(console: true, trusted: false) },
            { try requireOwner(pid: 41, actual: 42, running: true, executable: true) },
            { try requireOwner(pid: 41, actual: 41, running: false, executable: true) },
            { try requireOwner(pid: 41, actual: 41, running: true, executable: false) },
        ] {
            do {
                try test()
                throw Stop.failed("guard accepted unsafe input")
            } catch Stop.unverified { continue }
        }
        var explicitExitWasUnverified = false
        do {
            try classifyStoppedChild("normal", reason: .exit, status: 2)
        } catch Stop.unverified { explicitExitWasUnverified = true }
        guard explicitExitWasUnverified else {
            throw Stop.failed("normal exit 2 was not unverified")
        }
        var signalWasFailed = false
        do {
            try classifyStoppedChild("signal", reason: .uncaughtSignal, status: 2)
        } catch Stop.failed { signalWasFailed = true }
        guard signalWasFailed else { throw Stop.failed("signal status 2 was unverified") }
        print("Guard tests passed (7). Native AX NOT RUN.")
    } else {
        guard CommandLine.arguments.count == 1 else { throw Stop.unverified("unexpected arguments") }
        try run()
        if let cleanupFailure { throw Stop.failed(cleanupFailure) }
        print("PASS  isolated Electron exited cleanly")
    }
} catch Stop.unverified(let reason) {
    print("UNVERIFIED  \(reason)")
    exit(2)
} catch Stop.failed(let reason) {
    print("FAIL  \(reason)")
    exit(1)
} catch {
    print("UNVERIFIED  local process or file unavailable")
    exit(2)
}
