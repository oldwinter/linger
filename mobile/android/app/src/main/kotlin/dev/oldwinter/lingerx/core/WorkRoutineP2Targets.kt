package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import java.security.MessageDigest
import java.util.Base64

// --- Cross-Channel External Delivery Target Codec (P2) ---

data class NormalizedExternalTarget(
    val canonical: String,
    val display: String,
)

object RoutineExternalTargetCodec {
    // Mirrors TeamHub apps/teamhub/internal/reminder/external_delivery.go:38-41, 238-318,
    // apps/teamhub/internal/agentruntimestate/redact.go:77-97, and
    // apps/teamhub/internal/webhook/filter.go:658-742.
    private val externalTargetTokenRegex = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
    private val linearKeyRegex = Regex("^[A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*$")
    private val linearUrlRegex = Regex(
        """^https?://(?:www\.)?linear\.app/[^/\s]+/issue/([A-Za-z][A-Za-z0-9]{0,15}-[1-9][0-9]*)(?:[/?#].*)?$""",
        RegexOption.IGNORE_CASE,
    )
    private val externalSecretPrefixRegex = Regex(
        """(?i)^(?:xox[baprs]-|sk_[a-z0-9]+_|gh[pousr]_|lin_api_|whsec_|hooks\.slack\.com|bearer_)""",
    )
    private val webhookNameSecretPrefixRegex = Regex(
        """(?i)^(?:xox[abprsec]-|xapp-|th_(?:agent|run|sess|usr|api|pat)_|(?:sk|rk)_[a-z0-9]+_|gh[pousr]_|github_pat_|lin_api_|whsec_|hooks\.slack\.com|bearer[ \t]|bearer-|bearer_)""",
    )
    // Base secret patterns shared by rule/OAuth checks and external delivery
    // target validation, mirroring TeamHub runs_sanitize.go and redact.go.
    private const val SHARED_SECRET_SHAPE_PATTERN =
        """/(?:hooks/v1|webhooks|ingest)/[^\s"'`<>)}\]]+|hooks\.slack\.com/[^\s"'`<>)}\]]+|\bwh_[A-Za-z0-9_-]{8,}\b|whsec_|github_pat_|\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9_]{6,}|\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{8,}|\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{6,}|\bxox[abprsec]-[A-Za-z0-9-]{8,}\b|\bxapp-[0-9]+-[A-Za-z0-9-]{10,}\b|\bth_(?:agent|run|sess|usr|api|pat)_[A-Za-z0-9._-]{12,}\b|\bAIza[0-9A-Za-z_-]{20,}\b|\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b|\blin_api_[A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9_-]{8,}|\b(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}\b|\bbearer[ \t]+[A-Za-z0-9._~+/=-]{8,}|-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key"""

    // Shared guard for OAuth eligibility and delivery/provisioning detail
    // redaction; retains hyphenated `Bearer-` detection matching TeamHub's
    // `webhook/filter.go:containsSecretMaterial`.
    private val secretShapeRegex = Regex(
        """(?i)(?:$SHARED_SECRET_SHAPE_PATTERN|\bbearer-[A-Za-z0-9._~+/=-]+)""",
    )

