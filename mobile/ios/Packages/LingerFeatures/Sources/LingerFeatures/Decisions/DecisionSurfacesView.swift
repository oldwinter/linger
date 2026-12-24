import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI
import WebKit

public struct HtmlPreviewTarget: Identifiable, Equatable, Sendable {
    public let id = UUID()
    public let title: String
    public let html: String

    public init(title: String, html: String) {
        self.title = title
        self.html = html
    }
}

/// Renders inline decision surfaces embedded inside a chat message:
/// - Native collapsible Jury Verdict cards extracted safely from `html_fragment`
/// - Sandboxed HTML fragment preview cards (JS disabled, external requests blocked)
/// - Mail Canvas draft cards (`mail_canvas` segments & `.mail.md` attachments)
public struct MessageDecisionSurfacesView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let message: MessageDTO
    public let onOpenMailCanvas: (String) -> Void
    public let onOpenHtmlPreview: (HtmlPreviewTarget) -> Void

    public init(
        message: MessageDTO,
        onOpenMailCanvas: @escaping (String) -> Void,
        onOpenHtmlPreview: @escaping (HtmlPreviewTarget) -> Void
    ) {
        self.message = message
        self.onOpenMailCanvas = onOpenMailCanvas
        self.onOpenHtmlPreview = onOpenHtmlPreview
    }

    private var mailAttachments: [MailCanvasInlineRef] {
        message.attachments.compactMap { MailCanvasDetector.fromAttachment($0) }
    }

    public var hasSurfaces: Bool {
        if !mailAttachments.isEmpty { return true }
        return message.segments.contains { seg in
            (seg.type == "html_fragment" && !(seg.html?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true))
                || seg.type.lowercased() == "mail_canvas"
        }
    }

    public var body: some View {
        if hasSurfaces {
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(message.segments.enumerated()), id: \.offset) { idx, seg in
                    if seg.type == "html_fragment", let html = seg.html, !html.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        if let verdict = extractJuryVerdictCardFromHtml(html) {
                            JuryVerdictCardView(card: verdict)
                        } else {
                            let title = seg.content.trimmingCharacters(in: .whitespacesAndNewlines)
                            let resolvedTitle = title.isEmpty
                                ? TownL10n.string("decisions_html_widget_title", language: language)
                                : title
                            HtmlFragmentInlineCard(title: resolvedTitle) {
                                onOpenHtmlPreview(HtmlPreviewTarget(title: resolvedTitle, html: html))
                            }
                        }
                    } else if let mailRef = MailCanvasDetector.fromSegment(seg) {
                        MailCanvasInlineCard(ref: mailRef) {
                            onOpenMailCanvas(mailRef.documentId)
                        }
                    }
                }
                ForEach(mailAttachments) { ref in
                    MailCanvasInlineCard(ref: ref) {
                        onOpenMailCanvas(ref.documentId)
                    }
                }
            }
        }
    }
}

// MARK: - Mail Canvas Card & Sheet

