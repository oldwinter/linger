import LingerCoreBridge
import LingerDesignSystem
import LingerDomain
import SwiftUI

/// Native SwiftUI screen for Personal Vocabulary, Read-Only Wiki Import, and
/// Decoupled Voice Languages (1:1 parity with Android `VoiceVocabularyScreen.kt`).
public struct VoiceVocabularyView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable public var store: LingerAppStore

    @State private var draftText: String = ""
    @State private var expanded: Bool = false

    public init(store: LingerAppStore) {
        self.store = store
    }

    private var ctrl: VoiceVocabularyController { store.voiceVocabularyController }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            TownHairline()

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if ctrl.loading && !ctrl.loaded {
                        TownCard {
                            HStack(spacing: 10) {
                                ProgressView()
                                    .controlSize(.small)
                                Text(TownL10n.string("voice_vocab_loading", language: language))
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.inkMuted)
                            }
                        }
                    } else if !ctrl.loaded, let loadError = ctrl.loadError {
                        TownCard {
                            VStack(alignment: .leading, spacing: 10) {
                                Text(loadError)
                                    .font(TownTypography.meta)
                                    .foregroundStyle(colors.danger)
                                TownSecondaryButton(
                                    label: TownL10n.string("voice_vocab_retry", language: language)
                                ) {
                                    let ws = store.currentWorkspace
                                    Task { await ctrl.loadSettings(refresh: true, workspace: ws) }
                                }
                            }
                        }
                    } else {
                        if let loadError = ctrl.loadError {
                            TownNoticeBanner(message: loadError, isError: true)
                        }

                        personalVocabularyCard
                        spokenLanguagesCard
                        summaryLanguageCard

                        Text(TownL10n.string("voice_vocab_footer_note", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.horizontal, 4)
                    }

                    Spacer(minLength: 28)
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
            }
            .refreshable {
                let ws = store.currentWorkspace
                await ctrl.loadSettings(refresh: true, workspace: ws)
            }
        }
        .background(colors.canvas.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: store.workspaceEpoch) {
            if !ctrl.loaded && !ctrl.loading {
                await ctrl.loadSettings(refresh: false, workspace: store.currentWorkspace)
            }
        }
        .sheet(
            isPresented: Binding(
                get: { ctrl.clearConfirmSnapshot != nil },
                set: { if !$0 { ctrl.dismissClearAllVocabulary() } }
            )
        ) {
            let count = Int64(ctrl.clearConfirmSnapshot?.count ?? 0)
            TownConfirmSheet(
                title: TownL10n.string("voice_vocab_clear_confirm_title", language: language),
                bodyText: TownL10n.format("voice_vocab_clear_confirm_body", language: language, count),
                confirmLabel: TownL10n.string("voice_vocab_clear_confirm_action", language: language),
                destructive: true,
                loading: ctrl.savingVocabulary,
                onCancel: { ctrl.dismissClearAllVocabulary() },
                onConfirm: {
                    let ws = store.currentWorkspace
                    Task { _ = await ctrl.confirmClearAllVocabulary(workspace: ws) }
                }
            )
            .environment(\.townColors, colors)
            .environment(\.townLanguage, language)
        }
        .sheet(
            isPresented: Binding(
                get: { ctrl.wikiSheetOpen },
                set: { if !$0 { ctrl.closeWikiImportSheet() } }
            )
        ) {
            WikiVocabularyImportSheetView(store: store)
                .environment(\.townColors, colors)
                .environment(\.townLanguage, language)
        }
    }

    // MARK: - Header

    private var headerBar: some View {
        HStack(spacing: 6) {
            TownCompactIconButton(
                icon: .townBack,
                accessibilityLabel: TownL10n.string("voice_vocab_back_a11y", language: language)
            ) {
                store.popMoreNavigation()
            }
            Text(TownL10n.string("voice_vocab_screen_title", language: language))
                .font(TownTypography.subScreenTitle)
                .foregroundStyle(colors.ink)
                .lineLimit(1)
            Spacer()
            TownCompactIconButton(
                icon: .townRefresh,
                accessibilityLabel: TownL10n.string("voice_vocab_refresh_a11y", language: language)
            ) {
                guard !ctrl.loading else { return }
                let ws = store.currentWorkspace
                Task { await ctrl.loadSettings(refresh: true, workspace: ws) }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
    }

    // MARK: - Personal Vocabulary Card

    private var personalVocabularyCard: some View {
        let terms = ctrl.settings.customVocabulary
        let count = terms.count
        let nearLimit = count >= VoiceVocabularyLimits.vocabularyWarningThreshold
        let controlsDisabled = !ctrl.loaded || ctrl.savingVocabulary
        let visibleTerms = (expanded || count <= VoiceVocabularyLimits.vocabularyCollapseThreshold)
            ? terms
            : Array(terms.prefix(VoiceVocabularyLimits.vocabularyCollapseThreshold))

        return TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center) {
                    Text(TownL10n.string("voice_vocab_section_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    TownBadge(
                        label: TownL10n.format(
                            "voice_vocab_count",
                            language: language,
                            Int64(count),
                            Int64(VoiceVocabularyLimits.maxCustomVocabularyTerms)
                        ),
                        dotColor: nearLimit ? colors.warn : colors.inkSubtle
                    )
                }

                Text(TownL10n.string("voice_vocab_section_description", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                HStack(spacing: 8) {
                    TownLabeledTextField(
                        placeholder: TownL10n.string("voice_vocab_input_placeholder", language: language),
                        text: Binding(
                            get: { draftText },
                            set: { next in
                                draftText = next
                                if ctrl.vocabularyError != nil {
                                    ctrl.vocabularyError = nil
                                }
                            }
                        ),
                        enabled: !controlsDisabled,
                        onSubmit: submitDraft
                    )
                    TownCompactButton(
                        label: TownL10n.string("voice_vocab_add_action", language: language),
                        loading: ctrl.savingVocabulary,
                        enabled: !controlsDisabled && !draftText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                        action: submitDraft
                    )
                }

                if let err = ctrl.vocabularyError, !err.isEmpty {
                    Text(err)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.danger)
                }

                HStack(spacing: 8) {
                    TownCompactButton(
                        label: TownL10n.string("voice_vocab_import_wiki", language: language),
                        leadingIcon: .townLibrary,
                        enabled: !controlsDisabled
                    ) {
                        let ws = store.currentWorkspace
                        Task { await ctrl.openWikiImportSheet(workspace: ws) }
                    }
                    if count > 0 {
                        TownCompactButton(
                            label: TownL10n.string("voice_vocab_clear_all", language: language),
                            destructive: true,
                            enabled: !controlsDisabled
                        ) {
                            ctrl.requestClearAllVocabulary()
                        }
                    }
                }

                TownHairline()

                if count == 0 {
                    Text(TownL10n.string("voice_vocab_empty_hint", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                } else {
                    TownFlowLayout(spacing: 6, lineSpacing: 6) {
                        ForEach(visibleTerms, id: \.self) { term in
                            HStack(spacing: 5) {
                                Text(term)
                                    .font(TownTypography.badge)
                                    .foregroundStyle(colors.ink)
                                    .lineLimit(1)
                                Button {
                                    let ws = store.currentWorkspace
                                    Task { _ = await ctrl.removeVocabularyTerm(term, workspace: ws) }
                                } label: {
                                    TownIcon(.townClose, size: 11, tint: colors.inkMuted)
                                        .frame(width: 20, height: 20)
                                }
                                .buttonStyle(.plain)
                                .disabled(controlsDisabled)
                                .accessibilityLabel(
                                    TownL10n.format("voice_vocab_remove_a11y", language: language, term)
                                )
                            }
                            .padding(.leading, 10)
                            .padding(.trailing, 5)
                            .padding(.vertical, 5)
                            .background(
                                Capsule()
                                    .fill(colors.canvas)
                                    .overlay(Capsule().stroke(colors.borderHairline, lineWidth: 0.75))
                            )
                        }
                    }

                    if count > VoiceVocabularyLimits.vocabularyCollapseThreshold {
                        Button {
                            expanded.toggle()
                        } label: {
                            Text(
                                expanded
                                    ? TownL10n.string("voice_vocab_show_less", language: language)
                                    : TownL10n.format("voice_vocab_show_more", language: language, Int64(count))
                            )
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.ink)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func submitDraft() {
        let currentDraft = draftText
        let ws = store.currentWorkspace
        Task {
            let ok = await ctrl.addVocabularyDraft(currentDraft, workspace: ws)
            if ok {
                draftText = ""
            }
        }
    }

    // MARK: - Spoken Languages Card

    private var spokenLanguagesCard: some View {
        let selected = ctrl.settings.spokenLanguages
        let controlsDisabled = !ctrl.loaded || ctrl.savingSpokenLanguages
        let atLimit = selected.count >= VoiceVocabularyLimits.maxSpokenLanguages
        let options = buildSpokenOptions(selected: selected)
        let orderByLower: [String: Int] = Dictionary(
            uniqueKeysWithValues: selected.enumerated().map { ($0.element.lowercased(), $0.offset + 1) }
        )

        return TownCard {
            VStack(alignment: .leading, spacing: 10) {
                HStack(alignment: .center) {
                    Text(TownL10n.string("voice_vocab_spoken_title", language: language))
                        .font(TownTypography.rowTitle.weight(.semibold))
                        .foregroundStyle(colors.ink)
                    Spacer()
                    if !selected.isEmpty {
                        TownCompactButton(
                            label: TownL10n.string("voice_vocab_spoken_clear_all", language: language),
                            enabled: !controlsDisabled
                        ) {
                            let ws = store.currentWorkspace
                            Task { _ = await ctrl.clearSpokenLanguages(workspace: ws) }
                        }
                    }
                }

                Text(
                    TownL10n.format(
                        "voice_vocab_spoken_description",
                        language: language,
                        Int64(VoiceVocabularyLimits.maxSpokenLanguages)
                    )
                )
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(options, id: \.self) { code in
                        let order = orderByLower[code.lowercased()]
                        let isSelected = order != nil
                        let chipDisabled = controlsDisabled || (!isSelected && atLimit)
                        Button {
                            let ws = store.currentWorkspace
                            Task { _ = await ctrl.toggleSpokenLanguage(code, workspace: ws) }
                        } label: {
                            HStack(spacing: 5) {
                                if let order {
                                    if selected.count >= 2 {
                                        Text("\(order)")
                                            .font(.system(size: 10, weight: .semibold).monospacedDigit())
                                            .foregroundStyle(colors.onPrimary)
                                            .frame(width: 16, height: 16)
                                            .background(Circle().fill(colors.ink))
                                    } else {
                                        TownIcon(.townCheck, size: 11, tint: colors.ink)
                                    }
                                }
                                Text(languageDisplayName(code))
                                    .font(isSelected ? TownTypography.badge.weight(.semibold) : TownTypography.badge)
                                    .foregroundStyle(chipDisabled && !isSelected ? colors.inkSubtle : colors.ink)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                Capsule()
                                    .fill(isSelected ? colors.ink.opacity(0.12) : colors.canvas)
                                    .overlay(
                                        Capsule().stroke(
                                            isSelected ? colors.ink.opacity(0.55) : colors.borderHairline,
                                            lineWidth: 0.75
                                        )
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(chipDisabled)
                    }
                }

                Text(spokenHintText(selected: selected, atLimit: atLimit))
                    .font(TownTypography.badge)
                    .monospacedDigit()
                    .foregroundStyle(colors.inkMuted)

                if let err = ctrl.spokenError, !err.isEmpty {
                    Text(err)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.danger)
                }
            }
        }
    }

    private func buildSpokenOptions(selected: [String]) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for preset in VoiceVocabularyLimits.spokenLanguagePresets {
            if seen.insert(preset.lowercased()).inserted {
                out.append(preset)
            }
        }
        for stored in selected {
            if seen.insert(stored.lowercased()).inserted {
                out.append(stored)
            }
        }
        return out
    }

    private func spokenHintText(selected: [String], atLimit: Bool) -> String {
        if selected.isEmpty {
            let base = TownL10n.string("voice_vocab_spoken_empty_fallback", language: language)
            let legacy = ctrl.settings.legacyLanguage
            if !legacy.isEmpty && legacy != VoiceVocabularyLimits.defaultVoiceLanguage {
                return "\(base) (\(languageDisplayName(legacy)))"
            }
            return base
        }
        if atLimit {
            return TownL10n.format(
                "voice_vocab_spoken_limit_hint",
                language: language,
                Int64(VoiceVocabularyLimits.maxSpokenLanguages)
            )
        }
        if selected.count >= 2 {
            return TownL10n.format(
                "voice_vocab_spoken_ordered_hint",
                language: language,
                Int64(selected.count),
                Int64(VoiceVocabularyLimits.maxSpokenLanguages)
            )
        }
        return TownL10n.format(
            "voice_vocab_spoken_single_hint",
            language: language,
            Int64(selected.count),
            Int64(VoiceVocabularyLimits.maxSpokenLanguages)
        )
    }

    // MARK: - Summary Output Language Card

    private var summaryLanguageCard: some View {
        let controlsDisabled = !ctrl.loaded || ctrl.savingSummaryLanguage
        let current = VoiceVocabularyModel.canonicalizeSummaryLanguage(ctrl.settings.summaryOutputLanguage)
        let options = buildSummaryOptions(current: current)

        return TownCard {
            VStack(alignment: .leading, spacing: 10) {
                Text(TownL10n.string("voice_vocab_summary_title", language: language))
                    .font(TownTypography.rowTitle.weight(.semibold))
                    .foregroundStyle(colors.ink)
                Text(TownL10n.string("voice_vocab_summary_description", language: language))
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.inkMuted)

                TownFlowLayout(spacing: 6, lineSpacing: 6) {
                    ForEach(options, id: \.self) { code in
                        let isSelected = code.lowercased() == current.lowercased()
                        Button {
                            let ws = store.currentWorkspace
                            Task { _ = await ctrl.selectSummaryOutputLanguage(code, workspace: ws) }
                        } label: {
                            HStack(spacing: 5) {
                                if isSelected {
                                    TownIcon(.townCheck, size: 11, tint: colors.ink)
                                }
                                Text(languageDisplayName(code))
                                    .font(isSelected ? TownTypography.badge.weight(.semibold) : TownTypography.badge)
                                    .foregroundStyle(colors.ink)
                            }
                            .padding(.horizontal, 10)
                            .padding(.vertical, 6)
                            .background(
                                Capsule()
                                    .fill(isSelected ? colors.ink.opacity(0.12) : colors.canvas)
                                    .overlay(
                                        Capsule().stroke(
                                            isSelected ? colors.ink.opacity(0.55) : colors.borderHairline,
                                            lineWidth: 0.75
                                        )
                                    )
                            )
                        }
                        .buttonStyle(.plain)
                        .disabled(controlsDisabled)
                    }
                }

                if let err = ctrl.summaryError, !err.isEmpty {
                    Text(err)
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.danger)
                }
            }
        }
    }

    private func buildSummaryOptions(current: String) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for preset in VoiceVocabularyLimits.summaryLanguagePresets {
            if seen.insert(preset.lowercased()).inserted {
                out.append(preset)
            }
        }
        if seen.insert(current.lowercased()).inserted {
            out.append(current)
        }
        return out
    }

    private func languageDisplayName(_ code: String) -> String {
        if let key = VoiceVocabularyModel.languageLabelKey(for: code) {
            return TownL10n.string(key, language: language)
        }
        return code
    }
}

// MARK: - Read-Only Wiki Vocabulary Import Sheet

private struct WikiVocabularyImportSheetView: View {
    @Environment(\.townColors) private var colors
    @Environment(\.townLanguage) private var language

    @Bindable var store: LingerAppStore

    private var ctrl: VoiceVocabularyController { store.voiceVocabularyController }

    var body: some View {
        let existingKeys = Set(ctrl.settings.customVocabulary.map { VoiceVocabularyModel.normalizeVocabularyKey($0) })
        let initialRemaining = VoiceVocabularyModel.remainingVocabularySlots(existingCount: ctrl.settings.customVocabulary.count)
        let selectedCount = ctrl.wikiSelectedKeys.count
        let remainingAfter = max(0, initialRemaining - selectedCount)
        let categories = VoiceVocabularyModel.availableWikiSourceKinds(ctrl.wikiSuggestions)
        let filtered = VoiceVocabularyModel.filterWikiSuggestions(
            ctrl.wikiSuggestions,
            query: ctrl.wikiSearchQuery,
            sourceKind: ctrl.wikiSourceFilter
        )

        VStack(alignment: .leading, spacing: 12) {
            HStack {
                Text(TownL10n.string("voice_vocab_wiki_title", language: language))
                    .font(TownTypography.subScreenTitle)
                    .foregroundStyle(colors.ink)
                Spacer()
                TownCompactIconButton(
                    icon: .townClose,
                    accessibilityLabel: TownL10n.string("common_cancel", language: language)
                ) {
                    ctrl.closeWikiImportSheet()
                }
            }

            Text(TownL10n.string("voice_vocab_wiki_description", language: language))
                .font(TownTypography.badge)
                .foregroundStyle(colors.inkMuted)

            switch ctrl.wikiLoadState {
            case .idle, .loading:
                HStack(spacing: 8) {
                    ProgressView().controlSize(.small)
                    Text(TownL10n.string("voice_vocab_wiki_loading", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                }
                .padding(.vertical, 16)
            case .unsupported:
                TownNoticeBanner(
                    message: TownL10n.string("voice_vocab_wiki_unsupported", language: language),
                    isError: false
                )
            case .unauthorized:
                TownNoticeBanner(
                    message: TownL10n.string("voice_vocab_wiki_unauthorized", language: language),
                    isError: true
                )
            case .failed:
                VStack(alignment: .leading, spacing: 8) {
                    TownNoticeBanner(
                        message: TownL10n.string("voice_vocab_wiki_load_failed", language: language),
                        isError: true
                    )
                    TownSecondaryButton(
                        label: TownL10n.string("voice_vocab_retry", language: language)
                    ) {
                        let ws = store.currentWorkspace
                        Task { await ctrl.loadWikiSuggestions(workspace: ws) }
                    }
                }
            case .ready:
                if ctrl.wikiSuggestions.isEmpty {
                    Text(TownL10n.string("voice_vocab_wiki_empty", language: language))
                        .font(TownTypography.badge)
                        .foregroundStyle(colors.inkMuted)
                        .padding(.vertical, 12)
                } else {
                    if initialRemaining == 0 {
                        TownNoticeBanner(
                            message: TownL10n.format(
                                "voice_vocab_wiki_quota_full",
                                language: language,
                                Int64(VoiceVocabularyLimits.maxCustomVocabularyTerms),
                                Int64(VoiceVocabularyLimits.maxCustomVocabularyTerms)
                            ),
                            isWarning: true
                        )
                    }

                    TownLabeledTextField(
                        placeholder: TownL10n.string("voice_vocab_wiki_search_placeholder", language: language),
                        text: Binding(
                            get: { ctrl.wikiSearchQuery },
                            set: { ctrl.wikiSearchQuery = $0 }
                        ),
                        leadingIcon: .townSearch
                    )

                    if categories.count > 1 {
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 6) {
                                categoryPill(
                                    label: TownL10n.string("voice_vocab_wiki_source_all", language: language),
                                    active: ctrl.wikiSourceFilter == "all"
                                ) {
                                    ctrl.wikiSourceFilter = "all"
                                }
                                ForEach(categories, id: \.self) { kind in
                                    categoryPill(
                                        label: TownL10n.string(
                                            VoiceVocabularyModel.wikiSourceKindLabelKey(for: kind),
                                            language: language
                                        ),
                                        active: ctrl.wikiSourceFilter == kind
                                    ) {
                                        ctrl.wikiSourceFilter = kind
                                    }
                                }
                            }
                        }
                    }

                    HStack {
                        Text(
                            TownL10n.format(
                                "voice_vocab_wiki_quota_summary",
                                language: language,
                                Int64(selectedCount),
                                Int64(remainingAfter)
                            )
                        )
                        .font(TownTypography.badge)
                        .monospacedDigit()
                        .foregroundStyle(colors.inkMuted)
                        Spacer()
                        if remainingAfter > 0 && filtered.contains(where: { !$0.alreadyInVocabulary && !existingKeys.contains($0.key) }) {
                            Button(TownL10n.string("voice_vocab_wiki_select_visible", language: language)) {
                                ctrl.selectAllVisibleWikiSuggestions()
                            }
                            .font(TownTypography.badge.weight(.medium))
                            .foregroundStyle(colors.ink)
                            .disabled(ctrl.savingVocabulary)
                        }
                        if selectedCount > 0 {
                            Button(TownL10n.string("voice_vocab_wiki_clear_selection", language: language)) {
                                ctrl.clearWikiSelection()
                            }
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .disabled(ctrl.savingVocabulary)
                        }
                    }

                    if filtered.isEmpty {
                        Text(TownL10n.string("voice_vocab_wiki_no_matches", language: language))
                            .font(TownTypography.badge)
                            .foregroundStyle(colors.inkMuted)
                            .padding(.vertical, 8)
                    } else {
                        ScrollView {
                            LazyVStack(spacing: 6) {
                                ForEach(filtered) { item in
                                    let alreadyAdded = item.alreadyInVocabulary || existingKeys.contains(item.key)
                                    let checked = ctrl.wikiSelectedKeys.contains(item.key)
                                    let disabled = alreadyAdded || (!checked && remainingAfter == 0) || ctrl.savingVocabulary
                                    Button {
                                        ctrl.toggleWikiSuggestionSelection(item.key)
                                    } label: {
                                        HStack(spacing: 10) {
                                            ZStack {
                                                RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                    .fill((checked || alreadyAdded) ? colors.ink.opacity(alreadyAdded ? 0.35 : 1.0) : colors.canvas)
                                                    .overlay(
                                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                            .stroke((checked || alreadyAdded) ? colors.ink : colors.borderHairline, lineWidth: 0.75)
                                                    )
                                                if checked || alreadyAdded {
                                                    TownIcon(.townCheck, size: 11, tint: colors.onPrimary)
                                                }
                                            }
                                            .frame(width: 18, height: 18)

                                            VStack(alignment: .leading, spacing: 2) {
                                                HStack(spacing: 6) {
                                                    Text(item.term)
                                                        .font(TownTypography.rowTitle.weight(.medium))
                                                        .foregroundStyle(alreadyAdded ? colors.inkMuted : colors.ink)
                                                        .lineLimit(1)
                                                    TownBadge(
                                                        label: TownL10n.string(
                                                            VoiceVocabularyModel.wikiSourceKindLabelKey(for: item.sourceKind),
                                                            language: language
                                                        )
                                                    )
                                                    if alreadyAdded {
                                                        TownBadge(label: TownL10n.string("voice_vocab_wiki_already_added", language: language))
                                                    }
                                                }
                                                Text(item.pageTitle)
                                                    .font(TownTypography.badge)
                                                    .foregroundStyle(colors.inkMuted)
                                                    .lineLimit(1)
                                            }
                                            Spacer(minLength: 4)
                                        }
                                        .padding(.horizontal, 12)
                                        .padding(.vertical, 9)
                                        .background(
                                            RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                .fill(alreadyAdded ? colors.canvas : (checked ? colors.ink.opacity(0.08) : colors.surface))
                                                .overlay(
                                                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                                                        .stroke(checked && !alreadyAdded ? colors.ink.opacity(0.5) : colors.borderHairline, lineWidth: 0.75)
                                                )
                                        )
                                    }
                                    .buttonStyle(.plain)
                                    .disabled(disabled)
                                }
                            }
                        }
                        .frame(maxHeight: 280)
                    }
                }
            }

            if let err = ctrl.wikiImportError, !err.isEmpty {
                Text(err)
                    .font(TownTypography.badge)
                    .foregroundStyle(colors.danger)
            }

            Spacer(minLength: 4)

            HStack(spacing: 10) {
                TownSecondaryButton(
                    label: TownL10n.string("common_cancel", language: language),
                    enabled: !ctrl.savingVocabulary
                ) {
                    ctrl.closeWikiImportSheet()
                }
                TownPrimaryButton(
                    label: ctrl.savingVocabulary
                        ? TownL10n.string("voice_vocab_wiki_importing", language: language)
                        : TownL10n.format("voice_vocab_wiki_confirm_import", language: language, Int64(selectedCount)),
                    loading: ctrl.savingVocabulary,
                    enabled: !ctrl.savingVocabulary && selectedCount > 0 && ctrl.wikiLoadState == .ready
                ) {
                    let ws = store.currentWorkspace
                    Task { _ = await ctrl.confirmWikiImport(workspace: ws) }
                }
            }
        }
        .padding(18)
        .background(colors.surface)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
    }

    private func categoryPill(label: String, active: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(label)
                .font(active ? TownTypography.badge.weight(.semibold) : TownTypography.badge)
                .foregroundStyle(active ? colors.ink : colors.inkMuted)
                .padding(.horizontal, 10)
                .padding(.vertical, 5)
                .background(
                    Capsule()
                        .fill(active ? colors.ink.opacity(0.12) : colors.canvas)
                        .overlay(
                            Capsule().stroke(
                                active ? colors.ink.opacity(0.55) : colors.borderHairline,
                                lineWidth: 0.75
                            )
                        )
                )
        }
        .buttonStyle(.plain)
    }
}
