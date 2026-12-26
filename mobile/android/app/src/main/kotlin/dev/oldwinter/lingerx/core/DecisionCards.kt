package dev.oldwinter.lingerx.core

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.ui.graphics.ImageBitmap
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.net.URI
import java.time.Duration
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Locale
import kotlin.math.ceil

private const val MAX_CLI_ACTION_DIFF_DISPLAY = 50
private const val MAX_CLI_ACTION_RATIONALE_RUNES = 240
private const val MAX_CLI_ACTION_SUMMARY_RUNES = 240
private const val MAX_CLI_ACTION_CODE_RUNES = 96
private const val MAX_CLI_ACTION_DOMAIN_RUNES = 48
private const val CLI_ACTION_WARN_WINDOW_SECONDS = 10L * 60L
private const val CLI_ACTION_URGENT_WINDOW_SECONDS = 2L * 60L

/** All 14 TeamHub decision card kinds plus fail-closed [UNKNOWN]. */
enum class DecisionKind(val wireName: String) {
    RUNTIME_PERMISSION("runtime_permission"),
    CONNECTOR_WRITE("connector_write"),
    QUESTION("question"),
    AGENT_CHANGE("agent_change"),
    ROOM_CREATION("room_creation"),
    CONNECTION_AUTH("connection_auth"),
    PROVIDER_KEY("provider_key"),
    SEARCH_KEY("search_key"),
    BROWSER_CONNECTION("browser_connection"),
    COMPUTER_PERMISSION("computer_permission"),
    PROFILE_SETUP_APPS("profile_setup_apps"),
    PROFILE_SETUP_SOURCES("profile_setup_sources"),
    EXTERNAL_ACCESS_REQUEST("external_access_request"),
    CLI_ACTION_CONFIRMATION("cli_action_confirmation"),
    UNKNOWN("unknown"),
    ;

    companion object {
        fun fromWire(raw: String): DecisionKind {
            val normalized = raw.trim().lowercase(Locale.ROOT)
            return entries.firstOrNull { it != UNKNOWN && it.wireName == normalized } ?: UNKNOWN
        }
    }
}

/** Decision verbs accepted by TeamHub `POST /v0/decisions/:id`. */
object DecisionVerb {
    const val APPROVE: String = DecisionCommand.APPROVE
    const val DENY: String = DecisionCommand.DENY
    const val SUBMIT: String = "submit"
    const val CONNECTED: String = "connected"
    const val DONE: String = "done"
    const val SKIPPED: String = "skipped"
}

/** Urgency tone for expiry countdown chips on pending cards. */
enum class ExpiryUrgency {
    NEUTRAL,
    WARNING,
    DANGER,
}

data class ExpiryCountdown(
    val minutesRemaining: Int,
    val underOneMinute: Boolean,
    val urgency: ExpiryUrgency,
)

data class RuntimePermissionPageModel(
    val url: String = "",
    val title: String? = null,
    val targetName: String? = null,
    val targetRole: String? = null,
)

data class RuntimePermissionScreenshotModel(
    val url: String = "",
    val width: Int = 0,
    val height: Int = 0,
)

data class RuntimePermissionScriptModel(
    val path: String = "",
    val body: String = "",
    val sha256: String? = null,
)

data class RuntimePermissionComputerAppModel(
    val bundleId: String = "",
    val appName: String = "",
    val computerId: String = "",
    val canRemember: Boolean = false,
)

data class ConnectorConfirmationFieldModel(
    val label: String,
    val value: String,
)

data class ConnectorConfirmationMessageModel(
    val format: String = "",
    val to: List<String> = emptyList(),
    val cc: List<String> = emptyList(),
    val bcc: List<String> = emptyList(),
    val subject: String? = null,
    val destination: String? = null,
    val body: String = "",
    val attachments: List<String> = emptyList(),
)

data class DecisionQuestionOptionModel(
    val id: String,
    val label: String,
)

data class DecisionQuestionModel(
    val id: String,
    val prompt: String,
    val input: String = "",
    val options: List<DecisionQuestionOptionModel> = emptyList(),
) {
    val isMultiSelect: Boolean
        get() {
            val lower = input.lowercase(Locale.ROOT)
            return lower.contains("multi") || lower.contains("check")
        }
}

data class AgentChangeDiffModel(
    val field: String,
    val before: String?,
    val after: String,
)

data class CliActionDiffItemModel(
    val rawField: String,
    val before: String,
    val after: String,
)

/** Authoritative client-side metadata for the 16 canonical Tier C CLI action codes. */
data class CliActionCatalogEntry(
    val canonicalCode: String,
    val defaultCritical: Boolean = false,
    val securityDowngrade: Boolean = false,
    val irreversible: Boolean = false,
)

object CliActionCatalog {
    val entries: Map<String, CliActionCatalogEntry> = mapOf(
        "privacy.policy.downgrade" to CliActionCatalogEntry(
            canonicalCode = "privacy.policy.downgrade",
            defaultCritical = true,
            securityDowngrade = true,
        ),
        "privacy.glossary.remove_or_clear" to CliActionCatalogEntry(
            canonicalCode = "privacy.glossary.remove_or_clear",
            defaultCritical = true,
            securityDowngrade = true,
            irreversible = true,
        ),
        "privacy.vault.clear" to CliActionCatalogEntry(
            canonicalCode = "privacy.vault.clear",
            defaultCritical = true,
            irreversible = true,
        ),
        "models.download" to CliActionCatalogEntry(canonicalCode = "models.download"),
        "models.remove" to CliActionCatalogEntry(
            canonicalCode = "models.remove",
            defaultCritical = true,
            irreversible = true,
        ),
        "models.load.force_memory" to CliActionCatalogEntry(
            canonicalCode = "models.load.force_memory",
            defaultCritical = true,
        ),
        "models.kit.apply" to CliActionCatalogEntry(canonicalCode = "models.kit.apply"),
        "models.source.switch" to CliActionCatalogEntry(
            canonicalCode = "models.source.switch",
            defaultCritical = true,
            securityDowngrade = true,
        ),
        "models.magpie.takeover" to CliActionCatalogEntry(
            canonicalCode = "models.magpie.takeover",
            defaultCritical = true,
        ),
        "models.magpie.restore" to CliActionCatalogEntry(canonicalCode = "models.magpie.restore"),
        "widgets.desktop_pin" to CliActionCatalogEntry(
            canonicalCode = "widgets.desktop_pin",
            defaultCritical = true,
        ),
        "room.archive" to CliActionCatalogEntry(canonicalCode = "room.archive"),
        "prefs.security.change" to CliActionCatalogEntry(
            canonicalCode = "prefs.security.change",
            defaultCritical = true,
            securityDowngrade = true,
        ),
    )

