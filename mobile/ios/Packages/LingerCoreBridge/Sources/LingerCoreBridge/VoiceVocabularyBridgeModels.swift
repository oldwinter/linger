import Foundation

// MARK: - Voice Vocabulary & Decoupled Languages CoreBridge DTOs (aligned with mobile/corebridge/voice_vocabulary_actions.go)

public struct VoiceVocabularySettingsDTO: Codable, Sendable, Equatable {
    public let customVocabulary: [String]
    public let spokenLanguages: [String]
    public let summaryOutputLanguage: String
    public let summaryOutputLanguageExplicit: Bool
    public let legacyLanguage: String
    public let updatedAt: String

    enum CodingKeys: String, CodingKey {
        case customVocabulary = "custom_vocabulary"
        case spokenLanguages = "spoken_languages"
        case summaryOutputLanguage = "summary_output_language"
        case summaryOutputLanguageExplicit = "summary_output_language_explicit"
        case legacyLanguage = "legacy_language"
        case updatedAt = "updated_at"
    }

    public init(
        customVocabulary: [String] = [],
        spokenLanguages: [String] = [],
        summaryOutputLanguage: String = "auto_dominant",
        summaryOutputLanguageExplicit: Bool = false,
        legacyLanguage: String = "",
        updatedAt: String = ""
    ) {
        self.customVocabulary = customVocabulary
        self.spokenLanguages = spokenLanguages
        self.summaryOutputLanguage = summaryOutputLanguage
        self.summaryOutputLanguageExplicit = summaryOutputLanguageExplicit
        self.legacyLanguage = legacyLanguage
        self.updatedAt = updatedAt
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.customVocabulary = (try? c.decodeIfPresent([String].self, forKey: .customVocabulary)) ?? []
        self.spokenLanguages = (try? c.decodeIfPresent([String].self, forKey: .spokenLanguages)) ?? []
        self.summaryOutputLanguage = (try? c.decodeIfPresent(String.self, forKey: .summaryOutputLanguage)) ?? "auto_dominant"
        self.summaryOutputLanguageExplicit = (try? c.decodeIfPresent(Bool.self, forKey: .summaryOutputLanguageExplicit)) ?? false
        self.legacyLanguage = (try? c.decodeIfPresent(String.self, forKey: .legacyLanguage)) ?? ""
        self.updatedAt = (try? c.decodeIfPresent(String.self, forKey: .updatedAt)) ?? ""
    }
}

public struct VoiceVocabularyStateDTO: Codable, Sendable, Equatable {
    public let settings: VoiceVocabularySettingsDTO
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case settings
        case demo
    }

    public init(settings: VoiceVocabularySettingsDTO = VoiceVocabularySettingsDTO(), demo: Bool = false) {
        self.settings = settings
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.settings = (try? c.decodeIfPresent(VoiceVocabularySettingsDTO.self, forKey: .settings)) ?? VoiceVocabularySettingsDTO()
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}

public struct VoiceVocabularyWikiSuggestionDTO: Codable, Sendable, Equatable {
    public let term: String
    public let sourceKind: String
    public let pageId: String
    public let pageTitle: String
    public let alreadyInVocabulary: Bool

    enum CodingKeys: String, CodingKey {
        case term
        case sourceKind = "source_kind"
        case pageId = "page_id"
        case pageTitle = "page_title"
        case alreadyInVocabulary = "already_in_vocabulary"
    }

    public init(
        term: String = "",
        sourceKind: String = "",
        pageId: String = "",
        pageTitle: String = "",
        alreadyInVocabulary: Bool = false
    ) {
        self.term = term
        self.sourceKind = sourceKind
        self.pageId = pageId
        self.pageTitle = pageTitle
        self.alreadyInVocabulary = alreadyInVocabulary
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.term = (try? c.decodeIfPresent(String.self, forKey: .term)) ?? ""
        self.sourceKind = (try? c.decodeIfPresent(String.self, forKey: .sourceKind)) ?? ""
        self.pageId = (try? c.decodeIfPresent(String.self, forKey: .pageId)) ?? ""
        self.pageTitle = (try? c.decodeIfPresent(String.self, forKey: .pageTitle)) ?? ""
        self.alreadyInVocabulary = (try? c.decodeIfPresent(Bool.self, forKey: .alreadyInVocabulary)) ?? false
    }
}

public struct VoiceVocabularyWikiSuggestionsDTO: Codable, Sendable, Equatable {
    public let suggestions: [VoiceVocabularyWikiSuggestionDTO]
    public let demo: Bool

    enum CodingKeys: String, CodingKey {
        case suggestions
        case demo
    }

    public init(suggestions: [VoiceVocabularyWikiSuggestionDTO] = [], demo: Bool = false) {
        self.suggestions = suggestions
        self.demo = demo
    }

    public init(from decoder: any Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.suggestions = (try? c.decodeIfPresent([VoiceVocabularyWikiSuggestionDTO].self, forKey: .suggestions)) ?? []
        self.demo = (try? c.decodeIfPresent(Bool.self, forKey: .demo)) ?? false
    }
}