    // Strictly scoped to external delivery target (`results_to_target`) token
    // validation, where Bearer requires whitespace so valid hyphenated
    // identifiers (`channel:team:bearer-updates`, `linear:BEARER-123456789`) pass.
    private val externalDeliverySecretShapeRegex = Regex(
        """(?i)(?:$SHARED_SECRET_SHAPE_PATTERN)""",
    )
    // Dedicated webhook display-name guard mirroring TeamHub
    // apps/teamhub/internal/webhook/filter.go:32-42, 658-679 family-specific
    // delimiters (including `_` as a non-alphanumeric separator for GitHub
    // and AWS token families) plus client-side token families.
    private val webhookNameSensitivePatterns: List<Regex> = listOf(
        """(?i)/(?:hooks/v1|webhooks|ingest)/[^\s"'`<>)}\]]+""",
        """(?i)hooks\.slack\.com/[^\s"'`<>)}\]]+""",
        """(?i)whsec_""",
        """(?i)github_pat_""",
        """(?i)\bwh_[A-Za-z0-9_-]{8,}\b""",
        """(?i)(?:^|[^a-z0-9])wh_[0-9a-f]{16,32}(?:$|[^a-z0-9])""",
        """(?i)(?:^|[^a-z0-9_])bearer[ \t]+[a-z0-9._~+/=-]{8,}""",
        """(?i)(?:^|[^a-z0-9_])bearer-[a-z0-9._~+/=-]+""",
        """(?i)(?:^|[^a-z0-9])akia[a-z0-9_-]{8,}""",
        """(?:^|[^A-Za-z0-9])(?:ASIA|ABIA|ACCA)[A-Z0-9]{16}(?:$|[^A-Za-z0-9])""",
        """(?i)(?:^|[^a-z0-9])(?:ghp|gho|ghu|ghs|ghr)_[a-z0-9_]{6,}""",
        """(?i)(?:^|[^a-z0-9_-])sk-(?:proj-|ant-|live-|test-)?[a-z0-9_-]{8,}""",
        """(?i)(?:^|[^a-z0-9_])(?:sk|rk)_(?:live|test)_[a-z0-9_]{6,}""",
        """(?i)\bxox[abprsec]-[a-z0-9-]{8,}\b""",
        """(?i)\bxapp-[0-9]+-[a-z0-9-]{10,}\b""",
        """(?i)\bth_(?:agent|run|sess|usr|api|pat)_[a-z0-9._-]{12,}\b""",
        """\bAIza[0-9A-Za-z_-]{20,}\b""",
        """\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]*)?\b""",
        """(?i)\blin_api_[A-Za-z0-9_-]{8,}""",
        """(?i)-----begin [a-z0-9 -]*private key|-----end [a-z0-9 -]*private key""",
    ).map { Regex(it) }
    private val basicAuthInlineRegex = Regex(
        """(?i)(?:^|[^a-z0-9_])basic[ \t]+([A-Za-z0-9+/]{4,}={0,2})(?:$|[^A-Za-z0-9+/=])""",
    )

    private const val MAX_EXTERNAL_TARGET_RUNES = 256

    private fun decodesToBasicCredentials(token: String): Boolean {
        val decoded = runCatching {
            val padded = if (token.length % 4 == 0) token else token + "=".repeat((4 - token.length % 4) % 4)
            Base64.getDecoder().decode(padded)
        }.getOrNull() ?: return false
        if (decoded.size < 3 || !decoded.contains(':'.code.toByte())) return false
        val text = String(decoded, Charsets.UTF_8)
        return text.all { ch -> ch.code >= 0x20 && ch.code != 0x7f }
    }

    private fun isLikelyOpaqueBasicToken(token: String): Boolean {
        if (token.length < 8) return false
        if (token.any { it == '+' || it == '/' || it == '=' }) return true
        val hasLower = token.any { it in 'a'..'z' }
        val hasUpper = token.any { it in 'A'..'Z' }
        val hasDigit = token.any { it in '0'..'9' }
        return (hasDigit && (hasLower || hasUpper)) || (hasLower && hasUpper)
    }

    private fun containsBasicAuthSecret(trimmed: String): Boolean {
        val lowerTrimmed = trimmed.lowercase()
        for (match in basicAuthInlineRegex.findAll(trimmed)) {
            val token = match.groupValues.getOrNull(1).orEmpty()
            if (token.isEmpty()) continue
            if (decodesToBasicCredentials(token)) return true
            val opaque = isLikelyOpaqueBasicToken(token)
            if (token.length >= 16 && opaque) return true
            if (lowerTrimmed.startsWith("basic ") &&
                trimmed.substring(6).trim() == token &&
                opaque
            ) {
                return true
            }
        }
        return false
    }

    fun containsSensitiveValue(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return false
        return secretShapeRegex.containsMatchIn(trimmed) || containsBasicAuthSecret(trimmed)
    }