    fun normalizeCode(raw: String): String {
        val cleaned = sanitizeCodeString(raw)
        return when (cleaned) {
            "privacy.mode.downgrade" -> "privacy.policy.downgrade"
            "privacy.vault.purge" -> "privacy.vault.clear"
            else -> cleaned
        }
    }

    fun lookup(raw: String): CliActionCatalogEntry? = entries[normalizeCode(raw)]

    private fun sanitizeCodeString(raw: String): String {
        val sb = StringBuilder(raw.length)
        var i = 0
        while (i < raw.length) {
            val cp = raw.codePointAt(i)
            i += Character.charCount(cp)
            if (!isUnsafeCliActionCodePoint(cp)) {
                sb.appendCodePoint(cp)
            }
        }
        return truncateCodePoints(sb.toString().trim().lowercase(Locale.ROOT), MAX_CLI_ACTION_CODE_RUNES, ellipsis = false)
    }
}

/** Sealed per-kind decoded payloads for all 14 TeamHub decision cards plus [UnknownPayload]. */
sealed interface DecisionCardPayload {
    data class RuntimePermission(
        val kind: String = "",
        val tool: String = "",
        val title: String = "",
        val rationale: String = "",
        val input: String = "",
        val cwd: String? = null,
        val patch: String? = null,
        val page: RuntimePermissionPageModel? = null,
        val screenshot: RuntimePermissionScreenshotModel? = null,
        val script: RuntimePermissionScriptModel? = null,
        val computerApp: RuntimePermissionComputerAppModel? = null,
    ) : DecisionCardPayload {
        val hasExpandableDetails: Boolean
            get() {
                val trimmedInput = input.trim()
                return !patch.isNullOrBlank() ||
                    (script != null && (script.path.isNotBlank() || script.body.isNotBlank())) ||
                    rationale.isNotBlank() ||
                    (trimmedInput.isNotEmpty() && (trimmedInput.contains('\n') || trimmedInput.length > 48))
            }

        val everydayDetails: EverydayRuntimePermissionDetails
            get() = EverydayRuntimePermissionDetails(
                tool = tool.trim(),
                input = input.trim(),
                cwd = cwd?.trim().orEmpty(),
                patch = patch?.trim().orEmpty(),
                rationale = rationale.trim(),
                hasScript = script != null && (script.path.isNotBlank() || script.body.isNotBlank()),
            )
    }

    data class EverydayRuntimePermissionDetails(
        val tool: String,
        val input: String,
        val cwd: String,
        val patch: String,
        val rationale: String,
        val hasScript: Boolean,
    ) {
        val hasTechnicalDetails: Boolean
            get() = tool.isNotEmpty() || input.isNotEmpty() || cwd.isNotEmpty() ||
                patch.isNotEmpty() || hasScript || rationale.isNotEmpty()

        val hasCommandOrCwdBox: Boolean
            get() = input.isNotEmpty() || cwd.isNotEmpty()

        val isFileChangeSummary: Boolean
            get() = patch.isNotEmpty()
    }

    data class ConnectorWrite(
        val kind: String = "",
        val app: String = "",
        val account: String = "",
        val tool: String = "",
        val title: String = "",
        val input: String = "",
        val canRemember: Boolean = false,
        val fields: List<ConnectorConfirmationFieldModel> = emptyList(),
        val message: ConnectorConfirmationMessageModel? = null,
        val editableBody: Boolean = false,
    ) : DecisionCardPayload

    data class Question(
        val questions: List<DecisionQuestionModel> = emptyList(),
    ) : DecisionCardPayload

    data class AgentChange(
        val action: String = "",
        val agentName: String = "",
        val targetActorId: String? = null,
        val changes: List<AgentChangeDiffModel> = emptyList(),
    ) : DecisionCardPayload

    data class RoomCreation(
        val name: String = "",
        val description: String? = null,
        val memberIds: List<String> = emptyList(),
        val originRoomId: String = "",
        val createdRoomId: String? = null,
    ) : DecisionCardPayload {
        val requiresDenyReason: Boolean get() = true
    }

    data class ConnectionAuth(
        val appKey: String = "",
        val account: String? = null,
        val connectionId: String? = null,
    ) : DecisionCardPayload

    data class ProviderKey(
        val appKey: String? = null,
    ) : DecisionCardPayload

    data class SearchKey(
        val backend: String = "",
        val origin: String = "",
        val reason: String = "",
    ) : DecisionCardPayload

    data class BrowserConnection(
        val computerId: String = "",
    ) : DecisionCardPayload

    data class ComputerPermission(
        val computerId: String = "",
        val subject: String = "",
        val permissions: List<String> = emptyList(),
        val reason: String? = null,
        val legacyCommand: String? = null,
        val legacyCwd: String? = null,
        val legacyDiff: String? = null,
    ) : DecisionCardPayload

    data class ProfileSetupApps(
        val apps: List<String> = emptyList(),
        val moreApps: List<String> = emptyList(),
    ) : DecisionCardPayload

    data class ProfileSetupSources(
        val apps: List<String> = emptyList(),
        val moreApps: List<String> = emptyList(),
    ) : DecisionCardPayload

