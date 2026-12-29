package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale

// --- Voice Vocabulary & Decoupled Languages Constants (1:1 TeamHub / Web Parity) ---

object VoiceVocabularyLimits {
    const val MAX_CUSTOM_VOCABULARY_TERMS = 200
    const val MAX_CUSTOM_VOCABULARY_TERM_RUNES = 64
    const val MAX_SPOKEN_LANGUAGES = 8
    const val DEFAULT_SUMMARY_OUTPUT_LANGUAGE = "auto_dominant"
    const val DEFAULT_VOICE_LANGUAGE = "auto"
    const val VOCABULARY_COLLAPSE_THRESHOLD = 24
    const val VOCABULARY_WARNING_THRESHOLD = 180

    val SPOKEN_LANGUAGE_PRESETS: List<String> = listOf(
        "zh", "en", "ja", "ko", "yue", "es", "fr", "de", "pt", "ru", "ar", "hi",
    )

    val SUMMARY_LANGUAGE_PRESETS: List<String> = listOf(
        "auto_dominant", "zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "pt", "ru", "ar", "hi",
    )

    val WIKI_SOURCE_KINDS: List<String> = listOf(
        "contact", "client", "project", "glossary", "topic", "entity",
    )
}

// --- CoreBridge Wire DTOs ---

@Serializable
data class VoiceVocabularySettingsDto(
    @SerialName("custom_vocabulary") val customVocabulary: List<String> = emptyList(),
    @SerialName("spoken_languages") val spokenLanguages: List<String> = emptyList(),
    @SerialName("summary_output_language") val summaryOutputLanguage: String = VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE,
    @SerialName("summary_output_language_explicit") val summaryOutputLanguageExplicit: Boolean = false,
    @SerialName("legacy_language") val legacyLanguage: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class VoiceVocabularyStateDto(
    val settings: VoiceVocabularySettingsDto = VoiceVocabularySettingsDto(),
    val demo: Boolean = false,
)

@Serializable
data class VoiceVocabularyWikiSuggestionDto(
    val term: String = "",
    @SerialName("source_kind") val sourceKind: String = "",
    @SerialName("page_id") val pageId: String = "",
    @SerialName("page_title") val pageTitle: String = "",
    @SerialName("already_in_vocabulary") val alreadyInVocabulary: Boolean = false,
)

@Serializable
data class VoiceVocabularyWikiSuggestionsDto(
    val suggestions: List<VoiceVocabularyWikiSuggestionDto> = emptyList(),
    val demo: Boolean = false,
)

// --- Domain Validation & Planning ---

data class NormalizedWikiSuggestion(
    val term: String,
    val key: String,
    val sourceKind: String,
    val pageId: String,
    val pageTitle: String,
    val alreadyInVocabulary: Boolean,
)

enum class VocabularyValidationError {
    EMPTY,
    INVALID_CHARS,
    TOO_LONG,
    DUPLICATE_ONLY,
    LIMIT_REACHED,
    EXCEEDS_LIMIT,
}

sealed interface VocabularyAddPlan {
    data class Valid(
        val next: List<String>,
        val addedTerms: List<String>,
    ) : VocabularyAddPlan

    data class Invalid(
        val reason: VocabularyValidationError,
        val remaining: Int = 0,
    ) : VocabularyAddPlan
}

sealed interface SpokenLanguageChangePlan {
    data class Valid(
        val next: List<String>,
        val changed: Boolean,
    ) : SpokenLanguageChangePlan

    data class Invalid(
        val limitReached: Boolean,
    ) : SpokenLanguageChangePlan
}

enum class WikiSuggestionsLoadState {
    IDLE,
    LOADING,
    READY,
    UNSUPPORTED,
    UNAUTHORIZED,
    FAILED,
}

private val STRICT_LANGUAGE_CODE_REGEX = Regex("^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$")
private val BATCH_SEPARATOR_REGEX = Regex("[,\\uFF0C;\\uFF1B\\r\\n]+")
private val WIKI_SOURCE_KIND_SET = VoiceVocabularyLimits.WIKI_SOURCE_KINDS.toSet()

/**
 * Mirrors Go `strings.ToLower` (Unicode Simple_Lowercase_Mapping) per code point:
 * maps U+0130 to "i" and lowercases each scalar individually so context-sensitive
 * Greek final sigma remains distinct.
 */
fun goSimpleLowercase(value: String): String {
    val sb = StringBuilder(value.length)
    var i = 0
    while (i < value.length) {
        val cp = value.codePointAt(i)
        if (cp == 0x0130) {
            sb.append('i')
        } else {
            val lowered = Character.toLowerCase(cp)
            sb.appendCodePoint(lowered)
        }
        i += Character.charCount(cp)
    }
    return sb.toString()
}

fun normalizeVocabularyKey(term: String): String = goSimpleLowercase(term.trim())

fun unicodeCodePointLength(value: String): Int = value.codePointCount(0, value.length)

/**
 * Mirrors TeamHub `isDisallowedVocabularyRune`: rejects ASCII controls (< 0x20, 0x7f),
 * C1 controls (0x80..0x9f), U+2028/U+2029 separators, and Unicode Cf format chars.
 */
fun hasDisallowedVocabularyChar(raw: String): Boolean {
    var i = 0
    while (i < raw.length) {
        val cp = raw.codePointAt(i)
        if (
            cp < 0x20 ||
            (cp in 0x7f..0x9f) ||
            cp == 0x2028 ||
            cp == 0x2029 ||
            Character.getType(cp) == Character.FORMAT.toInt()
        ) {
            return true
        }
        i += Character.charCount(cp)
    }
    return false
}

fun validateCustomVocabularyTerm(raw: String): Pair<String?, VocabularyValidationError?> {
    if (hasDisallowedVocabularyChar(raw)) {
        return null to VocabularyValidationError.INVALID_CHARS
    }
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) {
        return null to VocabularyValidationError.EMPTY
    }
    if (unicodeCodePointLength(trimmed) > VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERM_RUNES) {
        return null to VocabularyValidationError.TOO_LONG
    }
    return trimmed to null
}