    private fun containsExternalDeliverySecret(raw: String): Boolean {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) return false
        return externalDeliverySecretShapeRegex.containsMatchIn(trimmed) || containsBasicAuthSecret(trimmed)
    }

    private fun isSafeExternalTargetToken(token: String): Boolean =
        externalTargetTokenRegex.matches(token) &&
            !externalSecretPrefixRegex.containsMatchIn(token) &&
            !containsExternalDeliverySecret(token)

    fun normalize(mode: RoutineResultsToMode, raw: String): NormalizedExternalTarget? {
        val trimmed = raw.trim()
        if (trimmed.isEmpty() ||
            trimmed.codePointCount(0, trimmed.length) > MAX_EXTERNAL_TARGET_RUNES ||
            trimmed.any { it.isWhitespace() || it.isISOControl() }
        ) {
            return null
        }
        return when (mode) {
            RoutineResultsToMode.EXTERNAL_CHANNEL -> {
                val stripped = if (trimmed.startsWith("channel:", ignoreCase = true)) {
                    trimmed.substring(8)
                } else {
                    trimmed
                }.removePrefix("#")
                if (stripped.isEmpty() ||
                    stripped.contains("://") ||
                    stripped.contains('/') ||
                    stripped.contains('\\')
                ) {
                    return null
                }
                val canonicalBody = if (stripped.contains(':')) {
                    val colonIdx = stripped.indexOf(':')
                    val scope = stripped.substring(0, colonIdx)
                    val channelPart = stripped.substring(colonIdx + 1).removePrefix("#")
                    if (scope.isEmpty() ||
                        channelPart.isEmpty() ||
                        channelPart.contains(':') ||
                        !isSafeExternalTargetToken(scope) ||
                        !isSafeExternalTargetToken(channelPart)
                    ) {
                        return null
                    }
                    "$scope:$channelPart"
                } else {
                    if (!isSafeExternalTargetToken(stripped)) return null
                    stripped
                }
                val canonical = "channel:$canonicalBody"
                if (canonical.codePointCount(0, canonical.length) > MAX_EXTERNAL_TARGET_RUNES) return null
                NormalizedExternalTarget(canonical = canonical, display = canonicalBody)
            }
            RoutineResultsToMode.LINEAR_ISSUE -> {
                val stripped = if (trimmed.startsWith("linear:", ignoreCase = true)) {
                    trimmed.substring(7)
                } else {
                    trimmed
                }
                if (stripped.isEmpty()) return null
                linearUrlRegex.matchEntire(stripped)?.let { m ->
                    val key = m.groupValues[1].uppercase()
                    val canonical = "linear:$key"
                    if (canonical.codePointCount(0, canonical.length) > MAX_EXTERNAL_TARGET_RUNES) return null
                    return NormalizedExternalTarget(canonical = canonical, display = key)
                }
                val colonIdx = stripped.indexOf(':')
                val scope: String
                val issueKey: String
                if (colonIdx >= 0) {
                    scope = stripped.substring(0, colonIdx)
                    val rest = stripped.substring(colonIdx + 1)
                    if (scope.isEmpty() || rest.isEmpty() || rest.contains(':')) return null
                    if (!isSafeExternalTargetToken(scope)) return null
                    issueKey = rest.uppercase()
                } else {
                    scope = ""
                    issueKey = stripped.uppercase()
                }
                if (!linearKeyRegex.matches(issueKey)) return null
                val canonical = if (scope.isNotEmpty()) "linear:$scope:$issueKey" else "linear:$issueKey"
                if (canonical.codePointCount(0, canonical.length) > MAX_EXTERNAL_TARGET_RUNES) return null
                val display = if (scope.isNotEmpty()) "$scope:$issueKey" else issueKey
                NormalizedExternalTarget(canonical = canonical, display = display)
            }
            else -> null
        }
    }

    fun canonicalOrNull(mode: RoutineResultsToMode, raw: String): String? =
        if (mode.isExternal) normalize(mode, raw)?.canonical else null

    fun sanitizeDisplay(raw: String?, mode: RoutineResultsToMode? = null): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null
        if (mode != null && mode.isExternal) {
            return normalize(mode, trimmed)?.display
        }
        if (containsExternalDeliverySecret(trimmed)) return null
        return trimmed
            .removePrefix("channel:")
            .removePrefix("linear:")
            .trim()
            .takeIf { it.isNotEmpty() }
    }

    fun sanitizeWebhookDisplayName(raw: String?): String? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() ||
            trimmed.any { it == '\r' || it == '\n' || it == '\u0000' || it.isISOControl() } ||
            RoutineEventListenerCodec.containsRedactedMarker(trimmed) ||
            webhookNameSensitivePatterns.any { it.containsMatchIn(trimmed) } ||
            webhookNameSecretPrefixRegex.containsMatchIn(trimmed) ||
            containsBasicAuthSecret(trimmed)
        ) {
            return null
        }
        return trimmed
    }

    fun renderWebhookOptionDisplayLabel(
        rawName: String?,
        oneBasedIndex: Int,
        formatHiddenLabel: (Int) -> String,
    ): String = sanitizeWebhookDisplayName(rawName) ?: formatHiddenLabel(oneBasedIndex)

    fun sanitizeDeliveryDetail(raw: String?): String {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return ""
        val firstPass = secretShapeRegex.replace(trimmed, "[redacted]")
        return basicAuthInlineRegex.replace(firstPass) { match ->
            val token = match.groupValues.getOrNull(1).orEmpty()
            if (decodesToBasicCredentials(token) || (token.length >= 16 && isLikelyOpaqueBasicToken(token))) {
                "[redacted]"
            } else {
                match.value
            }
        }.trim()
    }
}

