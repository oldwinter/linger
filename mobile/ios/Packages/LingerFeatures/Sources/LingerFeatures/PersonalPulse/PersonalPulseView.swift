import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Personal Pulse v2 "Today's Brief" SwiftUI screen (strict parity with Android `PersonalPulseScreen.kt`):
/// - At-a-Glance header with time-of-day slot, focus prompt badge, highlights, and quick actions
/// - Moments feed with 1-tap feedback (Got it, Snooze 8h, Save to Pocket Notes, Less like this + Undo)
/// - Quick Idea Capture sheet & Brief Preferences sheet (focus prompt, nightly schedule, quieted topics unmute)
/// - Calm Loading, Empty, Offline, and fail-closed localized Error states
public struct PersonalPulseView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var showQuickIdeaSheet = false
    @State private var showPreferencesSheet = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: PersonalPulseController { store.personalPulseController }

    private var mutationsDisabled: Bool {
        !store.core.demoMode && (!store.effectiveOnline || ctrl.offline)
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            categoryFilterStrip
            TownHairline()

            if let banner = ctrl.undoBanner {
                undoBannerView(banner)
                    .padding(.horizontal, 16)
                    .padding(.top, 10)
            }

            if let err = ctrl.errorMessage, !err.isEmpty {
                TownNoticeBanner(
                    message: err,
                    isError: true,
                    onDismiss: { ctrl.errorMessage = nil }
                )
                .padding(.horizontal, 16)
                .padding(.top, 10)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if ctrl.loading && ctrl.edition == nil {
                        loadingStateCard
                    } else if mutationsDisabled && ctrl.edition == nil {
                        offlineStateCard
                    } else {
                        if let edition = ctrl.edition {
                            atAGlanceCard(edition)
                            if edition.generating {
                                TownNoticeBanner(
                                    message: TownL10n.string("pulse_generating_banner", language: language),
                                    isError: false
                                )
                            }
                        }

                        Text(TownL10n.string("pulse_stream_title", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.top, 4)
                            .accessibilityAddTraits(.isHeader)

                        let moments = ctrl.edition?.moments ?? []
                        if moments.isEmpty {
                            emptyStateCard
                        } else {
                            ForEach(moments) { item in
                                momentCard(item, fromOverflow: false)
                            }
                        }

                        let overflow = ctrl.edition?.overflowMoments ?? []
                        if !overflow.isEmpty {
                            overflowSection(overflow)
                        }
                    }

                    Spacer(minLength: 28)
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
            }
            .refreshable {
                await ctrl.loadBrief(refresh: true)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task {
            if !ctrl.loaded && !ctrl.loading {
                await ctrl.loadBrief(refresh: false)
            }
        }
        .sheet(isPresented: $showQuickIdeaSheet) {
            PersonalPulseQuickIdeaSheet(
                controller: ctrl,
                offline: mutationsDisabled,
                onDismiss: { showQuickIdeaSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(isPresented: $showPreferencesSheet) {
            PersonalPulsePreferencesSheet(
                controller: ctrl,
                offline: mutationsDisabled,
                onDismiss: { showPreferencesSheet = false }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
    }

    // MARK: - Header & Filters

    private var headerBar: some View {
        let slotKey = PersonalPulseValidation.slotTitleKey(for: ctrl.edition?.editionSlot)
        return HStack(spacing: 4) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("pulse_back_a11y", language: language)
            ) {
                store.popMoreNavigation()
            }

            VStack(alignment: .leading, spacing: 1) {
                Text(TownL10n.string("pulse_title", language: language))
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)
                Text(TownL10n.string(slotKey, language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)
                    .lineLimit(1)
            }

            Spacer(minLength: 4)

            TownCompactIconButton(
                icon: .townPlus,
                accessibilityLabel: TownL10n.string("pulse_quick_idea_a11y", language: language)
            ) {
                ctrl.ideaErrorMessage = nil
                showQuickIdeaSheet = true
            }

            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("pulse_refresh_a11y", language: language)
            ) {
                Task { await ctrl.loadBrief(refresh: true) }
            }

            TownCompactIconButton(
                icon: .townSettings,
                accessibilityLabel: TownL10n.string("pulse_preferences_a11y", language: language)
            ) {
                ctrl.prefsErrorMessage = nil
                showPreferencesSheet = true
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(colors.canvasFlush)
    }

    private var categoryFilterStrip: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                ForEach(PersonalPulseCategoryFilter.allCases) { filter in
                    let selected = ctrl.category == filter
                    Button {
                        Task { await ctrl.selectCategory(filter) }
                    } label: {
                        Text(TownL10n.string(filter.titleKey, language: language))
                            .font(TownTypography.badge.weight(selected ? .semibold : .medium))
                            .foregroundStyle(selected ? colors.onPrimary : colors.inkSecondary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 8)
                            .frame(minHeight: TownSpacing.touchTarget)
                            .background(
                                Capsule()
                                    .fill(selected ? colors.ink : colors.muted)
                                    .frame(height: 32)
                            )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 4)
        }
        .background(colors.canvasFlush)
    }

    // MARK: - Undo Banner

    private func undoBannerView(_ banner: PersonalPulseUndoBanner) -> some View {
        HStack(spacing: 10) {
            TownIcon(.townInfo, size: 15, tint: colors.inkSecondary)
            Text(TownL10n.string(banner.messageKey, language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 4)
            TownCompactButton(
                label: TownL10n.string("pulse_action_undo", language: language),
                primary: true,
                loading: ctrl.undoing
            ) {
                Task { await ctrl.undoLastFeedback() }
            }
            TownCompactIconButton(
                icon: .townClose,
                accessibilityLabel: TownL10n.string("common_dismiss", language: language),
                tint: colors.inkMuted,
                iconSize: 14
            ) {
                ctrl.undoBanner = nil
            }
        }
        .padding(.leading, 12)
        .padding(.trailing, 4)
        .padding(.vertical, 6)
        .background(
            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                .fill(colors.muted)
                .overlay(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .stroke(colors.borderHairline, lineWidth: 0.75)
                )
        )
    }

    // MARK: - At-a-Glance Card

    private func atAGlanceCard(_ edition: PersonalMomentsEditionResponseDTO) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 6) {
                TownIcon(.graphiteSun, size: 16, tint: colors.ink)
                Text(TownL10n.string("pulse_at_a_glance", language: language))
                    .font(TownTypography.eyebrow)
                    .foregroundStyle(colors.inkMuted)
                Spacer(minLength: 4)
                if let curation = ctrl.curation {
                    let scheduleLabel = curation.autoNightlyEnabled
                        ? TownL10n.format(
                            "pulse_prefs_schedule_auto",
                            language: language,
                            PersonalPulseValidation.formatMorningHour(curation.localMorningHour)
                        )
                        : TownL10n.string("pulse_prefs_schedule_manual", language: language)
                    TownBadge(
                        label: scheduleLabel,
                        dotColor: curation.autoNightlyEnabled ? colors.successDot : colors.inkSubtle
                    )
                }
            }

            let headline = edition.headline.trimmingCharacters(in: .whitespacesAndNewlines)
            Text(headline.isEmpty ? TownL10n.string("pulse_subtitle", language: language) : headline)
                .font(TownTypography.cardTitle)
                .foregroundStyle(colors.ink)

            if !edition.summaryNarration.isEmpty {
                Text(edition.summaryNarration)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
            }

            if !edition.highlights.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    ForEach(Array(edition.highlights.prefix(3).enumerated()), id: \.offset) { _, takeaway in
                        HStack(alignment: .top, spacing: 8) {
                            Circle()
                                .fill(colors.inkMuted)
                                .frame(width: 5, height: 5)
                                .padding(.top, 6)
                            Text(takeaway)
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.ink)
                        }
                    }
                }
            }

            if let curation = ctrl.curation {
                let focus = curation.focusPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
                if !focus.isEmpty || !curation.mutedTopics.isEmpty {
                    HStack(spacing: 8) {
                        if !focus.isEmpty {
                            TownBadge(
                                label: TownL10n.format("pulse_focus_badge", language: language, String(focus.prefix(40))),
                                dotColor: colors.infoDot
                            )
                        }
                        if !curation.mutedTopics.isEmpty {
                            TownBadge(
                                label: TownL10n.format("pulse_quieted_count", language: language, Int64(curation.mutedTopics.count))
                            )
                        }
                    }
                }
            }

            TownHairline()

            HStack(spacing: 8) {
                TownCompactButton(
                    label: TownL10n.string("pulse_idea_cta", language: language),
                    leadingIcon: .townPlus,
                    primary: true,
                    enabled: !mutationsDisabled,
                    fillWidth: true
                ) {
                    ctrl.ideaErrorMessage = nil
                    showQuickIdeaSheet = true
                }

                TownCompactButton(
                    label: TownL10n.string("pulse_prefs_title", language: language),
                    leadingIcon: .townSettings,
                    fillWidth: true
                ) {
                    ctrl.prefsErrorMessage = nil
                    showPreferencesSheet = true
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    // MARK: - Moment Card

    private func momentCard(_ item: PersonalMomentItemDTO, fromOverflow: Bool) -> some View {
        let pending = ctrl.pendingFeedbackKeys.contains(item.key)
        let acknowledged = ctrl.acknowledgedKeys.contains(item.key)
        let savedPocket = ctrl.savedPocketKeys.contains(item.key)
        let actionsEnabled = !pending && !mutationsDisabled
        let timeLabel = TownTimestampFormatter.formatCompact(
            item.timestamp,
            justNowLabel: TownL10n.string("common_just_now", language: language)
        )

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                if item.isNew {
                    TownBadge(
                        label: TownL10n.string("pulse_new_badge", language: language),
                        dotColor: colors.infoDot
                    )
                }
                if !item.sourceLabel.isEmpty {
                    TownBadge(label: item.sourceLabel)
                }
                Spacer(minLength: 4)
                if !timeLabel.isEmpty {
                    Text(timeLabel)
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                }
            }

            Text(item.title)
                .font(TownTypography.rowTitle.weight(.semibold))
                .foregroundStyle(colors.ink)

            if !item.summary.isEmpty {
                Text(item.summary)
                    .font(TownTypography.meta)
                    .foregroundStyle(colors.inkSecondary)
            }

            TownHairline()

            let gridCols = [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]
            LazyVGrid(columns: gridCols, spacing: 6) {
                TownCompactButton(
                    label: TownL10n.string("pulse_action_got_it", language: language),
                    leadingIcon: .townCheck,
                    primary: acknowledged,
                    enabled: actionsEnabled,
                    fillWidth: true
                ) {
                    Task { await ctrl.submitFeedback(item: item, action: .gotIt, fromOverflow: fromOverflow) }
                }

                TownCompactButton(
                    label: TownL10n.string("pulse_action_snooze_8h", language: language),
                    leadingIcon: .townHistory,
                    enabled: actionsEnabled,
                    fillWidth: true
                ) {
                    Task { await ctrl.submitFeedback(item: item, action: .snooze8h, fromOverflow: fromOverflow) }
                }

                TownCompactButton(
                    label: TownL10n.string("pulse_action_save_pocket", language: language),
                    leadingIcon: .townCompose,
                    primary: savedPocket,
                    enabled: actionsEnabled,
                    fillWidth: true
                ) {
                    Task { await ctrl.submitFeedback(item: item, action: .saveToPocket, fromOverflow: fromOverflow) }
                }

                TownCompactButton(
                    label: TownL10n.string("pulse_action_less_like_this", language: language),
                    leadingIcon: .townEyeOff,
                    enabled: actionsEnabled,
                    fillWidth: true
                ) {
                    Task { await ctrl.submitFeedback(item: item, action: .lessLikeThis, fromOverflow: fromOverflow) }
                }
            }
        }
        .padding(14)
        .background(cardSurface)
    }

    // MARK: - Overflow & Empty/Offline/Loading States

    private func overflowSection(_ overflow: [PersonalMomentItemDTO]) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            Button {
                ctrl.overflowExpanded.toggle()
            } label: {
                HStack {
                    Text(
                        ctrl.overflowExpanded
                            ? TownL10n.string("pulse_overflow_hide", language: language)
                            : TownL10n.format("pulse_overflow_show", language: language, Int64(overflow.count))
                    )
                    .font(TownTypography.meta.weight(.medium))
                    .foregroundStyle(colors.inkSecondary)
                    Spacer()
                    TownIcon(ctrl.overflowExpanded ? .townChevronUp : .townChevronDown, size: 15, tint: colors.inkMuted)
                }
                .padding(.horizontal, 14)
                .frame(minHeight: 48)
                .background(
                    RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                        .fill(colors.muted)
                        .overlay(
                            RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                                .stroke(colors.borderHairline, lineWidth: 0.75)
                        )
                )
            }
            .buttonStyle(.plain)

            if ctrl.overflowExpanded {
                ForEach(overflow) { item in
                    momentCard(item, fromOverflow: true)
                }
            }
        }
    }

    private var loadingStateCard: some View {
        HStack(spacing: 10) {
            ProgressView()
            Text(TownL10n.string("pulse_loading", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkMuted)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(16)
        .background(cardSurface)
    }

    private var emptyStateCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            Text(TownL10n.string("pulse_empty_title", language: language))
                .font(TownTypography.rowTitle.weight(.semibold))
                .foregroundStyle(colors.ink)
            Text(TownL10n.string("pulse_empty_body", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
            TownPrimaryButton(
                label: TownL10n.string("pulse_idea_cta", language: language),
                leadingIcon: .townPlus,
                enabled: !mutationsDisabled
            ) {
                ctrl.ideaErrorMessage = nil
                showQuickIdeaSheet = true
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    private var offlineStateCard: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                TownIcon(.townWifi, size: 18, tint: colors.inkMuted)
                Text(TownL10n.string("pulse_offline_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
            }
            Text(TownL10n.string("pulse_offline_body", language: language))
                .font(TownTypography.meta)
                .foregroundStyle(colors.inkSecondary)
            TownSecondaryButton(
                label: TownL10n.string("pulse_retry", language: language)
            ) {
                Task { await ctrl.loadBrief(refresh: true) }
            }
        }
        .padding(16)
        .background(cardSurface)
    }

    private var cardSurface: some View {
        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
            .fill(colors.surface)
            .overlay(
                RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                    .stroke(colors.borderHairline, lineWidth: 0.75)
            )
    }
}

// MARK: - Quick Idea Capture Sheet

private struct PersonalPulseQuickIdeaSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var controller: PersonalPulseController
    let offline: Bool
    let onDismiss: () -> Void

    @State private var title = ""
    @State private var notes = ""

    private var titleTooLong: Bool {
        PersonalPulseValidation.countCodePoints(title.trimmingCharacters(in: .whitespacesAndNewlines))
            > PersonalPulseValidation.ideaTitleMaxCodePoints
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("pulse_idea_sheet_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)

                    if offline {
                        TownNoticeBanner(
                            message: TownL10n.string("pulse_idea_offline_hint", language: language),
                            isError: false,
                            isWarning: true
                        )
                    }

                    if let err = controller.ideaErrorMessage, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true)
                    }

                    TownLabeledTextField(
                        label: TownL10n.string("pulse_idea_title_label", language: language),
                        placeholder: TownL10n.string("pulse_idea_title_placeholder", language: language),
                        text: $title,
                        autocapitalization: .sentences,
                        enabled: !controller.savingIdea && !offline
                    )

                    TownLabeledTextField(
                        label: TownL10n.string("pulse_idea_notes_label", language: language),
                        placeholder: TownL10n.string("pulse_idea_notes_placeholder", language: language),
                        text: $notes,
                        autocapitalization: .sentences,
                        enabled: !controller.savingIdea && !offline
                    )

                    HStack(spacing: 10) {
                        TownSecondaryButton(
                            label: TownL10n.string("common_cancel", language: language),
                            enabled: !controller.savingIdea
                        ) {
                            controller.ideaErrorMessage = nil
                            onDismiss()
                        }

                        TownPrimaryButton(
                            label: TownL10n.string("pulse_idea_save", language: language),
                            loading: controller.savingIdea,
                            enabled: !offline && !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !titleTooLong
                        ) {
                            Task {
                                let ok = await controller.captureIdea(title: title, summary: notes)
                                if ok {
                                    onDismiss()
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("pulse_idea_sheet_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
    }
}

// MARK: - Brief Preferences Sheet

private struct PersonalPulsePreferencesSheet: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var controller: PersonalPulseController
    let offline: Bool
    let onDismiss: () -> Void

    @State private var focusPrompt = ""
    @State private var mutedTopics: [String] = []
    @State private var autoNightly = true
    @State private var morningHour = PersonalPulseValidation.defaultMorningHour
    @State private var hydrated = false

    private var focusCount: Int {
        PersonalPulseValidation.countCodePoints(focusPrompt.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    private var focusTooLong: Bool {
        focusCount > PersonalPulseValidation.focusPromptMaxCodePoints
    }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    Text(TownL10n.string("pulse_prefs_subtitle", language: language))
                        .font(TownTypography.meta)
                        .foregroundStyle(colors.inkSecondary)

                    if offline {
                        TownNoticeBanner(
                            message: TownL10n.string("pulse_offline_body", language: language),
                            isError: false,
                            isWarning: true
                        )
                    }

                    if let err = controller.prefsErrorMessage, !err.isEmpty {
                        TownNoticeBanner(message: err, isError: true)
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text(TownL10n.string("pulse_prefs_focus_label", language: language))
                                .font(TownTypography.eyebrow)
                                .foregroundStyle(colors.inkSecondary)
                            Spacer()
                            Text(TownL10n.format("pulse_prefs_focus_counter", language: language, Int64(focusCount)))
                                .font(TownTypography.badge)
                                .monospacedDigit()
                                .foregroundStyle(focusTooLong ? colors.danger : colors.inkSubtle)
                        }
                        TownLabeledTextField(
                            placeholder: TownL10n.string("pulse_prefs_focus_placeholder", language: language),
                            text: $focusPrompt,
                            autocapitalization: .sentences,
                            enabled: !controller.savingPreferences && !offline
                        )
                    }

                    VStack(alignment: .leading, spacing: 4) {
                        Toggle(isOn: $autoNightly) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(TownL10n.string("pulse_prefs_auto_nightly_title", language: language))
                                    .font(TownTypography.rowTitle)
                                    .foregroundStyle(colors.ink)
                                Text(TownL10n.string("pulse_prefs_auto_nightly_subtitle", language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                        .tint(colors.switchTint)
                        .disabled(controller.savingPreferences || offline)
                    }
                    .padding(12)
                    .background(
                        RoundedRectangle(cornerRadius: TownRadius.card, style: .continuous)
                            .fill(colors.muted)
                    )

                    VStack(alignment: .leading, spacing: 6) {
                        Text(TownL10n.string("pulse_prefs_morning_hour_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        let hours = Array(Set(PersonalPulseValidation.morningHourChoices + [morningHour])).sorted()
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                ForEach(hours, id: \.self) { hour in
                                    let selected = morningHour == hour
                                    Button {
                                        morningHour = hour
                                    } label: {
                                        Text(PersonalPulseValidation.formatMorningHour(hour))
                                            .font(TownTypography.badge.weight(selected ? .semibold : .medium))
                                            .monospacedDigit()
                                            .foregroundStyle(selected ? colors.onPrimary : colors.inkSecondary)
                                            .padding(.horizontal, 12)
                                            .frame(minHeight: TownSpacing.touchTarget)
                                            .background(
                                                Capsule()
                                                    .fill(selected ? colors.ink : colors.muted)
                                                    .frame(height: 32)
                                            )
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(!autoNightly || controller.savingPreferences || offline)
                                }
                            }
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        Text(TownL10n.string("pulse_prefs_quieted_label", language: language))
                            .font(TownTypography.eyebrow)
                            .foregroundStyle(colors.inkSecondary)

                        if mutedTopics.isEmpty {
                            Text(TownL10n.string("pulse_prefs_quieted_empty", language: language))
                                .font(TownTypography.meta)
                                .foregroundStyle(colors.inkMuted)
                        } else {
                            VStack(spacing: 8) {
                                ForEach(mutedTopics, id: \.self) { topic in
                                    HStack(spacing: 8) {
                                        Text(topic)
                                            .font(TownTypography.meta)
                                            .foregroundStyle(colors.ink)
                                            .lineLimit(1)
                                        Spacer()
                                        TownCompactButton(
                                            label: TownL10n.string("pulse_prefs_unmute_action", language: language),
                                            leadingIcon: .townClose,
                                            enabled: !controller.savingPreferences && !offline
                                        ) {
                                            mutedTopics.removeAll { $0 == topic }
                                        }
                                        .accessibilityLabel(
                                            TownL10n.format("pulse_prefs_unmute_a11y", language: language, topic)
                                        )
                                    }
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(
                                        RoundedRectangle(cornerRadius: TownRadius.control, style: .continuous)
                                            .fill(colors.muted)
                                    )
                                }
                            }
                        }
                    }

                    HStack(spacing: 10) {
                        TownSecondaryButton(
                            label: TownL10n.string("common_cancel", language: language),
                            enabled: !controller.savingPreferences
                        ) {
                            controller.prefsErrorMessage = nil
                            onDismiss()
                        }

                        TownPrimaryButton(
                            label: TownL10n.string("pulse_prefs_save", language: language),
                            loading: controller.savingPreferences,
                            enabled: !offline && !focusTooLong
                        ) {
                            Task {
                                let ok = await controller.savePreferences(
                                    focusPrompt: focusPrompt,
                                    mutedTopics: mutedTopics,
                                    autoNightlyEnabled: autoNightly,
                                    localMorningHour: morningHour
                                )
                                if ok {
                                    onDismiss()
                                }
                            }
                        }
                    }
                }
                .padding(16)
            }
            .background(colors.canvas.ignoresSafeArea())
            .navigationTitle(TownL10n.string("pulse_prefs_title", language: language))
            .navigationBarTitleDisplayMode(.inline)
            .onAppear {
                if !hydrated {
                    hydrated = true
                    let cur = controller.curation ?? PersonalPulseCurationDTO()
                    focusPrompt = cur.focusPrompt
                    mutedTopics = cur.mutedTopics
                    autoNightly = cur.autoNightlyEnabled
                    morningHour = PersonalPulseValidation.clampMorningHour(cur.localMorningHour)
                }
            }
        }
        .presentationDetents([.large])
    }
}
