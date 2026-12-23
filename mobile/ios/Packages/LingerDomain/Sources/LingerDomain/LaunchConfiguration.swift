import Foundation
import LingerDesignSystem

public enum Wave1ShowcaseSection: String, Sendable {
    case none
    case avatars
    case designSystem
    case coreHealth
}

public enum Wave2DebugDestination: String, Equatable, Sendable {
    case none
    case connect
    case connectPin
    case connectManual
    case connectDirect
    case connectRelayCode
    case hostSwitcher
    case moreConnection
    case moreSettings
    case lockOverlay
    case pairConfirm
}

public enum Wave3DebugDestination: Equatable, Sendable {
    case none
    case roomsSearch(String)
    case roomsCreate
    case roomsOrganize
    case botProfile(String)
    case chat(roomId: String, focusMessageId: String? = nil)
    case chatLightbox(roomId: String)
    case chatActions(roomId: String, messageId: String)
    case chatRoutine(roomId: String, messageId: String)
    case chatInspector(roomId: String)
    case chatScrolledUp(roomId: String)
}

public enum Wave4DebugDestination: Equatable, Sendable {
    case none
    case weeklyDraft
    case weeklyDraftEdited
    case unknownOutcome
    case gallery
    case receipts
    case narrowActionStack
}

public enum Wave5DebugDestination: Equatable, Sendable {
    case none
    case overview
    case overviewFiltered
    case needsYou
    case runs
    case runWatch(runId: String)
    case runWatchRecovery
    case agents
    case agentsAvatar
    case compute
    case computeModels
    case computeCheckup
    case offline
}

public enum Wave6DebugDestination: Equatable, Sendable {
    case none
    case workIssues
    case workIssueDetail(issueId: String?)
    case workRoutines
    case workRoutineEditor
    case workRoutineDetail(routineId: String?)
    case workPocket
    case helpers
    case helperDetail(helperId: String?)
    case helpersArchived
    case helpersCreate
    case chatRoutineFull(roomId: String, messageId: String)
}

public enum Wave7DebugDestination: Equatable, Sendable {
    case none
    case libraryDocs
    case libraryDocsRecent
    case libraryDocsCreateNote
    case libraryReader(docId: String?)
    case libraryReaderEdit(docId: String?)
    case libraryWiki
    case libraryMemory
    case search(query: String)
    case terminals
    case terminalDetail(address: String?, conversation: Bool)
    case terminalOffline
    case workspace
    case workspaceGitDiff
}

public enum Wave8DebugDestination: Equatable, Sendable {
    case none
    case voice(roomId: String?)
    case voiceMinimized(roomId: String?)
    case quickTalk
    case quickTalkAnswered
    case briefing
    case briefingPlaying
    case worldRadio
    case worldRadioAmbient
    case worldRadioMiniBar
    case pinnedCards
    case pinnedCardEdit
}

public enum Wave9DebugDestination: Equatable, Sendable {
    case none
    case moreSettingsSearch(String)
    case settingsDetail(SettingsDetailSection)
    case settingsLicenses
    case settingsShareIntake
}

public struct LaunchConfiguration: Equatable, Sendable {
    public let demoMode: Bool
    public let initialTheme: AppThemePreference?
    public let initialLanguage: AppLanguagePreference?
    public let initialTab: RootTab
    public let initialMode: InterfaceMode?
    public let showcase: Wave1ShowcaseSection
    public let wave2Destination: Wave2DebugDestination
    public let wave3Destination: Wave3DebugDestination
    public let wave4Destination: Wave4DebugDestination
    public let wave5Destination: Wave5DebugDestination
    public let wave6Destination: Wave6DebugDestination
    public let wave7Destination: Wave7DebugDestination
    public let wave8Destination: Wave8DebugDestination
    public let wave9Destination: Wave9DebugDestination
    public let initialDraft: String?
    public let simulateOffline: Bool
    public let simulateMultiHost: Bool
    public let startBiometricLocked: Bool
    public let disablePublicRadioDirectory: Bool
    public let autoplayDemo: Bool
    public let autoplayWave2: Bool
    public let autoplayWave3: Bool
    public let autoplayWave4: Bool
    public let autoplayWave5: Bool
    public let autoplayWave6: Bool
    public let autoplayWave7: Bool
    public let autoplayWave8: Bool
    public let autoplayWave9: Bool