// --- Webhook Provisioning Multi-Target Outcome Formatter (P1-6 / F07) ---

data class RoutineWebhookProvisioningMessage(
    val text: String,
    val isError: Boolean,
)

data class RoutineProvisioningAlertItem(
    val provider: String,
    val target: String,
    val status: String,
    val statusLabel: String,
    val hint: String,
    /**
     * Stable, irreversible SHA-256 opaque key derived from normalized
     * pre-sanitization `(provider, target)`. Never rendered or logged.
     */
    val targetKey: String = RoutineWebhookProvisioningFormatter.deriveTargetKey(provider, target),
) {
    override fun toString(): String =
        "RoutineProvisioningAlertItem(provider=$provider, target=$target, status=$status, statusLabel=$statusLabel, hint=$hint)"
}

data class RoutineProvisioningAlertState(
    val routineId: String,
    val routineName: String,
    val items: List<RoutineProvisioningAlertItem>,
    val summaryText: String,
)

object RoutineWebhookProvisioningFormatter {
    private val hexDigits = charArrayOf(
        '0', '1', '2', '3', '4', '5', '6', '7',
        '8', '9', 'a', 'b', 'c', 'd', 'e', 'f',
    )

    /**
     * Derives a stable, irreversible opaque SHA-256 key from normalized
     * pre-sanitization `(provider, rawTarget)` so distinct targets whose
     * display text collapses after redaction never collide or clear each other.
     */
    fun deriveTargetKey(provider: String, rawTarget: String?): String {
        val normProvider = provider.trim().lowercase().ifEmpty { "webhook" }
        val normTarget = rawTarget?.trim()?.lowercase().orEmpty()
        val payload = "${normProvider.length}:$normProvider\u0000${normTarget.length}:$normTarget"
        val digest = MessageDigest.getInstance("SHA-256").digest(payload.toByteArray(Charsets.UTF_8))
        return buildString(digest.size * 2) {
            for (byte in digest) {
                val value = byte.toInt() and 0xff
                append(hexDigits[value ushr 4])
                append(hexDigits[value and 0x0f])
            }
        }
    }

    private fun formatSummaryText(
        items: List<RoutineProvisioningAlertItem>,
        formatEntry: (provider: String, target: String, status: String) -> String,
        formatEntryWithHint: (provider: String, target: String, status: String, hint: String) -> String,
    ): String = items.joinToString("\n") { item ->
        if (item.hint.isNotEmpty()) {
            formatEntryWithHint(item.provider, item.target, item.statusLabel, item.hint)
        } else {
            formatEntry(item.provider, item.target, item.statusLabel)
        }
    }