    data class ExternalAccessRequest(
        val prompt: String = "",
        val agentActorId: String = "",
        val agentDisplayName: String = "",
        val provider: String = "",
        val workspaceId: String = "",
        val workspaceName: String = "",
        val externalUserId: String = "",
        val externalDisplayName: String = "",
        val channelId: String = "",
        val threadId: String = "",
        val externalUrl: String = "",
        val messagePreview: String = "",
    ) : DecisionCardPayload {
        val workspaceDisplay: String
            get() = when {
                workspaceName.isNotEmpty() && workspaceName != workspaceId && workspaceId.isNotEmpty() ->
                    "$workspaceName ($workspaceId)"
                workspaceName.isNotEmpty() -> workspaceName
                else -> workspaceId
            }

        val requesterDisplay: String
            get() = when {
                externalDisplayName.isEmpty() -> externalUserId
                externalUserId.isNotEmpty() && externalUserId != externalDisplayName ->
                    "$externalDisplayName ($externalUserId)"
                else -> externalDisplayName
            }

        val threadDisplay: String
            get() = listOf(channelId, threadId).filter { it.isNotEmpty() }.joinToString(" · ")
    }

    /**
     * Tier C server-frozen CLI action confirmation model.
     * Enforces commit 0e53c2386 fail-closed invariants:
     * - [parseValid] requires valid JSON object + non-empty actionCode, domain, and actionDigest.
     * - [canRemember] is permanently false regardless of server payload.
     * - Unknown action codes and invalid payloads fail closed to [critical] = true, [requiresTwoStep] = true.
     * - Display text is sanitized against Bidi/C1/control characters; Layer 3 rationale is plain text only.
     */
    data class CliActionConfirmation(
        val parseValid: Boolean,
        val actionCode: String,
        val canonicalActionCode: String,
        val isKnownAction: Boolean,
        val domain: String,
        val actionDigest: String,
        val riskLevel: String,
        val critical: Boolean,
        val requiresTwoStep: Boolean,
        val securityDowngrade: Boolean,
        val irreversible: Boolean,
        val targetSummary: String,
        val commandPreview: String,
        val frozenDiff: List<CliActionDiffItemModel>,
        val agentRationale: String,
        val canRemember: Boolean = false,
    ) : DecisionCardPayload

    data class UnknownPayload(
        val rawKind: String,
        val malformedReason: String? = null,
    ) : DecisionCardPayload
}

/**
 * Decoded decision card paired with its fail-closed [renderable] gate and expiry/owner rules.
 * Whenever [renderable] is false, the UI MUST NOT display an Approve CTA or dispatch an approval.
 */
data class DecodedDecisionCard(
    val raw: DecisionCardDto,
    val kind: DecisionKind,
    val payload: DecisionCardPayload,
    val renderable: Boolean,
    val expiresAtInstant: Instant?,
    val hasMalformedExpiresAt: Boolean = false,
) {
    fun effectiveStatus(now: Instant = Instant.now()): String {
        if (isPendingStatus(raw.status)) {
            if (kind == DecisionKind.CLI_ACTION_CONFIRMATION && hasMalformedExpiresAt) {
                return "expired"
            }
            if (expiresAtInstant != null && !now.isBefore(expiresAtInstant)) {
                return "expired"
            }
        }
        return raw.status
    }

    fun isPending(now: Instant = Instant.now()): Boolean = isPendingStatus(effectiveStatus(now))

    fun isExpired(now: Instant = Instant.now()): Boolean =
        effectiveStatus(now).trim().equals("expired", ignoreCase = true)

    fun isExpiredByClock(now: Instant = Instant.now()): Boolean =
        isPendingStatus(raw.status) && !isPending(now)

    /**
     * Enforces fail-closed Sponsor ownership on Tier C cli_action_confirmation cards:
     * both active actor ID and card decision_owner ID must be non-empty and identical.
     */
    fun canDecideOwner(currentActorId: String): Boolean {
        if (kind != DecisionKind.CLI_ACTION_CONFIRMATION) return true
        val cur = currentActorId.trim()
        val owner = raw.decisionOwner.id.trim()
        return cur.isNotEmpty() && owner.isNotEmpty() && cur == owner
    }

    /** Fail-closed gate for rendering or dispatching any approval / positive decision. */
    fun canApprove(currentActorId: String, now: Instant = Instant.now()): Boolean =
        renderable && isPending(now) && canDecideOwner(currentActorId)

    /** Safe deny gate: verified owner may still deny a malformed Tier C request once. */
    fun canDeny(currentActorId: String, now: Instant = Instant.now()): Boolean =
        isPending(now) && canDecideOwner(currentActorId)

    val requiresTwoStepApprove: Boolean
        get() = when (val p = payload) {
            is DecisionCardPayload.CliActionConfirmation -> p.requiresTwoStep
            else -> false
        }

    fun expiryCountdown(now: Instant = Instant.now()): ExpiryCountdown? {
        val exp = expiresAtInstant ?: return null
        if (!now.isBefore(exp)) return null
        val remSec = Duration.between(now, exp).seconds.coerceAtLeast(0L)
        return when {
            remSec < 60L -> ExpiryCountdown(
                minutesRemaining = 1,
                underOneMinute = true,
                urgency = ExpiryUrgency.DANGER,
            )
            remSec <= CLI_ACTION_URGENT_WINDOW_SECONDS -> ExpiryCountdown(
                minutesRemaining = ceil(remSec / 60.0).toInt().coerceAtLeast(1),
                underOneMinute = false,
                urgency = ExpiryUrgency.DANGER,
            )
            remSec <= CLI_ACTION_WARN_WINDOW_SECONDS -> ExpiryCountdown(
                minutesRemaining = ceil(remSec / 60.0).toInt().coerceAtLeast(1),
                underOneMinute = false,
                urgency = ExpiryUrgency.WARNING,
            )
            else -> ExpiryCountdown(
                minutesRemaining = ceil(remSec / 60.0).toInt().coerceAtLeast(1),
                underOneMinute = false,
                urgency = ExpiryUrgency.NEUTRAL,
            )
        }
    }

    /** Delay in ms until the next countdown/expiry transition, or null if not pending/no expiry. */
    fun nextExpirationTickDelayMs(now: Instant = Instant.now()): Long? {
        if (!isPending(now)) return null
        val exp = expiresAtInstant ?: return null
        if (!now.isBefore(exp)) return null
        val remMs = Duration.between(now, exp).toMillis()
        if (remMs <= 60_000L) return remMs.coerceAtLeast(25L)
        val warnMs = CLI_ACTION_WARN_WINDOW_SECONDS * 1000L
        if (remMs <= warnMs) {
            val prevMinuteMs = ((remMs - 1L) / 60_000L) * 60_000L
            return (remMs - prevMinuteMs).coerceAtLeast(25L)
        }
        return (remMs - warnMs).coerceAtLeast(25L)
    }

    /**
     * Resolves a safe requester display name for cards, banners, and snoozed rows.
     * Tier C cards strip control/Bidi characters to prevent spoofing.
     */
    fun safeRequesterDisplayName(fallback: String = ""): String {
        if (kind == DecisionKind.CLI_ACTION_CONFIRMATION) {
            val primary = sanitizeCliActionSingleLine(raw.requester.displayName, 80)
            if (primary.isNotEmpty()) return primary
            return sanitizeCliActionSingleLine(fallback, 80)
        }
        return raw.requester.displayName.ifBlank { fallback }
    }

    /**
     * Resolves a display summary for non-Tier-C cards, returning null for Tier C cards
     * so callers MUST render the authoritative localized action title and never fall back
     * to untrusted [DecisionCardDto.title] or [DecisionCardDto.intent].
     */
    fun safeNonCliSummary(preferCommand: Boolean = false): String? {
        if (kind == DecisionKind.CLI_ACTION_CONFIRMATION) return null
        if (preferCommand) {
            raw.extractedCommand()?.let { return it }
        }
        return raw.title.ifBlank { raw.intent }
    }
}