fun isValidStrictLanguageCode(raw: String): Boolean {
    val code = raw.trim()
    if (
        code.length < 2 ||
        code.length > 32 ||
        code == VoiceVocabularyLimits.DEFAULT_VOICE_LANGUAGE ||
        code == VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE
    ) {
        return false
    }
    return STRICT_LANGUAGE_CODE_REGEX.matches(code)
}

fun isValidSummaryOutputLanguage(raw: String): Boolean {
    val code = raw.trim()
    return code == VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE || isValidStrictLanguageCode(code)
}

fun normalizeWireCustomVocabulary(raw: List<String>): List<String> {
    if (raw.isEmpty()) return emptyList()
    val seenExact = LinkedHashSet<String>()
    val out = ArrayList<String>(minOf(raw.size, VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS))
    for (entry in raw) {
        val (trimmed, err) = validateCustomVocabularyTerm(entry)
        if (err != null || trimmed == null) continue
        if (!seenExact.add(trimmed)) continue
        out.add(trimmed)
        if (out.size >= VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS) break
    }
    return out
}

fun normalizeWireSpokenLanguages(raw: List<String>): List<String> {
    if (raw.isEmpty()) return emptyList()
    val seen = HashSet<String>()
    val out = ArrayList<String>(minOf(raw.size, VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES))
    for (entry in raw) {
        val code = entry.trim()
        if (!isValidStrictLanguageCode(code)) continue
        val key = code.lowercase(Locale.ROOT)
        if (!seen.add(key)) continue
        out.add(code)
        if (out.size >= VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES) break
    }
    return out
}

fun normalizeWireSummaryOutputLanguage(raw: String?): String {
    val trimmed = raw?.trim().orEmpty()
    return if (isValidSummaryOutputLanguage(trimmed)) trimmed else VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE
}

fun VoiceVocabularySettingsDto.normalized(): VoiceVocabularySettingsDto {
    val validSummary = isValidSummaryOutputLanguage(summaryOutputLanguage.trim())
    return copy(
        customVocabulary = normalizeWireCustomVocabulary(customVocabulary),
        spokenLanguages = normalizeWireSpokenLanguages(spokenLanguages),
        summaryOutputLanguage = if (validSummary) summaryOutputLanguage.trim() else VoiceVocabularyLimits.DEFAULT_SUMMARY_OUTPUT_LANGUAGE,
        summaryOutputLanguageExplicit = validSummary && summaryOutputLanguageExplicit,
        legacyLanguage = legacyLanguage.trim(),
        updatedAt = updatedAt.trim(),
    )
}