    fun buildAlertState(
        routineId: String,
        routineName: String,
        entries: List<RoutineWebhookProvisioningSummaryDto>,
        statusLabel: (status: String) -> String,
        formatEntry: (provider: String, target: String, status: String) -> String,
        formatEntryWithHint: (provider: String, target: String, status: String, hint: String) -> String,
    ): RoutineProvisioningAlertState? {
        if (entries.isEmpty()) return null
        val nonSuccess = entries.filter { entry ->
            val st = entry.status.trim().lowercase()
            st != "active" && st != "reused"
        }
        if (nonSuccess.isEmpty()) return null
        val items = nonSuccess.map { entry ->
            val provider = entry.provider.trim().ifEmpty { "webhook" }
            val key = deriveTargetKey(provider, entry.target)
            val target = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.target).ifEmpty { "*" }
            val normStatus = entry.status.trim().lowercase().ifEmpty { "manual_required" }
            val stLabel = statusLabel(normStatus)
            val hint = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.hint)
            RoutineProvisioningAlertItem(
                provider = provider,
                target = target,
                status = normStatus,
                statusLabel = stLabel,
                hint = hint,
                targetKey = key,
            )
        }
        return RoutineProvisioningAlertState(
            routineId = routineId,
            routineName = routineName.trim(),
            items = items,
            summaryText = formatSummaryText(items, formatEntry, formatEntryWithHint),
        )
    }

    /**
     * Reconciles unresolved provisioning alerts across multiple routines by
     * `(routineId, targetKey)` derived before display redaction:
     * - Absent/empty `entries` (e.g. metadata/rename PATCH without cadence) is a
     *   no-op on unresolved targets (only refreshing the stored routine name).
     * - Explicit success (`active` / `reused`) resolves only matching targets.
     * - Non-success outcomes upsert into that routine's alert without overwriting
     *   other routines' unresolved alerts or silently evicting older entries.
     */
    fun reconcileAlerts(
        existing: List<RoutineProvisioningAlertState>,
        routineId: String,
        routineName: String,
        entries: List<RoutineWebhookProvisioningSummaryDto>,
        statusLabel: (status: String) -> String,
        formatEntry: (provider: String, target: String, status: String) -> String,
        formatEntryWithHint: (provider: String, target: String, status: String, hint: String) -> String,
    ): List<RoutineProvisioningAlertState> {
        val cleanName = routineName.trim()
        if (entries.isEmpty()) {
            if (cleanName.isEmpty()) return existing
            return existing.map { alert ->
                if (alert.routineId == routineId && alert.routineName != cleanName) {
                    alert.copy(routineName = cleanName)
                } else {
                    alert
                }
            }
        }
        val prevForRoutine = existing.firstOrNull { it.routineId == routineId }
        val mergedByKey = LinkedHashMap<String, RoutineProvisioningAlertItem>()
        prevForRoutine?.items?.forEach { item ->
            mergedByKey[item.targetKey] = item
        }
        for (entry in entries) {
            val provider = entry.provider.trim().ifEmpty { "webhook" }
            val key = deriveTargetKey(provider, entry.target)
            val target = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.target).ifEmpty { "*" }
            val normStatus = entry.status.trim().lowercase()
            if (normStatus == "active" || normStatus == "reused") {
                mergedByKey.remove(key)
            } else {
                val resolvedStatus = normStatus.ifEmpty { "manual_required" }
                mergedByKey[key] = RoutineProvisioningAlertItem(
                    provider = provider,
                    target = target,
                    status = resolvedStatus,
                    statusLabel = statusLabel(resolvedStatus),
                    hint = RoutineExternalTargetCodec.sanitizeDeliveryDetail(entry.hint),
                    targetKey = key,
                )
            }
        }
        val mergedItems = mergedByKey.values.toList()
        if (mergedItems.isEmpty()) {
            return existing.filterNot { it.routineId == routineId }
        }
        val nextAlert = RoutineProvisioningAlertState(
            routineId = routineId,
            routineName = cleanName.ifEmpty { prevForRoutine?.routineName.orEmpty() },
            items = mergedItems,
            summaryText = formatSummaryText(mergedItems, formatEntry, formatEntryWithHint),
        )
        return if (prevForRoutine != null) {
            existing.map { if (it.routineId == routineId) nextAlert else it }
        } else {
            existing + nextAlert
        }
    }

    fun removeRoutineAlerts(
        existing: List<RoutineProvisioningAlertState>,
        routineId: String,
    ): List<RoutineProvisioningAlertState> = existing.filterNot { it.routineId == routineId }

    fun aggregateAlerts(alerts: List<RoutineProvisioningAlertState>): RoutineProvisioningAlertState? {
        if (alerts.isEmpty()) return null
        if (alerts.size == 1) return alerts.first()
        return RoutineProvisioningAlertState(
            routineId = alerts.last().routineId,
            routineName = alerts.mapNotNull { it.routineName.takeIf(String::isNotBlank) }.joinToString(" · "),
            items = alerts.flatMap { it.items },
            summaryText = alerts.joinToString("\n") { it.summaryText },
        )
    }

    fun summarize(
        entries: List<RoutineWebhookProvisioningSummaryDto>,
        statusLabel: (status: String) -> String,
        formatEntry: (provider: String, target: String, status: String) -> String,
        formatEntryWithHint: (provider: String, target: String, status: String, hint: String) -> String,
    ): RoutineWebhookProvisioningMessage? {
        val state = buildAlertState(
            routineId = "",
            routineName = "",
            entries = entries,
            statusLabel = statusLabel,
            formatEntry = formatEntry,
            formatEntryWithHint = formatEntryWithHint,
        ) ?: return null
        return RoutineWebhookProvisioningMessage(
            text = state.summaryText,
            isError = true,
        )
    }
}