sealed interface DecisionAnswerSubmission {
    data class Single(val value: String) : DecisionAnswerSubmission
    data class Multi(val values: List<String>) : DecisionAnswerSubmission
}

/** Complete decision submission covering all 14 TeamHub decision card kinds. */
data class DecisionSubmission(
    val decision: String,
    val expectedVersion: Long,
    val comment: String? = null,
    val connectionId: String? = null,
    val remember: Boolean = false,
    val approvalScope: String? = null,
    val answers: Map<String, DecisionAnswerSubmission> = emptyMap(),
    val links: List<String> = emptyList(),
    val editedBody: String? = null,
    val expectedDigest: String? = null,
    val outbound: Boolean = false,
) {
    /**
     * Enforces fail-closed gates before any submission is sent to corebridge.
     * Returns null if the action is forbidden (expired, non-owner, unrenderable approve, etc.).
     */
    fun sanitizedFor(
        decoded: DecodedDecisionCard,
        currentActorId: String,
        now: Instant = Instant.now(),
    ): DecisionSubmission? {
        if (decoded.isExpired(now)) return null
        val verb = decision.trim().lowercase(Locale.ROOT)
        if (verb.isEmpty()) return null
        val isDenyVerb = verb == DecisionVerb.DENY || verb == DecisionVerb.SKIPPED
        if (!isDenyVerb && !decoded.canApprove(currentActorId, now)) {
            return null
        }
        if (isDenyVerb && !decoded.canDeny(currentActorId, now)) {
            return null
        }
        val connector = decoded.payload as? DecisionCardPayload.ConnectorWrite
        if (connector?.kind == "message") {
            val card = decoded.raw
            if (expectedVersion != card.version || card.version <= 0 || currentActorId.isBlank() ||
                currentActorId != card.decisionOwner.id || card.decisionId.isBlank()
            ) return null
            if (verb != DecisionVerb.APPROVE && verb != DecisionVerb.DENY) return null
            if (expectedDigest != null && expectedDigest != card.payloadDigest) return null
            if (!isDenyVerb) {
                if (card.payloadDigest != null && !card.validDigest()) return null
                if (!connector.hasRecipient()) return null
            }
            if (editedBody != null && (isDenyVerb || remember || !connector.editableBody || !card.validDigest() ||
                    editedBody.isBlank() || editedBody.length > 20_000 || '\u0000' in editedBody)
            ) return null
            return copy(
                decision = verb, outbound = true,
                expectedDigest = card.payloadDigest?.takeIf { card.validDigest() },
            )
        }
        if (outbound || editedBody != null || expectedDigest != null) return null
        if (decoded.kind == DecisionKind.CLI_ACTION_CONFIRMATION) {
            if (verb != DecisionVerb.APPROVE && verb != DecisionVerb.DENY) return null
            return copy(
                decision = verb,
                remember = false,
                approvalScope = null,
            )
        }
        return copy(decision = verb)
    }

    fun toCoreBridgePayload(roomId: String, decisionId: String): JsonObject = buildJsonObject {
        put("room_id", roomId)
        put("decision_id", decisionId)
        put("decision", decision)
        put(
            "request",
            buildJsonObject {
                put("decision", decision)
                put("expected_version", expectedVersion)
                expectedDigest?.let { put("expected_payload_digest", it) }
                editedBody?.let { put("edited_body", it) }
                comment?.trim()?.takeIf { it.isNotEmpty() }?.let { put("comment", it) }
                connectionId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("connection_id", it) }
                if (remember) put("remember", true)
                approvalScope?.trim()?.takeIf { it.isNotEmpty() }?.let { put("approval_scope", it) }
                if (answers.isNotEmpty()) {
                    put(
                        "answers",
                        buildJsonObject {
                            answers.forEach { (qId, ans) ->
                                when (ans) {
                                    is DecisionAnswerSubmission.Single -> put(qId, ans.value)
                                    is DecisionAnswerSubmission.Multi -> put(
                                        qId,
                                        buildJsonArray {
                                            ans.values.distinct().forEach { add(JsonPrimitive(it)) }
                                        },
                                    )
                                }
                            }
                        },
                    )
                }
                if (links.isNotEmpty()) {
                    put(
                        "links",
                        buildJsonArray {
                            links.map { it.trim() }.filter { it.isNotEmpty() }.forEach { add(JsonPrimitive(it)) }
                        },
                    )
                }
            },
        )
    }
}