public struct MailCanvasInlineCard: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let ref: MailCanvasInlineRef
    public let onOpen: () -> Void

    public init(ref: MailCanvasInlineRef, onOpen: @escaping () -> Void) {
        self.ref = ref
        self.onOpen = onOpen
    }

    public var body: some View {
        Button(action: onOpen) {
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(colors.muted)
                    .frame(width: 32, height: 32)
                    .overlay(TownIcon(.townCompose, size: 16, tint: colors.ink))
                VStack(alignment: .leading, spacing: 2) {
                    Text(ref.title.isEmpty ? TownL10n.string("decisions_mail_draft_fallback", language: language) : ref.title)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(ref.subtitle.isEmpty ? TownL10n.string("decisions_mail_canvas_title", language: language) : ref.subtitle)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(TownL10n.string("decisions_mail_open_btn", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
        }
        .buttonStyle(.plain)
    }
}

public struct MailCanvasReviewSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let documentId: String
    public let mail: MailCanvasStateDTO?
    public let loading: Bool
    public let busy: Bool
    public let error: String?
    public let onRetry: () -> Void
    public let onSend: () -> Void
    public let onDecline: () -> Void
    public let onDismiss: () -> Void

    @State private var sendArmedKey: String?

    public init(
        documentId: String,
        mail: MailCanvasStateDTO?,
        loading: Bool,
        busy: Bool,
        error: String?,
        onRetry: @escaping () -> Void,
        onSend: @escaping () -> Void,
        onDecline: @escaping () -> Void,
        onDismiss: @escaping () -> Void
    ) {
        self.documentId = documentId
        self.mail = mail
        self.loading = loading
        self.busy = busy
        self.error = error
        self.onRetry = onRetry
        self.onSend = onSend
        self.onDecline = onDecline
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if let error, !error.isEmpty {
                        DecisionAlertBanner(text: error, isDanger: true)
                        if mail == nil && !loading {
                            TownSecondaryButton(
                                label: TownL10n.string("decisions_mail_retry", language: language),
                                action: onRetry
                            )
                        }
                    }

                    if loading && mail == nil {
                        HStack {
                            Spacer()
                            ProgressView().tint(colors.ink)
                            Spacer()
                        }
                        .frame(height: 120)
                    } else if let mail {
                        mailContent(mail)
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("decisions_mail_canvas_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(colors.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
        .onChange(of: documentId) { _, _ in
            sendArmedKey = nil
        }
    }

    private func mailContent(_ mail: MailCanvasStateDTO) -> some View {
        let confirmKey = "\(documentId)\u{0000}\(mail.sourceDigest)\u{0000}\(mail.status)"
        let armed = sendArmedKey == confirmKey && !busy && mail.canSendOrDecline && !mail.isSending
        let (statusKey, statusDot): (String, Color) = {
            switch mail.status.lowercased() {
            case "sent": return ("decisions_mail_status_sent", colors.successDot)
            case "declined": return ("decisions_mail_status_declined", colors.dangerDot)
            case "failed": return ("decisions_mail_status_failed", colors.dangerDot)
            case "sending": return ("decisions_mail_status_sending", colors.warn)
            default: return ("decisions_mail_status_draft", colors.infoDot)
            }
        }()

        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(mail.target.isEmpty ? TownL10n.string("decisions_mail_draft_fallback", language: language) : mail.target)
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer()
                TownBadge(label: TownL10n.string(statusKey, language: language), dotColor: statusDot)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text(mail.subject.isEmpty ? TownL10n.string("decisions_mail_draft_fallback", language: language) : mail.subject)
                    .font(TownTypography.cardTitle)
                    .foregroundStyle(colors.ink)
                if !mail.to.isEmpty {
                    Text(TownL10n.format("decisions_mail_to", language: language, mail.to))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                if !mail.cc.isEmpty {
                    Text(TownL10n.format("decisions_mail_cc", language: language, mail.cc))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
                if !mail.bcc.isEmpty {
                    Text(TownL10n.format("decisions_email_bcc", language: language, mail.bcc))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkMuted)
                }
            }

            if !mail.body.isEmpty {
                Text(mail.body)
                    .font(TownTypography.body)
                    .foregroundStyle(colors.ink)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(RoundedRectangle(cornerRadius: 12, style: .continuous).fill(colors.surface))
            }

            if let err = mail.error, !err.isEmpty {
                DecisionAlertBanner(text: err, isDanger: true)
            }

            if !mail.sourceDigest.isEmpty {
                Text(TownL10n.format("decisions_mail_digest", language: language, formatShortPayloadDigest(mail.sourceDigest)))
                    .font(TownTypography.code)
                    .foregroundStyle(colors.inkSubtle)
            }

            if mail.canSendOrDecline {
                if armed {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(
                            mail.to.isEmpty
                                ? TownL10n.string("decisions_mail_send_confirm_generic", language: language)
                                : TownL10n.format("decisions_mail_send_confirm_to", language: language, mail.to)
                        )
                        .font(TownTypography.meta.weight(.semibold))
                        .foregroundStyle(colors.ink)

                        TownAdaptiveActionBar {
                            TownSecondaryButton(
                                label: TownL10n.string("decisions_cancel", language: language),
                                enabled: !busy
                            ) {
                                sendArmedKey = nil
                            }
                        } primary: {
                            TownPrimaryButton(
                                label: TownL10n.string("decisions_mail_confirm_send", language: language),
                                loading: busy,
                                enabled: !busy
                            ) {
                                sendArmedKey = nil
                                onSend()
                            }
                        }
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .fill(colors.warnSoft)
                            .overlay(
                                RoundedRectangle(cornerRadius: 12, style: .continuous)
                                    .stroke(colors.warn.opacity(0.42), lineWidth: 1)
                            )
                    )
                } else {
                    let sendKey = (busy || mail.isSending)
                        ? "decisions_mail_sending"
                        : (mail.isSentOrFailed ? "decisions_mail_send_again" : "decisions_mail_send")
                    TownAdaptiveActionBar {
                        TownSecondaryButton(
                            label: TownL10n.string("decisions_mail_dont_send", language: language),
                            enabled: !busy && !mail.isSending,
                            action: onDecline
                        )
                    } primary: {
                        TownPrimaryButton(
                            label: TownL10n.string(sendKey, language: language),
                            loading: busy || mail.isSending,
                            enabled: !busy && !mail.isSending
                        ) {
                            sendArmedKey = confirmKey
                        }
                    }
                }
            }
        }
    }
}

// MARK: - Sandboxed HTML Fragment Card & JS-Disabled WKWebView Sheet

public struct HtmlFragmentInlineCard: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let title: String
    public let onPreview: () -> Void

    public init(title: String, onPreview: @escaping () -> Void) {
        self.title = title
        self.onPreview = onPreview
    }

    public var body: some View {
        Button(action: onPreview) {
            HStack(spacing: 10) {
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(colors.muted)
                    .frame(width: 32, height: 32)
                    .overlay(TownIcon(.townGlobe, size: 16, tint: colors.inkMuted))
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(TownTypography.rowTitle)
                        .foregroundStyle(colors.ink)
                        .lineLimit(1)
                    Text(TownL10n.string("decisions_html_widget_subtitle", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .lineLimit(1)
                }
                Spacer(minLength: 4)
                Text(TownL10n.string("decisions_html_preview_btn", language: language))
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                            .fill(colors.muted)
                            .overlay(
                                RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                    .stroke(colors.borderHairline, lineWidth: 0.75)
                            )
                    )
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 10)
            .background(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .fill(colors.surface)
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
            )
        }
        .buttonStyle(.plain)
    }
}

public struct SandboxedHTMLPreviewSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let target: HtmlPreviewTarget
    public let onDismiss: () -> Void

    public init(target: HtmlPreviewTarget, onDismiss: @escaping () -> Void) {
        self.target = target
        self.onDismiss = onDismiss
    }

    public var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 10) {
                Text(TownL10n.string("decisions_html_sandbox_notice", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .padding(.horizontal, 16)
                    .padding(.top, 8)

                SandboxedWKWebView(html: target.html, isDark: colors.isDark)
                    .clipShape(RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .stroke(colors.borderHairline, lineWidth: 0.75)
                    )
                    .padding(.horizontal, 16)
                    .padding(.bottom, 16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(target.title.isEmpty ? TownL10n.string("decisions_html_preview_title", language: language) : target.title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(TownL10n.string("common_close", language: language), action: onDismiss)
                        .foregroundStyle(colors.ink)
                }
            }
        }
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }
}

private struct SandboxedWKWebView: UIViewRepresentable {
    let html: String
    let isDark: Bool

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.defaultWebpagePreferences.allowsContentJavaScript = false
        config.websiteDataStore = .nonPersistent()
        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = isDark ? UIColor(red: 0.10, green: 0.11, blue: 0.13, alpha: 1) : .white
        loadContent(into: webView)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        if context.coordinator.lastLoadedHtml != html || context.coordinator.lastDark != isDark {
            context.coordinator.lastLoadedHtml = html
            context.coordinator.lastDark = isDark
            loadContent(into: webView)
        }
    }

    private func loadContent(into webView: WKWebView) {
        let csp = #"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline';">"#
        let darkCss = isDark
            ? "<style>:where(html,body){color-scheme:dark;background-color:#1A1D21;color:#F5F5F7;font-family:-apple-system,sans-serif;}</style>"
            : "<style>:where(html,body){color-scheme:light;background-color:#FFFFFF;color:#1A1A16;font-family:-apple-system,sans-serif;}</style>"
        let wrapped = csp + darkCss + html
        webView.loadHTMLString(wrapped, baseURL: URL(string: "about:blank"))
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var lastLoadedHtml: String = ""
        var lastDark: Bool = false

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor (WKNavigationActionPolicy) -> Void
        ) {
            let urlStr = navigationAction.request.url?.absoluteString
            if HtmlFragmentSandboxPolicy.allowNavigation(urlStr) {
                decisionHandler(.allow)
            } else {
                decisionHandler(.cancel)
            }
        }
    }
}

// MARK: - Native Collapsible Jury Verdict Card

