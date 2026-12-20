import AppIntents
import Foundation
import LingerPocketHandoff

/// Typed iPhone Action Button, Siri, and Apple Shortcuts actions supported by LingerX iOS.
public enum LingerShortcutAction: String, CaseIterable, Sendable {
    case quickTalk = "quicktalk"
    case approvals = "approvals"
    case liveVoice = "live_voice"

    public var deepLinkURI: String {
        switch self {
        case .quickTalk: return "lingerx://talk"
        case .approvals: return "lingerx://approval"
        case .liveVoice: return "lingerx://voice"
        }
    }
}

public enum LingerShortcutOutcome: Equatable, Sendable {
    case opened
    case requiresPairing
    case lockedDeferred
}

/// Process-local MainActor router connecting iOS `AppIntent` executions to `LingerAppStore`
/// while strictly enforcing unpaired-host guidance and Biometric App Lock gating.
@MainActor
public final class LingerAppIntentRouter {
    public static let shared = LingerAppIntentRouter()

    private var handler: (@MainActor (LingerShortcutAction) async -> LingerShortcutOutcome)?

    public init() {}

    public func configure(handler: @escaping @MainActor (LingerShortcutAction) async -> LingerShortcutOutcome) {
        self.handler = handler
    }

    public func route(_ action: LingerShortcutAction) async -> LingerShortcutOutcome {
        guard let handler else { return .requiresPairing }
        return await handler(action)
    }

    public func resetForTests() {
        handler = nil
    }
}

// MARK: - Action Button & Shortcuts AppIntents

public struct OpenQuickTalkIntent: AppIntent {
    public static let title: LocalizedStringResource = "QuickTalk with LingerX"
    public static let description = IntentDescription(
        "Open QuickTalk voice dictation to speak directly to your paired LingerX computer."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let outcome = await LingerAppIntentRouter.shared.route(.quickTalk)
        return .result(dialog: IntentDialog(stringLiteral: Self.dialogText(for: outcome)))
    }

    public static func dialogText(for outcome: LingerShortcutOutcome) -> String {
        switch outcome {
        case .opened: return "Opening LingerX QuickTalk."
        case .requiresPairing: return "Pair a computer in LingerX first to use QuickTalk."
        case .lockedDeferred: return "Unlock LingerX with Face ID or passcode to open QuickTalk."
        }
    }
}

public struct OpenPendingApprovalsIntent: AppIntent {
    public static let title: LocalizedStringResource = "Review Pending Approvals"
    public static let description = IntentDescription(
        "Jump directly to pending confirmations waiting for your approval in LingerX."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let outcome = await LingerAppIntentRouter.shared.route(.approvals)
        return .result(dialog: IntentDialog(stringLiteral: Self.dialogText(for: outcome)))
    }

    public static func dialogText(for outcome: LingerShortcutOutcome) -> String {
        switch outcome {
        case .opened: return "Opening pending approvals in LingerX."
        case .requiresPairing: return "Pair a computer in LingerX first to review pending approvals."
        case .lockedDeferred: return "Unlock LingerX to review pending approvals."
        }
    }
}

public struct StartLiveVoiceIntent: AppIntent {
    public static let title: LocalizedStringResource = "Start Live Voice Call"
    public static let description = IntentDescription(
        "Start a live hands-free voice call with your paired LingerX workspace."
    )
    public static let openAppWhenRun: Bool = true

    public init() {}

    public func perform() async throws -> some IntentResult & ProvidesDialog {
        let outcome = await LingerAppIntentRouter.shared.route(.liveVoice)
        return .result(dialog: IntentDialog(stringLiteral: Self.dialogText(for: outcome)))
    }

    public static func dialogText(for outcome: LingerShortcutOutcome) -> String {
        switch outcome {
        case .opened: return "Starting a live voice call in LingerX."
        case .requiresPairing: return "Pair a computer in LingerX first to start a voice call."
        case .lockedDeferred: return "Unlock LingerX to start a live voice call."
        }
    }
}

/// Exposes all LingerX shortcuts to iPhone Action Button, Siri, and Apple Shortcuts.
public struct LingerXAppShortcutsProvider: AppShortcutsProvider {
    public static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: OpenQuickTalkIntent(),
            phrases: [
                "QuickTalk in \(.applicationName)",
                "Dictate to \(.applicationName)",
            ],
            shortTitle: "QuickTalk",
            systemImageName: "waveform.circle.fill"
        )
        AppShortcut(
            intent: OpenPendingApprovalsIntent(),
            phrases: [
                "Open approvals in \(.applicationName)",
                "Check pending items in \(.applicationName)",
            ],
            shortTitle: "Approvals",
            systemImageName: "checkmark.shield.fill"
        )
        AppShortcut(
            intent: StartLiveVoiceIntent(),
            phrases: [
                "Start voice call in \(.applicationName)",
                "Call \(.applicationName)",
            ],
            shortTitle: "Live Voice",
            systemImageName: "phone.fill"
        )
        AppShortcut(
            intent: TalkToMacAppIntent(),
            phrases: [
                "Talk to \(.applicationName) Mac",
                "Ask \(.applicationName) Mac",
            ],
            shortTitle: "Talk to Mac",
            systemImageName: "mic.circle.fill"
        )
    }
}
