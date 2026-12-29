import Foundation
import LingerCoreBridge

// MARK: - Voice Vocabulary & Decoupled Languages Domain Constants (1:1 TeamHub / Web / Android Parity)

public enum VoiceVocabularyLimits {
    public static let maxCustomVocabularyTerms: Int = 200
    public static let maxCustomVocabularyTermRunes: Int = 64
    public static let maxSpokenLanguages: Int = 8
    public static let defaultSummaryOutputLanguage: String = "auto_dominant"
    public static let defaultVoiceLanguage: String = "auto"
    public static let vocabularyCollapseThreshold: Int = 24
    public static let vocabularyWarningThreshold: Int = 180

    public static let spokenLanguagePresets: [String] = [
        "zh", "en", "ja", "ko", "yue", "es", "fr", "de", "pt", "ru", "ar", "hi",
    ]

    public static let summaryLanguagePresets: [String] = [
        "auto_dominant", "zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt", "ru", "ar", "hi",
    ]

    public static let wikiSourceKinds: [String] = [
        "contact", "client", "project", "glossary", "topic", "entity",
    ]
}

public struct NormalizedWikiSuggestion: Equatable, Sendable, Identifiable {
    public var id: String { key }
    public let term: String
    public let key: String
    public let sourceKind: String
    public let pageId: String
    public let pageTitle: String
    public let alreadyInVocabulary: Bool

    public init(
        term: String,
        key: String,
        sourceKind: String,
        pageId: String,
        pageTitle: String,
        alreadyInVocabulary: Bool
    ) {
        self.term = term
        self.key = key
        self.sourceKind = sourceKind
        self.pageId = pageId
        self.pageTitle = pageTitle
        self.alreadyInVocabulary = alreadyInVocabulary
    }
}

public enum VocabularyValidationError: String, Equatable, Sendable {
    case empty
    case invalidChars
    case tooLong
    case duplicateOnly
    case limitReached
    case exceedsLimit
}

public enum VocabularyAddPlan: Equatable, Sendable {
    case valid(next: [String], addedTerms: [String])
    case invalid(reason: VocabularyValidationError, remaining: Int = 0)
}

public enum SpokenLanguageChangePlan: Equatable, Sendable {
    case valid(next: [String], changed: Bool)
    case invalid(limitReached: Bool)
}

public enum WikiSuggestionsLoadState: String, Equatable, Sendable {
    case idle
    case loading
    case ready
    case unsupported
    case unauthorized
    case failed
}

public enum VoiceVocabularyModel {
    private static let wikiSourceKindSet: Set<String> = Set(VoiceVocabularyLimits.wikiSourceKinds)

    /// Mirrors Go `strings.ToLower` (Unicode Simple_Lowercase_Mapping) per Unicode scalar:
    /// maps U+0130 to "i" and lowercases each scalar individually so context-sensitive
    /// Greek final sigma stays distinct ("ΟΣ" -> "οσ", distinct from "ος").
    public static func goSimpleLowercase(_ value: String) -> String {
        var out = ""
        out.reserveCapacity(value.count)
        for scalar in value.unicodeScalars {
            if scalar.value == 0x0130 {
                out.append("i")
            } else {
                out.append(String(scalar).lowercased())
            }
        }
        return out
    }

    public static func normalizeVocabularyKey(_ term: String) -> String {
        goSimpleLowercase(term.trimmingCharacters(in: .whitespacesAndNewlines))
    }

    public static func unicodeScalarLength(_ value: String) -> Int {
        value.unicodeScalars.count
    }