public struct JuryVerdictCardView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    public let card: JuryVerdictCardDTO
    @State private var expanded: Bool

    public init(card: JuryVerdictCardDTO) {
        self.card = card
        self._expanded = State(initialValue: !card.detailsCollapsedByDefault)
    }

    private var verdictStyle: (key: String, dot: Color) {
        switch card.verdictLabel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "consensus": return ("decisions_jury_verdict_consensus", colors.successDot)
        case "split": return ("decisions_jury_verdict_split", colors.dangerDot)
        default: return ("decisions_jury_verdict_caution", colors.warn)
        }
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                TownBadge(label: TownL10n.string(verdictStyle.key, language: language), dotColor: verdictStyle.dot)
                Spacer(minLength: 4)
                Text(
                    TownL10n.format(
                        "decisions_jury_tally_summary",
                        language: language,
                        Int64(card.tallies.support),
                        Int64(card.tallies.caution),
                        Int64(card.tallies.oppose),
                        Int64(card.tallies.abstain),
                        Int64(card.totalTokens)
                    )
                )
                .font(TownTypography.badge)
                .monospacedDigit()
                .foregroundStyle(colors.inkMuted)
                .lineLimit(1)
            }

            Text(card.topic)
                .font(TownTypography.cardTitle)
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)

            if !card.summary.isEmpty {
                Text(card.summary)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkMuted)
                    .fixedSize(horizontal: false, vertical: true)
            }

            if let redacted = card.airlockRedactedCount, redacted > 0 {
                TownBadge(
                    label: TownL10n.format("decisions_jury_airlock_redacted_badge", language: language, Int64(redacted)),
                    dotColor: colors.successDot
                )
            }

            TownFlowLayout(spacing: 6, lineSpacing: 6) {
                ForEach(card.jurors) { juror in
                    HStack(spacing: 5) {
                        Circle().fill(lampColor(juror.light)).frame(width: 7, height: 7)
                        Text(juror.name)
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.ink)
                        Text(stanceLabel(juror.stance))
                            .font(.system(size: 10.5))
                            .foregroundStyle(colors.inkMuted)
                    }
                    .padding(.horizontal, 9)
                    .padding(.vertical, 5)
                    .background(
                        Capsule()
                            .fill(colors.muted)
                            .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                    )
                }
            }

            Button {
                withAnimation(.easeInOut(duration: 0.18)) {
                    expanded.toggle()
                }
            } label: {
                HStack {
                    Text(
                        TownL10n.format(
                            expanded ? "decisions_jury_collapse_details" : "decisions_jury_expand_details",
                            language: language,
                            Int64(card.roundsCompleted)
                        )
                    )
                    .font(TownTypography.badge.weight(.semibold))
                    .foregroundStyle(colors.ink)
                    Spacer()
                    TownIcon(expanded ? .townChevronUp : .townChevronDown, size: 13, tint: colors.inkMuted)
                }
                .padding(.horizontal, 10)
                .frame(minHeight: TownSpacing.touchTarget)
                .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(colors.muted))
            }
            .buttonStyle(.plain)

            if expanded {
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(card.jurors) { juror in
                        VStack(alignment: .leading, spacing: 3) {
                            HStack {
                                Circle().fill(lampColor(juror.light)).frame(width: 7, height: 7)
                                Text(juror.name)
                                    .font(TownTypography.meta.weight(.semibold))
                                    .foregroundStyle(colors.ink)
                                Spacer()
                                Text("\(juror.latencyMs)ms")
                                    .font(.system(size: 10.5))
                                    .monospacedDigit()
                                    .foregroundStyle(colors.inkSubtle)
                            }
                            if !juror.headline.isEmpty {
                                Text(juror.headline)
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                        .padding(9)
                        .background(RoundedRectangle(cornerRadius: 10, style: .continuous).fill(colors.muted))
                    }

                    if !card.consensus.isEmpty {
                        Text(TownL10n.string("decisions_jury_section_consensus", language: language))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.successText)
                        ForEach(card.consensus, id: \.self) { item in
                            Text("• \(item)")
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.ink)
                        }
                    }

                    if !card.recommendedNextSteps.isEmpty {
                        Text(TownL10n.string("decisions_jury_section_next_steps", language: language))
                            .font(TownTypography.badge.weight(.semibold))
                            .foregroundStyle(colors.inkMuted)
                        ForEach(Array(card.recommendedNextSteps.enumerated()), id: \.offset) { idx, step in
                            Text("\(idx + 1). \(step)")
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.ink)
                        }
                    }
                }
            }
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.surface)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    private func lampColor(_ light: String) -> Color {
        switch light.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "green": return colors.successDot
        case "amber": return colors.warn
        case "red": return colors.dangerDot
        default: return colors.inkMuted
        }
    }

    private func stanceLabel(_ stance: String) -> String {
        switch stance.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "support": return TownL10n.string("decisions_jury_stance_support", language: language)
        case "caution": return TownL10n.string("decisions_jury_stance_caution", language: language)
        case "oppose": return TownL10n.string("decisions_jury_stance_oppose", language: language)
        default: return TownL10n.string("decisions_jury_stance_abstain", language: language)
        }
    }
}