/** Decodes [DecisionCardDto] into a typed [DecodedDecisionCard] with fail-closed gates. */
fun DecisionCardDto.decodeTyped(): DecodedDecisionCard {
    val kind = DecisionKind.fromWire(this.kind)
    val rawExpiresAt = this.expiresAt?.trim().orEmpty()
    val expiresInstant = parseDecisionInstant(rawExpiresAt)
    val malformedExpires = rawExpiresAt.isNotEmpty() && expiresInstant == null
    return when (kind) {
        DecisionKind.CLI_ACTION_CONFIRMATION -> {
            val cli = parseCliActionConfirmation(this.cliActionConfirmation)
            DecodedDecisionCard(
                raw = this,
                kind = kind,
                payload = cli,
                renderable = cli.parseValid,
                expiresAtInstant = expiresInstant,
                hasMalformedExpiresAt = malformedExpires,
            )
        }

        DecisionKind.UNKNOWN -> DecodedDecisionCard(
            raw = this,
            kind = DecisionKind.UNKNOWN,
            payload = DecisionCardPayload.UnknownPayload(rawKind = this.kind),
            renderable = false,
            expiresAtInstant = expiresInstant,
            hasMalformedExpiresAt = malformedExpires,
        )

        DecisionKind.RUNTIME_PERMISSION -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.runtimePermission,
            expiresAtInstant = expiresInstant,
            parser = ::parseRuntimePermission,
        )

        DecisionKind.CONNECTOR_WRITE -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.connectorWrite,
            expiresAtInstant = expiresInstant,
            parser = ::parseConnectorWrite,
        )

        DecisionKind.QUESTION -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.question,
            expiresAtInstant = expiresInstant,
            parser = ::parseQuestion,
        )

        DecisionKind.AGENT_CHANGE -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.agentChange,
            expiresAtInstant = expiresInstant,
            parser = ::parseAgentChange,
        )

        DecisionKind.ROOM_CREATION -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.roomCreation,
            expiresAtInstant = expiresInstant,
            parser = ::parseRoomCreation,
        )

        DecisionKind.CONNECTION_AUTH -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.connectionAuth,
            expiresAtInstant = expiresInstant,
            parser = ::parseConnectionAuth,
        )

        DecisionKind.PROVIDER_KEY -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.providerKey,
            expiresAtInstant = expiresInstant,
            parser = ::parseProviderKey,
        )

        DecisionKind.SEARCH_KEY -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.searchKey,
            expiresAtInstant = expiresInstant,
            parser = ::parseSearchKey,
        )

        DecisionKind.BROWSER_CONNECTION -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.browserConnection,
            expiresAtInstant = expiresInstant,
            parser = ::parseBrowserConnection,
        )

        DecisionKind.COMPUTER_PERMISSION -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.computerPermission,
            expiresAtInstant = expiresInstant,
            parser = ::parseComputerPermission,
        )

        DecisionKind.PROFILE_SETUP_APPS -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.profileSetup,
            expiresAtInstant = expiresInstant,
            parser = { obj ->
                DecisionCardPayload.ProfileSetupApps(
                    apps = obj.stringList("apps"),
                    moreApps = obj.stringList("more_apps"),
                )
            },
        )

        DecisionKind.PROFILE_SETUP_SOURCES -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.profileSetup,
            expiresAtInstant = expiresInstant,
            parser = { obj ->
                DecisionCardPayload.ProfileSetupSources(
                    apps = obj.stringList("apps"),
                    moreApps = obj.stringList("more_apps"),
                )
            },
        )

        DecisionKind.EXTERNAL_ACCESS_REQUEST -> decodeObjectOrFailClosed(
            raw = this,
            kind = kind,
            element = this.externalAccessRequest,
            expiresAtInstant = expiresInstant,
            parser = ::parseExternalAccessRequest,
        )
    }
}

private fun decodeObjectOrFailClosed(
    raw: DecisionCardDto,
    kind: DecisionKind,
    element: JsonElement?,
    expiresAtInstant: Instant?,
    parser: (JsonObject) -> DecisionCardPayload,
): DecodedDecisionCard {
    if (element != null && element !is JsonNull && element !is JsonObject) {
        return DecodedDecisionCard(
            raw = raw,
            kind = kind,
            payload = DecisionCardPayload.UnknownPayload(
                rawKind = raw.kind,
                malformedReason = "expected_json_object",
            ),
            renderable = false,
            expiresAtInstant = expiresAtInstant,
        )
    }
    val obj = element as? JsonObject ?: JsonObject(emptyMap())
    return DecodedDecisionCard(
        raw = raw,
        kind = kind,
        payload = parser(obj),
        renderable = true,
        expiresAtInstant = expiresAtInstant,
    )
}