    /// Mirrors TeamHub `isDisallowedVocabularyRune`: rejects ASCII controls (< 0x20, 0x7f),
    /// C1 controls (0x80..0x9f), U+2028/U+2029 separators, and Unicode Cf format chars.
    public static func hasDisallowedVocabularyChar(_ raw: String) -> Bool {
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            if v < 0x20
                || (v >= 0x7f && v <= 0x9f)
                || v == 0x2028
                || v == 0x2029
                || scalar.properties.generalCategory == .format
            {
                return true
            }
        }
        return false
    }

    public static func validateCustomVocabularyTerm(_ raw: String) -> Result<String, VocabularyValidationError> {
        if hasDisallowedVocabularyChar(raw) {
            return .failure(.invalidChars)
        }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return .failure(.empty)
        }
        if unicodeScalarLength(trimmed) > VoiceVocabularyLimits.maxCustomVocabularyTermRunes {
            return .failure(.tooLong)
        }
        return .success(trimmed)
    }

    public static func isValidStrictLanguageCode(_ raw: String) -> Bool {
        let code = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard code.count >= 2,
              code.count <= 32,
              code != VoiceVocabularyLimits.defaultVoiceLanguage,
              code != VoiceVocabularyLimits.defaultSummaryOutputLanguage
        else {
            return false
        }
        let parts = code.split(separator: "-", omittingEmptySubsequences: false)
        guard let first = parts.first, first.count >= 2, first.count <= 3 else {
            return false
        }
        for scalar in first.unicodeScalars {
            if !(scalar.value >= 97 && scalar.value <= 122) {
                return false
            }
        }
        for sub in parts.dropFirst() {
            if sub.count < 2 || sub.count > 8 {
                return false
            }
            for scalar in sub.unicodeScalars {
                let v = scalar.value
                let isDigit = v >= 48 && v <= 57
                let isUpper = v >= 65 && v <= 90
                let isLower = v >= 97 && v <= 122
                if !(isDigit || isUpper || isLower) {
                    return false
                }
            }
        }
        return true
    }

    public static func isValidSummaryOutputLanguage(_ raw: String) -> Bool {
        let code = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if code == VoiceVocabularyLimits.defaultSummaryOutputLanguage {
            return true
        }
        return isValidStrictLanguageCode(code)
    }

    public static func normalizeWireCustomVocabulary(_ raw: [String]) -> [String] {
        guard !raw.isEmpty else { return [] }
        var seenExact = Set<String>()
        var out: [String] = []
        for entry in raw {
            guard case .success(let trimmed) = validateCustomVocabularyTerm(entry) else { continue }
            guard seenExact.insert(trimmed).inserted else { continue }
            out.append(trimmed)
            if out.count >= VoiceVocabularyLimits.maxCustomVocabularyTerms { break }
        }
        return out
    }

    public static func normalizeWireSpokenLanguages(_ raw: [String]) -> [String] {
        guard !raw.isEmpty else { return [] }
        var seen = Set<String>()
        var out: [String] = []
        for entry in raw {
            let code = entry.trimmingCharacters(in: .whitespacesAndNewlines)
            guard isValidStrictLanguageCode(code) else { continue }
            let key = code.lowercased()
            guard seen.insert(key).inserted else { continue }
            out.append(code)
            if out.count >= VoiceVocabularyLimits.maxSpokenLanguages { break }
        }
        return out
    }

    public static func normalizeSettings(_ raw: VoiceVocabularySettingsDTO) -> VoiceVocabularySettingsDTO {
        let trimmedSummary = raw.summaryOutputLanguage.trimmingCharacters(in: .whitespacesAndNewlines)
        let validSummary = isValidSummaryOutputLanguage(trimmedSummary)
        return VoiceVocabularySettingsDTO(
            customVocabulary: normalizeWireCustomVocabulary(raw.customVocabulary),
            spokenLanguages: normalizeWireSpokenLanguages(raw.spokenLanguages),
            summaryOutputLanguage: validSummary ? trimmedSummary : VoiceVocabularyLimits.defaultSummaryOutputLanguage,
            summaryOutputLanguageExplicit: validSummary && raw.summaryOutputLanguageExplicit,
            legacyLanguage: raw.legacyLanguage.trimmingCharacters(in: .whitespacesAndNewlines),
            updatedAt: raw.updatedAt.trimmingCharacters(in: .whitespacesAndNewlines)
        )
    }

    public static func splitVocabularyDraft(_ rawInput: String) -> [String] {
        var segments: [String] = []
        var current = ""
        for scalar in rawInput.unicodeScalars {
            let v = scalar.value
            if v == 0x2C || v == 0xFF0C || v == 0x3B || v == 0xFF1B || v == 0x0D || v == 0x0A {
                if !current.isEmpty {
                    segments.append(current)
                    current = ""
                }
            } else {
                current.unicodeScalars.append(scalar)
            }
        }
        if !current.isEmpty {
            segments.append(current)
        }
        return segments
    }

    public static func planVocabularyMerge(existing: [String], candidates: [String]) -> VocabularyAddPlan {
        let normExisting = normalizeWireCustomVocabulary(existing)
        let existingKeys = Set(normExisting.map { normalizeVocabularyKey($0) })
        var pendingKeys = Set<String>()
        var validCandidates: [String] = []
        var sawAnyNonBlank = false

        for rawCandidate in candidates {
            switch validateCustomVocabularyTerm(rawCandidate) {
            case .failure(.empty):
                continue
            case .failure(let err):
                return .invalid(reason: err)
            case .success(let value):
                sawAnyNonBlank = true
                let key = normalizeVocabularyKey(value)
                if existingKeys.contains(key) || !pendingKeys.insert(key).inserted {
                    continue
                }
                validCandidates.append(value)
            }
        }

        if !sawAnyNonBlank {
            return .invalid(reason: .empty)
        }
        if validCandidates.isEmpty {
            return .invalid(reason: .duplicateOnly)
        }

        let remaining = remainingVocabularySlots(existingCount: normExisting.count)
        if remaining == 0 {
            return .invalid(reason: .limitReached, remaining: 0)
        }
        if validCandidates.count > remaining {
            return .invalid(reason: .exceedsLimit, remaining: remaining)
        }
        return .valid(next: normExisting + validCandidates, addedTerms: validCandidates)
    }

    public static func planVocabularyAddition(existing: [String], rawInput: String) -> VocabularyAddPlan {
        if rawInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let stripped = rawInput.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
            if hasDisallowedVocabularyChar(stripped) {
                return .invalid(reason: .invalidChars)
            }
            return .invalid(reason: .empty)
        }
        return planVocabularyMerge(existing: existing, candidates: splitVocabularyDraft(rawInput))
    }

    /// Exact-match removal ONLY (never case-folds siblings).
    public static func removeVocabularyTermExact(existing: [String], termToRemove: String) -> [String] {
        normalizeWireCustomVocabulary(existing).filter { $0 != termToRemove }
    }

    public static func haveSameVocabularyTerms(_ left: [String], _ right: [String]) -> Bool {
        let normLeft = normalizeWireCustomVocabulary(left)
        let normRight = normalizeWireCustomVocabulary(right)
        guard normLeft.count == normRight.count else { return false }
        let rightSet = Set(normRight)
        return normLeft.allSatisfy { rightSet.contains($0) }
    }

    public static func planSpokenLanguageChange(
        current: [String],
        code: String,
        desiredSelected: Bool
    ) -> SpokenLanguageChangePlan {
        let trimmed = code.trimmingCharacters(in: .whitespacesAndNewlines)
        guard isValidStrictLanguageCode(trimmed) else {
            return .invalid(limitReached: false)
        }
        let normCurrent = normalizeWireSpokenLanguages(current)
        let targetKey = trimmed.lowercased()
        let existingIndex = normCurrent.firstIndex { $0.lowercased() == targetKey }
        if desiredSelected {
            if existingIndex != nil {
                return .valid(next: normCurrent, changed: false)
            }
            if normCurrent.count >= VoiceVocabularyLimits.maxSpokenLanguages {
                return .invalid(limitReached: true)
            }
            return .valid(next: normCurrent + [trimmed], changed: true)
        }
        guard let idx = existingIndex else {
            return .valid(next: normCurrent, changed: false)
        }
        var next = normCurrent
        next.remove(at: idx)
        return .valid(next: next, changed: true)
    }

    public static func normalizeWireWikiSuggestions(_ raw: [VoiceVocabularyWikiSuggestionDTO]) -> [NormalizedWikiSuggestion] {
        guard !raw.isEmpty else { return [] }
        var seen = Set<String>()
        var out: [NormalizedWikiSuggestion] = []
        for entry in raw {
            guard wikiSourceKindSet.contains(entry.sourceKind) else { continue }
            let pageId = entry.pageId.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !pageId.isEmpty else { continue }
            guard case .success(let term) = validateCustomVocabularyTerm(entry.term) else { continue }
            let key = normalizeVocabularyKey(term)
            guard seen.insert(key).inserted else { continue }
            let trimmedTitle = entry.pageTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            let pageTitle = trimmedTitle.isEmpty ? term : trimmedTitle
            out.append(
                NormalizedWikiSuggestion(
                    term: term,
                    key: key,
                    sourceKind: entry.sourceKind,
                    pageId: pageId,
                    pageTitle: pageTitle,
                    alreadyInVocabulary: entry.alreadyInVocabulary
                )
            )
            if out.count >= VoiceVocabularyLimits.maxCustomVocabularyTerms { break }
        }
        return out
    }

    public static func availableWikiSourceKinds(_ suggestions: [NormalizedWikiSuggestion]) -> [String] {
        let present = Set(suggestions.map(\.sourceKind))
        return VoiceVocabularyLimits.wikiSourceKinds.filter { present.contains($0) }
    }

    public static func filterWikiSuggestions(
        _ suggestions: [NormalizedWikiSuggestion],
        query: String,
        sourceKind: String
    ) -> [NormalizedWikiSuggestion] {
        let needle = goSimpleLowercase(query.trimmingCharacters(in: .whitespacesAndNewlines))
        return suggestions.filter { item in
            if sourceKind != "all" && item.sourceKind != sourceKind {
                return false
            }
            if needle.isEmpty {
                return true
            }
            return goSimpleLowercase(item.term).contains(needle)
                || goSimpleLowercase(item.pageTitle).contains(needle)
        }
    }

    public static func remainingVocabularySlots(existingCount: Int) -> Int {
        max(0, VoiceVocabularyLimits.maxCustomVocabularyTerms - max(0, existingCount))
    }

    public static func canonicalizeSummaryLanguage(_ code: String) -> String {
        let lower = code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return VoiceVocabularyLimits.summaryLanguagePresets.first { $0.lowercased() == lower }
            ?? code.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public static func languageLabelKey(for code: String) -> String? {
        switch code.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "auto_dominant": return "voice_vocab_summary_auto_dominant"
        case "zh": return "voice_vocab_lang_zh"
        case "zh-cn": return "voice_vocab_lang_zh_cn"
        case "zh-tw": return "voice_vocab_lang_zh_tw"
        case "en": return "voice_vocab_lang_en"
        case "ja": return "voice_vocab_lang_ja"
        case "ko": return "voice_vocab_lang_ko"
        case "yue": return "voice_vocab_lang_yue"
        case "es": return "voice_vocab_lang_es"
        case "fr": return "voice_vocab_lang_fr"
        case "de": return "voice_vocab_lang_de"
        case "pt": return "voice_vocab_lang_pt"
        case "ru": return "voice_vocab_lang_ru"
        case "ar": return "voice_vocab_lang_ar"
        case "hi": return "voice_vocab_lang_hi"
        default: return nil
        }
    }

    public static func wikiSourceKindLabelKey(for kind: String) -> String {
        switch kind {
        case "contact": return "voice_vocab_wiki_source_contact"
        case "client": return "voice_vocab_wiki_source_client"
        case "project": return "voice_vocab_wiki_source_project"
        case "glossary": return "voice_vocab_wiki_source_glossary"
        case "topic": return "voice_vocab_wiki_source_topic"
        default: return "voice_vocab_wiki_source_entity"
        }
    }
}