    public init(
        demoMode: Bool = false,
        initialTheme: AppThemePreference? = nil,
        initialLanguage: AppLanguagePreference? = nil,
        initialTab: RootTab = .rooms,
        initialMode: InterfaceMode? = nil,
        showcase: Wave1ShowcaseSection = .none,
        wave2Destination: Wave2DebugDestination = .none,
        wave3Destination: Wave3DebugDestination = .none,
        wave4Destination: Wave4DebugDestination = .none,
        wave5Destination: Wave5DebugDestination = .none,
        wave6Destination: Wave6DebugDestination = .none,
        wave7Destination: Wave7DebugDestination = .none,
        wave8Destination: Wave8DebugDestination = .none,
        wave9Destination: Wave9DebugDestination = .none,
        initialDraft: String? = nil,
        simulateOffline: Bool = false,
        simulateMultiHost: Bool = false,
        startBiometricLocked: Bool = false,
        disablePublicRadioDirectory: Bool = false,
        autoplayDemo: Bool = false,
        autoplayWave2: Bool = false,
        autoplayWave3: Bool = false,
        autoplayWave4: Bool = false,
        autoplayWave5: Bool = false,
        autoplayWave6: Bool = false,
        autoplayWave7: Bool = false,
        autoplayWave8: Bool = false,
        autoplayWave9: Bool = false
    ) {
        self.demoMode = demoMode
        self.initialTheme = initialTheme
        self.initialLanguage = initialLanguage
        self.initialTab = initialTab
        self.initialMode = initialMode
        self.showcase = showcase
        self.wave2Destination = wave2Destination
        self.wave3Destination = wave3Destination
        self.wave4Destination = wave4Destination
        self.wave5Destination = wave5Destination
        self.wave6Destination = wave6Destination
        self.wave7Destination = wave7Destination
        self.wave8Destination = wave8Destination
        self.wave9Destination = wave9Destination
        self.initialDraft = initialDraft
        self.simulateOffline = simulateOffline
        self.simulateMultiHost = simulateMultiHost
        self.startBiometricLocked = startBiometricLocked
        self.disablePublicRadioDirectory = disablePublicRadioDirectory
        self.autoplayDemo = autoplayDemo
        self.autoplayWave2 = autoplayWave2
        self.autoplayWave3 = autoplayWave3
        self.autoplayWave4 = autoplayWave4
        self.autoplayWave5 = autoplayWave5
        self.autoplayWave6 = autoplayWave6
        self.autoplayWave7 = autoplayWave7
        self.autoplayWave8 = autoplayWave8
        self.autoplayWave9 = autoplayWave9
    }