private fun parseRuntimePermission(obj: JsonObject): DecisionCardPayload.RuntimePermission {
    val pageObj = obj["page"] as? JsonObject
    val shotObj = obj["screenshot"] as? JsonObject
    val scriptObj = obj["script"] as? JsonObject
    val appObj = obj["computer_app"] as? JsonObject
    return DecisionCardPayload.RuntimePermission(
        kind = obj.str("kind"),
        tool = obj.str("tool"),
        title = obj.str("title"),
        rationale = obj.str("rationale"),
        input = obj.firstNonBlankStr("input", "command", "cmd", "action"),
        cwd = obj.nullableStr("cwd"),
        patch = obj.firstNonBlankStr("patch", "diff", "preview").takeIf { it.isNotEmpty() },
        page = pageObj?.let {
            RuntimePermissionPageModel(
                url = it.str("url"),
                title = it.nullableStr("title"),
                targetName = it.nullableStr("target_name"),
                targetRole = it.nullableStr("target_role"),
            )
        },
        screenshot = shotObj?.let {
            RuntimePermissionScreenshotModel(
                url = it.str("url"),
                width = (it["width"] as? JsonPrimitive)?.intOrNull ?: 0,
                height = (it["height"] as? JsonPrimitive)?.intOrNull ?: 0,
            )
        }?.takeIf { it.url.isNotBlank() },
        script = scriptObj?.let {
            RuntimePermissionScriptModel(
                path = it.str("path"),
                body = (it["body"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                sha256 = it.nullableStr("sha256"),
            )
        }?.takeIf { it.path.isNotBlank() || it.body.isNotBlank() },
        computerApp = appObj?.let {
            RuntimePermissionComputerAppModel(
                bundleId = it.str("bundle_id"),
                appName = it.str("app_name"),
                computerId = it.str("computer_id"),
                canRemember = (it["can_remember"] as? JsonPrimitive)?.booleanOrNull ?: false,
            )
        },
    )
}

private fun parseConnectorWrite(obj: JsonObject): DecisionCardPayload.ConnectorWrite {
    val msgObj = obj["message"] as? JsonObject
    val fieldsArr = obj["fields"] as? JsonArray
    val fields = fieldsArr?.mapNotNull { el ->
        val fObj = el as? JsonObject ?: return@mapNotNull null
        val label = fObj.str("label")
        val value = fObj.str("value")
        if (label.isEmpty() && value.isEmpty()) null else ConnectorConfirmationFieldModel(label, value)
    }.orEmpty()
    return DecisionCardPayload.ConnectorWrite(
        kind = obj.str("kind"),
        app = obj.str("app"),
        account = obj.str("account"),
        tool = obj.str("tool"),
        title = obj.str("title"),
        input = obj.str("input"),
        canRemember = (obj["can_remember"] as? JsonPrimitive)?.booleanOrNull ?: false,
        fields = fields,
        editableBody = (obj["editable_body"] as? JsonPrimitive)?.booleanOrNull == true,
        message = msgObj?.let {
            ConnectorConfirmationMessageModel(
                format = it.str("format"),
                to = it.stringList("to"),
                cc = it.stringList("cc"),
                bcc = it.stringList("bcc"),
                subject = it.nullableStr("subject"),
                destination = it.nullableStr("destination"),
                body = (it["body"] as? JsonPrimitive)?.contentOrNull.orEmpty(),
                attachments = it.stringList("attachments"),
            )
        },
    )
}

private fun parseQuestion(obj: JsonObject): DecisionCardPayload.Question {
    val qArr = obj["questions"] as? JsonArray ?: return DecisionCardPayload.Question()
    val questions = qArr.mapIndexedNotNull { idx, el ->
        val qObj = el as? JsonObject ?: return@mapIndexedNotNull null
        val id = qObj.str("id").ifBlank { "q_$idx" }
        val prompt = qObj.str("prompt")
        val input = qObj.str("input")
        val opts = (qObj["options"] as? JsonArray)?.mapNotNull { oEl ->
            val oObj = oEl as? JsonObject ?: return@mapNotNull null
            val optId = oObj.str("id")
            val label = oObj.str("label").ifBlank { optId }
            if (optId.isEmpty() && label.isEmpty()) null else DecisionQuestionOptionModel(optId.ifEmpty { label }, label)
        }.orEmpty()
        DecisionQuestionModel(id = id, prompt = prompt, input = input, options = opts)
    }
    return DecisionCardPayload.Question(questions = questions)
}

private fun parseAgentChange(obj: JsonObject): DecisionCardPayload.AgentChange {
    val changes = (obj["changes"] as? JsonArray)?.mapNotNull { el ->
        val cObj = el as? JsonObject ?: return@mapNotNull null
        val field = cObj.str("field")
        val before = cObj.nullableStr("before")
        val after = cObj.str("after")
        if (field.isEmpty() && before.isNullOrEmpty() && after.isEmpty()) {
            null
        } else {
            AgentChangeDiffModel(field = field, before = before, after = after)
        }
    }.orEmpty()
    return DecisionCardPayload.AgentChange(
        action = obj.str("action"),
        agentName = obj.str("agent_name"),
        targetActorId = obj.nullableStr("target_actor_id"),
        changes = changes,
    )
}

private fun parseRoomCreation(obj: JsonObject): DecisionCardPayload.RoomCreation =
    DecisionCardPayload.RoomCreation(
        name = obj.str("name"),
        description = obj.nullableStr("description"),
        memberIds = obj.stringList("member_ids"),
        originRoomId = obj.str("origin_room_id"),
        createdRoomId = obj.nullableStr("created_room_id"),
    )

private fun parseConnectionAuth(obj: JsonObject): DecisionCardPayload.ConnectionAuth =
    DecisionCardPayload.ConnectionAuth(
        appKey = obj.str("app_key"),
        account = obj.nullableStr("account"),
        connectionId = obj.nullableStr("connection_id"),
    )

private fun parseProviderKey(obj: JsonObject): DecisionCardPayload.ProviderKey =
    DecisionCardPayload.ProviderKey(appKey = obj.nullableStr("app_key"))

private fun parseSearchKey(obj: JsonObject): DecisionCardPayload.SearchKey =
    DecisionCardPayload.SearchKey(
        backend = obj.str("backend"),
        origin = obj.str("origin"),
        reason = obj.str("reason"),
    )

private fun parseBrowserConnection(obj: JsonObject): DecisionCardPayload.BrowserConnection =
    DecisionCardPayload.BrowserConnection(computerId = obj.str("computer_id"))

private fun parseComputerPermission(obj: JsonObject): DecisionCardPayload.ComputerPermission =
    DecisionCardPayload.ComputerPermission(
        computerId = obj.str("computer_id"),
        subject = obj.str("subject"),
        permissions = obj.stringList("permissions"),
        reason = obj.nullableStr("reason"),
        legacyCommand = obj.firstNonBlankStr("input", "command", "cmd").takeIf { it.isNotEmpty() },
        legacyCwd = obj.nullableStr("cwd"),
        legacyDiff = obj.firstNonBlankStr("patch", "diff").takeIf { it.isNotEmpty() },
    )

private fun parseExternalAccessRequest(obj: JsonObject): DecisionCardPayload.ExternalAccessRequest =
    DecisionCardPayload.ExternalAccessRequest(
        prompt = sanitizeSingleLineText(obj.str("prompt"), 160),
        agentActorId = sanitizeSingleLineText(obj.str("agent_actor_id"), 80),
        agentDisplayName = sanitizeSingleLineText(obj.str("agent_display_name"), 80),
        provider = sanitizeSingleLineText(obj.str("provider"), 40),
        workspaceId = sanitizeSingleLineText(obj.str("workspace_id"), 80),
        workspaceName = sanitizeSingleLineText(obj.str("workspace_name"), 80),
        externalUserId = sanitizeSingleLineText(obj.str("external_user_id"), 80),
        externalDisplayName = sanitizeSingleLineText(obj.str("external_display_name"), 80),
        channelId = sanitizeSingleLineText(obj.str("channel_id"), 60),
        threadId = sanitizeSingleLineText(obj.str("thread_id"), 80),
        externalUrl = safeHttpExternalUrl(obj.str("external_url")),
        messagePreview = sanitizeExternalPreview(obj.str("message_preview"), 220),
    )

private fun parseCliActionConfirmation(element: JsonElement?): DecisionCardPayload.CliActionConfirmation {
    val obj = element as? JsonObject
    val parseObjOk = obj != null
    val actionCode = sanitizeCliActionSingleLine(obj?.str("action_code").orEmpty(), MAX_CLI_ACTION_CODE_RUNES)
    val domain = sanitizeCliActionSingleLine(obj?.str("domain").orEmpty(), MAX_CLI_ACTION_DOMAIN_RUNES)
    val actionDigest = obj?.str("action_digest").orEmpty().trim()
    val riskLevel = obj?.str("risk_level").orEmpty().trim()

    val valid = parseObjOk && actionCode.isNotEmpty() && domain.isNotEmpty() && actionDigest.isNotEmpty()
    val canonicalCode = CliActionCatalog.normalizeCode(actionCode)
    val catalogEntry = CliActionCatalog.entries[canonicalCode]
    val isKnown = catalogEntry != null

    val (flagSecDowngrade, flagIrreversible) = parseCliActionRiskFlags(obj?.get("risk_flags"))
    val secDowngrade = flagSecDowngrade || (catalogEntry?.securityDowngrade == true)
    val irreversible = flagIrreversible || (catalogEntry?.irreversible == true)
    val critical = !valid ||
        !isKnown ||
        riskLevel.equals("critical", ignoreCase = true) ||
        secDowngrade ||
        irreversible ||
        (catalogEntry?.defaultCritical == true)

    val rawDiffs = (obj?.get("frozen_diff") as? JsonArray).orEmpty()
    val diffs = rawDiffs.take(MAX_CLI_ACTION_DIFF_DISPLAY).mapNotNull { el ->
        val dObj = el as? JsonObject ?: return@mapNotNull null
        val field = sanitizeCliActionSingleLine(dObj.str("field"), 120)
        val before = sanitizeCliActionSingleLine(dObj.str("before"), 240)
        val after = sanitizeCliActionSingleLine(dObj.str("after"), 240)
        if (field.isEmpty() && before.isEmpty() && after.isEmpty()) {
            null
        } else {
            CliActionDiffItemModel(rawField = field, before = before, after = after)
        }
    }

    return DecisionCardPayload.CliActionConfirmation(
        parseValid = valid,
        actionCode = actionCode,
        canonicalActionCode = canonicalCode,
        isKnownAction = isKnown,
        domain = domain,
        actionDigest = actionDigest,
        riskLevel = riskLevel,
        critical = critical,
        requiresTwoStep = critical,
        securityDowngrade = secDowngrade,
        irreversible = irreversible,
        targetSummary = sanitizeCliActionSingleLine(obj?.str("target_summary").orEmpty(), MAX_CLI_ACTION_SUMMARY_RUNES),
        commandPreview = sanitizeCliActionSingleLine(obj?.str("command_preview").orEmpty(), MAX_CLI_ACTION_SUMMARY_RUNES),
        frozenDiff = diffs,
        agentRationale = sanitizeCliActionRationale(obj?.str("agent_rationale").orEmpty(), MAX_CLI_ACTION_RATIONALE_RUNES),
        canRemember = false, // Always disabled regardless of server payload.
    )
}

private fun parseCliActionRiskFlags(element: JsonElement?): Pair<Boolean, Boolean> {
    var secDowngrade = false
    var irreversible = false
    fun applyFlag(raw: String) {
        when (raw.trim().lowercase(Locale.ROOT)) {
            "security_downgrade" -> secDowngrade = true
            "irreversible" -> irreversible = true
        }
    }
    when (element) {
        is JsonArray -> element.forEach { el ->
            (el as? JsonPrimitive)?.contentOrNull?.let(::applyFlag)
        }
        is JsonObject -> element.forEach { (k, v) ->
            if ((v as? JsonPrimitive)?.booleanOrNull == true) {
                applyFlag(k)
            }
        }
        else -> Unit
    }
    return secDowngrade to irreversible
}

fun isPendingStatus(status: String): Boolean =
    status.trim().lowercase(Locale.ROOT) in setOf("pending", "open", "waiting", "requested")

fun parseDecisionInstant(raw: String?): Instant? {
    val trimmed = raw?.trim().orEmpty()
    if (trimmed.isEmpty() || !trimmed.contains('T')) return null
    return runCatching { OffsetDateTime.parse(trimmed).toInstant() }
        .getOrElse { runCatching { Instant.parse(trimmed) }.getOrNull() }
}

private fun isBidiControlCodePoint(cp: Int): Boolean =
    cp == 0x061C || cp == 0x200E || cp == 0x200F ||
        cp in 0x202A..0x202E || cp in 0x2066..0x2069

private fun isUnsafeCliActionCodePoint(cp: Int): Boolean =
    cp < 0x20 || cp in 0x7F..0x9F || isBidiControlCodePoint(cp) || cp == 0x2028 || cp == 0x2029

fun sanitizeCliActionSingleLine(raw: String, maxRunes: Int): String {
    val sb = StringBuilder(raw.length)
    var i = 0
    while (i < raw.length) {
        val cp = raw.codePointAt(i)
        i += Character.charCount(cp)
        if (isUnsafeCliActionCodePoint(cp)) {
            sb.append(' ')
        } else {
            sb.appendCodePoint(cp)
        }
    }
    val collapsed = sb.toString().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
    return truncateCodePoints(collapsed, maxRunes, ellipsis = true)
}

fun sanitizeCliActionRationale(raw: String, maxRunes: Int): String {
    val sb = StringBuilder(raw.length)
    var i = 0
    while (i < raw.length) {
        val cp = raw.codePointAt(i)
        i += Character.charCount(cp)
        when {
            cp == '\n'.code || cp == '\r'.code || cp == '\t'.code -> sb.append(' ')
            isUnsafeCliActionCodePoint(cp) -> Unit
            else -> sb.appendCodePoint(cp)
        }
    }
    val collapsed = sb.toString().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
    return truncateCodePoints(collapsed, maxRunes, ellipsis = true)
}

fun sanitizeSingleLineText(raw: String, maxRunes: Int): String {
    val sb = StringBuilder(raw.length)
    var i = 0
    while (i < raw.length) {
        val cp = raw.codePointAt(i)
        i += Character.charCount(cp)
        if (cp < 0x20 || cp == 0x7F || isBidiControlCodePoint(cp)) {
            sb.append(' ')
        } else {
            sb.appendCodePoint(cp)
        }
    }
    val collapsed = sb.toString().trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ")
    return truncateCodePoints(collapsed, maxRunes, ellipsis = true)
}

fun sanitizeExternalPreview(raw: String, maxRunes: Int): String {
    val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
    val sb = StringBuilder(normalized.length)
    var i = 0
    while (i < normalized.length) {
        val cp = normalized.codePointAt(i)
        i += Character.charCount(cp)
        when {
            cp == '\n'.code -> sb.append('\n')
            cp == '\t'.code -> sb.append(' ')
            cp < 0x20 || cp == 0x7F || isBidiControlCodePoint(cp) -> Unit
            else -> sb.appendCodePoint(cp)
        }
    }
    val compact = sb.toString()
        .split('\n')
        .map { ln -> ln.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }.joinToString(" ") }
        .filter { it.isNotEmpty() }
        .joinToString("\n")
    return truncateCodePoints(compact, maxRunes, ellipsis = true)
}

/** Accepts only http:// or https:// URLs with a non-empty host and no whitespace/control chars. */
fun safeHttpExternalUrl(raw: String): String {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return ""
    for (ch in trimmed) {
        if (ch <= ' ' || ch.code == 0x7F) return ""
    }
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return ""
    val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return ""
    if (scheme != "http" && scheme != "https") return ""
    if (uri.host.isNullOrBlank()) return ""
    return trimmed
}

fun truncateCodePoints(raw: String, maxRunes: Int, ellipsis: Boolean = true): String {
    if (maxRunes <= 0) return raw
    val count = raw.codePointCount(0, raw.length)
    if (count <= maxRunes) return raw
    if (!ellipsis || maxRunes <= 1) {
        val endIdx = raw.offsetByCodePoints(0, maxRunes)
        return raw.substring(0, endIdx)
    }
    val endIdx = raw.offsetByCodePoints(0, maxRunes - 1)
    return raw.substring(0, endIdx).trimEnd() + "\u2026"
}

private fun JsonObject.str(key: String): String =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim().orEmpty()

private fun JsonObject.nullableStr(key: String): String? =
    str(key).takeIf { it.isNotEmpty() }

private fun JsonObject.firstNonBlankStr(vararg keys: String): String =
    keys.firstNotNullOfOrNull { key ->
        (this[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    }.orEmpty()

private fun JsonObject.stringList(key: String): List<String> =
    (this[key] as? JsonArray)?.mapNotNull { el ->
        (el as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
    }.orEmpty()

/**
 * Loads `runtime_permission` GUI screenshots via the core's `decisions.screenshot`
 * action (which wraps `GetDecisionScreenshot` and caches on disk) and keeps
 * decoded bitmaps in an in-memory LRU.
 */
object DecisionScreenshotLoader {
    private val images = WorkspaceImages("decisions.screenshot",
        (Runtime.getRuntime().maxMemory() / 24).coerceIn(4L * 1024 * 1024, 24L * 1024 * 1024).toInt())

    fun cached(decisionId: String, maxSide: Int) = images.cached("decision", decisionId, maxSide)

    suspend fun load(
        decisionId: String,
        maxSide: Int,
        forceRefresh: Boolean = false,
    ): Result<ImageBitmap> = images.load("decision", decisionId, maxSide, forceRefresh) { visit ->
        val resp = CoreBridge.dispatch(visit, "decisions.screenshot", buildJsonObject {
            put("decision_id", decisionId)
            put("force_refresh", forceRefresh)
        })
        val data = resp.data
        check(resp.ok && data != null) { resp.message ?: resp.code.orEmpty() }
        val fetched = CoreBridgeJson.decodeFromJsonElement(MediaFetchResultDto.serializer(), data)
        decodeSampled(fetched.path, maxSide) ?: error("undecodable screenshot: ${fetched.mime}")
    }

    private fun decodeSampled(path: String, maxSide: Int): Bitmap? {
        if (path.isBlank()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        val opts = BitmapFactory.Options().apply {
            inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxSide)
        }
        return BitmapFactory.decodeFile(path, opts)
    }
}

private val payloadDigestFormat = Regex("sha256:[0-9a-f]{64}")

internal fun DecisionCardDto.validDigest() = payloadDigest?.matches(payloadDigestFormat) == true

internal fun DecisionCardPayload.ConnectorWrite.hasRecipient(): Boolean =
    message?.let {
        !it.destination.isNullOrBlank() || it.to.any(String::isNotBlank) ||
            it.cc.any(String::isNotBlank) || it.bcc.any(String::isNotBlank)
    } == true