fun splitVocabularyDraft(rawInput: String): List<String> =
    rawInput.split(BATCH_SEPARATOR_REGEX).filter { it.isNotEmpty() }

fun planVocabularyMerge(
    existing: List<String>,
    candidates: List<String>,
): VocabularyAddPlan {
    val normalizedExisting = normalizeWireCustomVocabulary(existing)
    val existingKeys = normalizedExisting.mapTo(HashSet()) { normalizeVocabularyKey(it) }
    val pendingKeys = HashSet<String>()
    val validCandidates = ArrayList<String>()
    var sawAnyNonBlank = false

    for (rawCandidate in candidates) {
        val (trimmed, err) = validateCustomVocabularyTerm(rawCandidate)
        if (err != null) {
            if (err == VocabularyValidationError.EMPTY) continue
            return VocabularyAddPlan.Invalid(err)
        }
        val value = trimmed ?: continue
        sawAnyNonBlank = true
        val key = normalizeVocabularyKey(value)
        if (key in existingKeys || !pendingKeys.add(key)) continue
        validCandidates.add(value)
    }

    if (!sawAnyNonBlank) {
        return VocabularyAddPlan.Invalid(VocabularyValidationError.EMPTY)
    }
    if (validCandidates.isEmpty()) {
        return VocabularyAddPlan.Invalid(VocabularyValidationError.DUPLICATE_ONLY)
    }

    val remaining = remainingVocabularySlots(normalizedExisting.size)
    if (remaining == 0) {
        return VocabularyAddPlan.Invalid(VocabularyValidationError.LIMIT_REACHED, remaining = 0)
    }
    if (validCandidates.size > remaining) {
        return VocabularyAddPlan.Invalid(VocabularyValidationError.EXCEEDS_LIMIT, remaining = remaining)
    }
    return VocabularyAddPlan.Valid(
        next = normalizedExisting + validCandidates,
        addedTerms = validCandidates,
    )
}

fun planVocabularyAddition(
    existing: List<String>,
    rawInput: String,
): VocabularyAddPlan {
    if (rawInput.trim().isEmpty()) {
        val strippedNewlines = rawInput.replace("\r", "").replace("\n", "")
        if (hasDisallowedVocabularyChar(strippedNewlines)) {
            return VocabularyAddPlan.Invalid(VocabularyValidationError.INVALID_CHARS)
        }
        return VocabularyAddPlan.Invalid(VocabularyValidationError.EMPTY)
    }
    return planVocabularyMerge(existing, splitVocabularyDraft(rawInput))
}

/**
 * Exact-match removal ONLY (no normalized-key case-folding fallback) so distinct
 * server-valid siblings are never inadvertently removed.
 */
fun removeVocabularyTermExact(existing: List<String>, termToRemove: String): List<String> =
    normalizeWireCustomVocabulary(existing).filter { it != termToRemove }

fun haveSameVocabularyTerms(left: List<String>, right: List<String>): Boolean {
    val normLeft = normalizeWireCustomVocabulary(left)
    val normRight = normalizeWireCustomVocabulary(right)
    if (normLeft.size != normRight.size) return false
    val rightSet = normRight.toHashSet()
    return normLeft.all { it in rightSet }
}

fun planSpokenLanguageChange(
    current: List<String>,
    code: String,
    desiredSelected: Boolean,
): SpokenLanguageChangePlan {
    val trimmed = code.trim()
    if (!isValidStrictLanguageCode(trimmed)) {
        return SpokenLanguageChangePlan.Invalid(limitReached = false)
    }
    val normCurrent = normalizeWireSpokenLanguages(current)
    val targetKey = trimmed.lowercase(Locale.ROOT)
    val existingIndex = normCurrent.indexOfFirst { it.lowercase(Locale.ROOT) == targetKey }
    if (desiredSelected) {
        if (existingIndex >= 0) {
            return SpokenLanguageChangePlan.Valid(next = normCurrent, changed = false)
        }
        if (normCurrent.size >= VoiceVocabularyLimits.MAX_SPOKEN_LANGUAGES) {
            return SpokenLanguageChangePlan.Invalid(limitReached = true)
        }
        return SpokenLanguageChangePlan.Valid(next = normCurrent + trimmed, changed = true)
    }
    if (existingIndex < 0) {
        return SpokenLanguageChangePlan.Valid(next = normCurrent, changed = false)
    }
    return SpokenLanguageChangePlan.Valid(
        next = normCurrent.filterIndexed { index, _ -> index != existingIndex },
        changed = true,
    )
}