    public static func parse(arguments: [String] = ProcessInfo.processInfo.arguments) -> LaunchConfiguration {
        func value(after flag: String) -> String? {
            guard let idx = arguments.firstIndex(of: flag), idx + 1 < arguments.count else {
                return nil
            }
            return arguments[idx + 1]
        }

        // Cold-start parity (#620): release / default unpaired boot lands on Connect unless --demo is passed.
        let demoMode = arguments.contains("--demo")
        let theme = value(after: "--theme").flatMap(AppThemePreference.init(rawValue:))
        let language = value(after: "--locale").flatMap(AppLanguagePreference.init(rawValue:))
        let mode = value(after: "--mode").flatMap(InterfaceMode.init(rawValue:))

        let tab: RootTab
        switch value(after: "--tab")?.lowercased() {
        case "live": tab = .live
        case "work": tab = .work
        case "library": tab = .library
        case "more": tab = .more
        default: tab = .rooms
        }

        let showcase: Wave1ShowcaseSection
        switch value(after: "--showcase")?.lowercased() {
        case "avatars": showcase = .avatars
        case "design", "design-system": showcase = .designSystem
        case "health", "core": showcase = .coreHealth
        default: showcase = .none
        }

        let rawRoute = value(after: "--route") ?? ""
        let wave2Destination: Wave2DebugDestination
        switch rawRoute.lowercased() {
        case "connect": wave2Destination = .connect
        case "connect:pin": wave2Destination = .connectPin
        case "connect:manual": wave2Destination = .connectManual
        case "connect:direct": wave2Destination = .connectDirect
        case "connect:relay-code": wave2Destination = .connectRelayCode
        case "host-switcher": wave2Destination = .hostSwitcher
        case "more:connection": wave2Destination = .moreConnection
        case "more:settings": wave2Destination = .moreSettings
        case "lock": wave2Destination = .lockOverlay
        case "pair-confirm": wave2Destination = .pairConfirm
        default: wave2Destination = .none
        }

        let wave3Destination: Wave3DebugDestination
        let routeParts = rawRoute.split(separator: ":").map(String.init)
        switch routeParts.first?.lowercased() {
        case "bot" where routeParts.count >= 2:
            wave3Destination = .botProfile(routeParts.dropFirst().joined(separator: ":"))
        case "rooms":
            switch routeParts.dropFirst().first?.lowercased() {
            case "create": wave3Destination = .roomsCreate
            case "organize": wave3Destination = .roomsOrganize
            case "search": wave3Destination = .roomsSearch(routeParts.dropFirst(2).joined(separator: ":"))
            default: wave3Destination = .none
            }
        case "chat":
            let roomId = routeParts.count >= 2 ? routeParts[1] : "room_acme"
            if routeParts.count >= 4 && routeParts[2].lowercased() == "focus" {
                wave3Destination = .chat(roomId: roomId, focusMessageId: routeParts[3])
            } else if routeParts.count >= 3 && routeParts[2].lowercased() == "lightbox" {
                wave3Destination = .chatLightbox(roomId: roomId)
            } else if routeParts.count >= 4 && routeParts[2].lowercased() == "actions" {
                wave3Destination = .chatActions(roomId: roomId, messageId: routeParts[3])
            } else if routeParts.count >= 4 && routeParts[2].lowercased() == "routine" {
                wave3Destination = .chatRoutine(roomId: roomId, messageId: routeParts[3])
            } else if routeParts.count >= 3 && routeParts[2].lowercased() == "inspector" {
                wave3Destination = .chatInspector(roomId: roomId)
            } else if routeParts.count >= 3 && routeParts[2].lowercased() == "scrolled" {
                wave3Destination = .chatScrolledUp(roomId: roomId)
            } else {
                wave3Destination = .chat(roomId: roomId, focusMessageId: nil)
            }
        default:
            wave3Destination = .none
        }

        let wave4Destination: Wave4DebugDestination
        switch rawRoute.lowercased() {
        case "decisions:weekly-draft": wave4Destination = .weeklyDraft
        case "decisions:weekly-draft-edited": wave4Destination = .weeklyDraftEdited
        case "decisions:unknown-outcome": wave4Destination = .unknownOutcome
        case "decisions:gallery": wave4Destination = .gallery
        case "decisions:receipts": wave4Destination = .receipts
        case "decisions:narrow": wave4Destination = .narrowActionStack
        default: wave4Destination = .none
        }

        let wave5Destination: Wave5DebugDestination
        switch rawRoute.lowercased() {
        case "live:overview": wave5Destination = .overview
        case "live:overview-filtered": wave5Destination = .overviewFiltered
        case "live:needs-you": wave5Destination = .needsYou
        case "live:runs": wave5Destination = .runs
        case "live:run-watch-recovery": wave5Destination = .runWatchRecovery
        case "live:agents": wave5Destination = .agents
        case "live:agents-avatar": wave5Destination = .agentsAvatar
        case "live:compute": wave5Destination = .compute
        case "live:compute-models": wave5Destination = .computeModels
        case "live:compute-checkup": wave5Destination = .computeCheckup
        case "live:offline": wave5Destination = .offline
        default:
            if routeParts.first?.lowercased() == "live",
               routeParts.count >= 3,
               routeParts[1].lowercased() == "run-watch"
            {
                wave5Destination = .runWatch(runId: routeParts[2])
            } else {
                wave5Destination = .none
            }
        }

        let wave6Destination: Wave6DebugDestination
        switch rawRoute.lowercased() {
        case "work:issues": wave6Destination = .workIssues
        case "work:issue-detail": wave6Destination = .workIssueDetail(issueId: nil)
        case "work:routines": wave6Destination = .workRoutines
        case "work:routine-editor": wave6Destination = .workRoutineEditor
        case "work:routine-detail": wave6Destination = .workRoutineDetail(routineId: nil)
        case "work:pocket": wave6Destination = .workPocket
        case "helpers": wave6Destination = .helpers
        case "helpers:detail": wave6Destination = .helperDetail(helperId: nil)
        case "helpers:archived": wave6Destination = .helpersArchived
        case "helpers:create": wave6Destination = .helpersCreate
        default:
            if routeParts.first?.lowercased() == "work", routeParts.count >= 3 {
                switch routeParts[1].lowercased() {
                case "issue-detail":
                    wave6Destination = .workIssueDetail(issueId: routeParts[2])
                case "routine-detail":
                    wave6Destination = .workRoutineDetail(routineId: routeParts[2])
                default:
                    wave6Destination = .none
                }
            } else if routeParts.first?.lowercased() == "helpers",
                      routeParts.count >= 3,
                      routeParts[1].lowercased() == "detail"
            {
                wave6Destination = .helperDetail(helperId: routeParts[2])
            } else if routeParts.first?.lowercased() == "chat",
                      routeParts.count >= 4,
                      routeParts[2].lowercased() == "routine-full"
            {
                wave6Destination = .chatRoutineFull(roomId: routeParts[1], messageId: routeParts[3])
            } else {
                wave6Destination = .none
            }
        }

        let wave7Destination: Wave7DebugDestination
        switch rawRoute.lowercased() {
        case "library:docs": wave7Destination = .libraryDocs
        case "library:recent": wave7Destination = .libraryDocsRecent
        case "library:new-note": wave7Destination = .libraryDocsCreateNote
        case "library:reader": wave7Destination = .libraryReader(docId: nil)
        case "library:reader-edit": wave7Destination = .libraryReaderEdit(docId: nil)
        case "library:wiki": wave7Destination = .libraryWiki
        case "library:memory": wave7Destination = .libraryMemory
        case "search": wave7Destination = .search(query: "")
        case "terminals": wave7Destination = .terminals
        case "terminals:detail": wave7Destination = .terminalDetail(address: nil, conversation: false)
        case "terminals:conversation": wave7Destination = .terminalDetail(address: nil, conversation: true)
        case "terminals:offline": wave7Destination = .terminalOffline
        case "workspace": wave7Destination = .workspace
        case "workspace:diff": wave7Destination = .workspaceGitDiff
        default:
            if routeParts.first?.lowercased() == "search", routeParts.count >= 2 {
                wave7Destination = .search(query: routeParts.dropFirst().joined(separator: ":"))
            } else if routeParts.first?.lowercased() == "library", routeParts.count >= 3 {
                switch routeParts[1].lowercased() {
                case "reader":
                    wave7Destination = .libraryReader(docId: routeParts[2])
                case "reader-edit":
                    wave7Destination = .libraryReaderEdit(docId: routeParts[2])
                default:
                    wave7Destination = .none
                }
            } else if routeParts.first?.lowercased() == "terminals", routeParts.count >= 3 {
                switch routeParts[1].lowercased() {
                case "detail":
                    wave7Destination = .terminalDetail(address: routeParts.dropFirst(2).joined(separator: ":"), conversation: false)
                case "conversation":
                    wave7Destination = .terminalDetail(address: routeParts.dropFirst(2).joined(separator: ":"), conversation: true)
                default:
                    wave7Destination = .none
                }
            } else {
                wave7Destination = .none
            }
        }

        let wave8Destination: Wave8DebugDestination
        switch rawRoute.lowercased() {
        case "voice": wave8Destination = .voice(roomId: nil)
        case "voice:minimized": wave8Destination = .voiceMinimized(roomId: nil)
        case "quicktalk": wave8Destination = .quickTalk
        case "quicktalk:answered": wave8Destination = .quickTalkAnswered
        case "briefing": wave8Destination = .briefing
        case "briefing:playing": wave8Destination = .briefingPlaying
        case "world_radio", "world-radio", "radio": wave8Destination = .worldRadio
        case "world_radio:ambient", "radio:ambient": wave8Destination = .worldRadioAmbient
        case "world_radio:mini", "radio:mini": wave8Destination = .worldRadioMiniBar
        case "pinned_cards", "pinned-cards", "pinned": wave8Destination = .pinnedCards
        case "pinned_cards:edit", "pinned:edit": wave8Destination = .pinnedCardEdit
        default:
            if routeParts.first?.lowercased() == "voice", routeParts.count >= 2 {
                if routeParts[1].lowercased() == "minimized" {
                    wave8Destination = .voiceMinimized(roomId: routeParts.count >= 3 ? routeParts[2] : nil)
                } else {
                    wave8Destination = .voice(roomId: routeParts[1])
                }
            } else {
                wave8Destination = .none
            }
        }

        let wave9Destination: Wave9DebugDestination
        switch rawRoute.lowercased() {
        case "settings:licenses": wave9Destination = .settingsLicenses
        case "settings:share": wave9Destination = .settingsShareIntake
        case "settings:companion": wave9Destination = .settingsDetail(.companion)
        case "settings:rules": wave9Destination = .settingsDetail(.rules)
        case "settings:profile": wave9Destination = .settingsDetail(.profile)
        case "settings:integrations": wave9Destination = .settingsDetail(.integrations)
        case "settings:edge": wave9Destination = .settingsDetail(.edgeAI)
        case "settings:privacy": wave9Destination = .settingsDetail(.privacyRouter)
        case "settings:push": wave9Destination = .settingsDetail(.pushNotifications)
        case "settings:labs": wave9Destination = .settingsDetail(.labs)
        case "settings:extensions", "settings:ios": wave9Destination = .settingsDetail(.iosExtensions)
        default:
            if routeParts.first?.lowercased() == "settings",
               routeParts.count >= 3,
               routeParts[1].lowercased() == "search"
            {
                wave9Destination = .moreSettingsSearch(routeParts.dropFirst(2).joined(separator: ":"))
            } else {
                wave9Destination = .none
            }
        }

        return LaunchConfiguration(
            demoMode: demoMode,
            initialTheme: theme,
            initialLanguage: language,
            initialTab: tab,
            initialMode: mode,
            showcase: showcase,
            wave2Destination: wave2Destination,
            wave3Destination: wave3Destination,
            wave4Destination: wave4Destination,
            wave5Destination: wave5Destination,
            wave6Destination: wave6Destination,
            wave7Destination: wave7Destination,
            wave8Destination: wave8Destination,
            wave9Destination: wave9Destination,
            initialDraft: value(after: "--draft"),
            simulateOffline: arguments.contains("--offline") || wave5Destination == .offline || wave7Destination == .terminalOffline,
            simulateMultiHost: arguments.contains("--multi-host-demo"),
            startBiometricLocked: arguments.contains("--biometric-locked") || wave2Destination == .lockOverlay,
            disablePublicRadioDirectory: arguments.contains("--byo-radio-only"),
            autoplayDemo: arguments.contains("--autoplay-demo"),
            autoplayWave2: arguments.contains("--autoplay-wave2"),
            autoplayWave3: arguments.contains("--autoplay-wave3"),
            autoplayWave4: arguments.contains("--autoplay-wave4"),
            autoplayWave5: arguments.contains("--autoplay-wave5"),
            autoplayWave6: arguments.contains("--autoplay-wave6"),
            autoplayWave7: arguments.contains("--autoplay-wave7"),
            autoplayWave8: arguments.contains("--autoplay-wave8"),
            autoplayWave9: arguments.contains("--autoplay-wave9")
        )
    }
}