// --- Full Event Catalog Localization Mapping (P2-3) ---

object RoutineEventCatalogResources {
    private val map: Map<Pair<String, String>, Int> = mapOf(
        ("slack" to "message") to R.string.work_routines_evt_slack_message,
        ("slack" to "mention") to R.string.work_routines_evt_slack_mention,
        ("slack" to "reaction") to R.string.work_routines_evt_slack_reaction,
        ("linear" to "assigned") to R.string.work_routines_evt_linear_assigned,
        ("linear" to "mentioned") to R.string.work_routines_evt_linear_mentioned,
        ("linear" to "issue_created") to R.string.work_routines_evt_linear_created,
        ("linear" to "issue_moved") to R.string.work_routines_evt_linear_moved,
        ("linear" to "issue_updated") to R.string.work_routines_evt_linear_updated,
        ("linear" to "issue_removed") to R.string.work_routines_evt_linear_removed,
        ("linear" to "comment_created") to R.string.work_routines_evt_linear_comment_created,
        ("linear" to "comment_updated") to R.string.work_routines_evt_linear_comment_updated,
        ("linear" to "comment_removed") to R.string.work_routines_evt_linear_comment_removed,
        ("github" to "workflow_finished") to R.string.work_routines_evt_github_workflow,
        ("github" to "ci_failed") to R.string.work_routines_evt_github_ci_failed,
        ("github" to "ci_passed") to R.string.work_routines_evt_github_ci_passed,
        ("github" to "ci_finished") to R.string.work_routines_evt_github_ci_finished,
        ("github" to "pr_opened") to R.string.work_routines_evt_github_pr_opened,
        ("github" to "pr_merged") to R.string.work_routines_evt_github_pr_merged,
        ("github" to "pr_closed") to R.string.work_routines_evt_github_pr_closed,
        ("github" to "pr_ready") to R.string.work_routines_evt_github_pr_ready,
        ("github" to "pr_pushed") to R.string.work_routines_evt_github_pr_pushed,
        ("github" to "pr_conflicted") to R.string.work_routines_evt_github_pr_conflicted,
        ("github" to "review") to R.string.work_routines_evt_github_review,
        ("github" to "review_comment") to R.string.work_routines_evt_github_review_comment,
        ("github" to "review_requested") to R.string.work_routines_evt_github_review_requested,
        ("github" to "comment") to R.string.work_routines_evt_github_comment,
        ("github" to "issue_opened") to R.string.work_routines_evt_github_issue_opened,
        ("github" to "issue_closed") to R.string.work_routines_evt_github_issue_closed,
        ("github" to "labeled") to R.string.work_routines_evt_github_labeled,
        ("github" to "mentioned") to R.string.work_routines_evt_github_mentioned,
        ("github" to "assigned") to R.string.work_routines_evt_github_assigned,
        ("github" to "deploy_finished") to R.string.work_routines_evt_github_deploy_finished,
        ("github" to "security_alert") to R.string.work_routines_evt_github_security_alert,
        ("webhook" to "call") to R.string.work_routines_evt_webhook_call,
        ("gmail" to "new_mail") to R.string.work_routines_evt_mail_new,
        ("outlook" to "new_mail") to R.string.work_routines_evt_mail_new,
        ("feishu_mail" to "new_mail") to R.string.work_routines_evt_mail_new,
        ("calendar" to "created") to R.string.work_routines_evt_calendar_created,
        ("calendar" to "updated") to R.string.work_routines_evt_calendar_updated,
        ("calendar" to "cancelled") to R.string.work_routines_evt_calendar_cancelled,
    )

    fun eventLabelResId(source: String, event: String): Int? =
        map[source.trim().lowercase() to event.trim().lowercase()]
}

// --- Folded Event Count Badge Formatting (P2-6) ---

fun formatFoldedEventCountBadge(
    count: Int,
    oneLabel: String,
    manyFormat: (Int) -> String,
): String? = when {
    count <= 0 -> null
    count == 1 -> oneLabel
    else -> manyFormat(count)
}