fun normalizeWireWikiSuggestions(raw: List<VoiceVocabularyWikiSuggestionDto>): List<NormalizedWikiSuggestion> {
    if (raw.isEmpty()) return emptyList()
    val seen = HashSet<String>()
    val out = ArrayList<NormalizedWikiSuggestion>(minOf(raw.size, VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS))
    for (entry in raw) {
        if (entry.sourceKind !in WIKI_SOURCE_KIND_SET) continue
        val pageId = entry.pageId.trim()
        if (pageId.isEmpty()) continue
        val (term, err) = validateCustomVocabularyTerm(entry.term)
        if (err != null || term == null) continue
        val key = normalizeVocabularyKey(term)
        if (!seen.add(key)) continue
        val title = entry.pageTitle.trim().ifEmpty { term }
        out.add(
            NormalizedWikiSuggestion(
                term = term,
                key = key,
                sourceKind = entry.sourceKind,
                pageId = pageId,
                pageTitle = title,
                alreadyInVocabulary = entry.alreadyInVocabulary,
            ),
        )
        if (out.size >= VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS) break
    }
    return out
}

fun availableWikiSourceKinds(suggestions: List<NormalizedWikiSuggestion>): List<String> {
    val present = suggestions.mapTo(HashSet()) { it.sourceKind }
    return VoiceVocabularyLimits.WIKI_SOURCE_KINDS.filter { it in present }
}

fun filterWikiSuggestions(
    suggestions: List<NormalizedWikiSuggestion>,
    query: String,
    sourceKind: String,
): List<NormalizedWikiSuggestion> {
    val needle = goSimpleLowercase(query.trim())
    return suggestions.filter { item ->
        val kindOk = sourceKind == "all" || item.sourceKind == sourceKind
        if (!kindOk) return@filter false
        if (needle.isEmpty()) return@filter true
        goSimpleLowercase(item.term).contains(needle) || goSimpleLowercase(item.pageTitle).contains(needle)
    }
}

fun remainingVocabularySlots(existingCount: Int): Int =
    maxOf(0, VoiceVocabularyLimits.MAX_CUSTOM_VOCABULARY_TERMS - maxOf(0, existingCount))

fun canonicalizeSummaryLanguage(code: String): String {
    val lower = code.trim().lowercase(Locale.ROOT)
    return VoiceVocabularyLimits.SUMMARY_LANGUAGE_PRESETS.firstOrNull {
        it.lowercase(Locale.ROOT) == lower
    } ?: code.trim()
}

// --- Screen UiState ---

data class VoiceVocabularyUiState(
    val loading: Boolean = false,
    val loaded: Boolean = false,
    val demo: Boolean = false,
    val offline: Boolean = false,
    val settings: VoiceVocabularySettingsDto = VoiceVocabularySettingsDto(),
    val loadError: String? = null,
    val vocabularyError: String? = null,
    val spokenError: String? = null,
    val summaryError: String? = null,
    val savingVocabulary: Boolean = false,
    val savingSpokenLanguages: Boolean = false,
    val savingSummaryLanguage: Boolean = false,
    val clearConfirmSnapshot: List<String>? = null,
    val wikiSheetOpen: Boolean = false,
    val wikiLoadState: WikiSuggestionsLoadState = WikiSuggestionsLoadState.IDLE,
    val wikiSuggestions: List<NormalizedWikiSuggestion> = emptyList(),
    val wikiSearchQuery: String = "",
    val wikiSourceFilter: String = "all",
    val wikiSelectedKeys: Set<String> = emptySet(),
    val wikiImportError: String? = null,
)
