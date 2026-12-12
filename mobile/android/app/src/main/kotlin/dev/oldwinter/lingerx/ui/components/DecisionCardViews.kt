package dev.oldwinter.lingerx.ui.components

import androidx.annotation.StringRes
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ATTACHMENT_FULL_MAX_SIDE
import dev.oldwinter.lingerx.core.ATTACHMENT_THUMB_MAX_SIDE
import dev.oldwinter.lingerx.core.CoreBridge
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.DecisionAnswerSubmission
import dev.oldwinter.lingerx.core.DecisionCardDto
import dev.oldwinter.lingerx.core.DecisionCardPayload
import dev.oldwinter.lingerx.core.DecisionKind
import dev.oldwinter.lingerx.core.DecisionScreenshotLoader
import dev.oldwinter.lingerx.core.DecisionSubmission
import dev.oldwinter.lingerx.core.DecisionVerb
import dev.oldwinter.lingerx.core.DecodedDecisionCard
import dev.oldwinter.lingerx.core.ExpiryUrgency
import dev.oldwinter.lingerx.core.ExternalConnectionDto
import dev.oldwinter.lingerx.core.SettingsIntegrationsResponseDto
import dev.oldwinter.lingerx.core.decodeTyped
import dev.oldwinter.lingerx.core.formatConnectorDisplayName
import dev.oldwinter.lingerx.core.sanitizeCliActionSingleLine
import dev.oldwinter.lingerx.core.truncateCodePoints
import dev.oldwinter.lingerx.ui.theme.TownTheme
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.decodeFromJsonElement
import java.time.Instant
import java.util.Locale

private data class ArmedTwoStepAction(
    val actionKey: String,
    val submission: DecisionSubmission,
    val title: String,
)

internal const val CLI_ACTION_STACK_FONT_SCALE_THRESHOLD = 1.3f
internal const val CLI_ACTION_STACK_MIN_SIDE_BY_SIDE_WIDTH_DP = 220f

internal fun shouldStackCliActionButtons(
    availableWidthDp: Float,
    fontScale: Float,
): Boolean = fontScale >= CLI_ACTION_STACK_FONT_SCALE_THRESHOLD ||
    availableWidthDp < CLI_ACTION_STACK_MIN_SIDE_BY_SIDE_WIDTH_DP

@StringRes
internal fun cliExpiredNoticeRes(decoded: DecodedDecisionCard): Int =
    if (decoded.hasMalformedExpiresAt) {
        R.string.decisions_cli_malformed_expires_notice
    } else {
        R.string.decisions_cli_expired_notice
    }

@StringRes
internal fun decisionIntentLabelRes(intent: String): Int? = when (intent.trim().lowercase(Locale.ROOT)) {
    "decision_requested" -> R.string.decisions_intent_decision_requested
    "connection_auth" -> R.string.decisions_intent_connection_auth
    "connector_write" -> R.string.decisions_intent_connector_write
    "runtime_permission" -> R.string.decisions_intent_runtime_permission
    "agent_change" -> R.string.decisions_intent_agent_change
    "room_creation" -> R.string.decisions_intent_room_creation
    else -> null
}

internal fun matchConnectedExternalConnections(
    appKey: String,
    connections: List<ExternalConnectionDto>,
): List<ExternalConnectionDto> {
    val normalizedApp = appKey.trim().lowercase(Locale.ROOT)
    return connections.filter { conn ->
        conn.id.isNotBlank() &&
            conn.status.equals("connected", ignoreCase = true) &&
            (normalizedApp.isEmpty() || conn.provider.trim().equals(normalizedApp, ignoreCase = true))
    }
}

internal fun buildConnectionAuthApproveSubmission(
    selectedConnectionId: String?,
    expectedVersion: Long,
): DecisionSubmission? {
    val cleanId = selectedConnectionId?.trim().orEmpty()
    if (cleanId.isEmpty()) return null
    return DecisionSubmission(
        decision = DecisionVerb.APPROVE,
        expectedVersion = expectedVersion,
        connectionId = cleanId,
    )
}

/**
 * Tracks lifecycle ON_RESUME transitions while ignoring the synchronous initial replay
 * emitted by [Lifecycle.addObserver] when attaching to an already-RESUMED host.
 */
internal class ResumeRefreshTracker(initiallyResumed: Boolean) {
    private var ignoreInitialResume: Boolean = initiallyResumed

    fun onEvent(event: Lifecycle.Event): Boolean = when (event) {
        Lifecycle.Event.ON_RESUME -> {
            if (ignoreInitialResume) {
                ignoreInitialResume = false
                false
            } else {
                true
            }
        }
        Lifecycle.Event.ON_PAUSE -> {
            ignoreInitialResume = false
            false
        }
        else -> false
    }
}

/**
 * Full Hybrid v2 Decision Card renderer covering all 14 TeamHub decision card kinds,
 * fail-closed Tier C payload & owner gates, live expiry countdowns, zoomable
 * `runtime_permission` screenshots, and duplicate-tap busy protection.
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun DecisionCardView(
    card: DecisionCardDto,
    onSubmit: (submission: DecisionSubmission, onDone: (ok: Boolean, error: String?) -> Unit) -> Unit,
    modifier: Modifier = Modifier,
    currentActorId: String = "",
    defaultExpanded: Boolean = false,
    onOpenConfigureHint: ((String) -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val decoded = remember(card) { card.decodeTyped() }

    var now by remember(card.decisionId, card.version, card.status, card.expiresAt) { mutableStateOf(Instant.now()) }
    var resumeTick by remember(card.decisionId, card.version, card.status, card.expiresAt) { mutableIntStateOf(0) }
    val lifecycleOwner = LocalLifecycleOwner.current
    DisposableEffect(lifecycleOwner, card.decisionId, card.version, card.status, card.expiresAt) {
        val tracker = ResumeRefreshTracker(
            initiallyResumed = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED),
        )
        val observer = LifecycleEventObserver { _, event ->
            if (tracker.onEvent(event)) {
                now = Instant.now()
                resumeTick += 1
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }
    LaunchedEffect(decoded, resumeTick) {
        while (true) {
            val current = Instant.now()
            now = current
            val delayMs = decoded.nextExpirationTickDelayMs(current) ?: break
            delay(delayMs)
        }
    }

    var busyAction by remember(card.decisionId, card.version, card.status) { mutableStateOf<String?>(null) }
    var inlineError by remember(card.decisionId, card.version, card.status) { mutableStateOf<String?>(null) }
    var armedTwoStep by remember(card.decisionId, card.version, card.status, currentActorId) {
        mutableStateOf<ArmedTwoStepAction?>(null)
    }

    val effectiveStatus = decoded.effectiveStatus(now)
    val pending = decoded.isPending(now)
    val canApprove = decoded.canApprove(currentActorId, now)
    val expiredByClock = decoded.isExpiredByClock(now)
    val effectiveArmed = armedTwoStep?.takeIf { pending && canApprove }
    LaunchedEffect(pending, canApprove) {
        if ((!pending || !canApprove) && armedTwoStep != null) {
            armedTwoStep = null
        }
    }
    val busy = busyAction != null

    val isCliAction = decoded.kind == DecisionKind.CLI_ACTION_CONFIRMATION
    val displayTitle = decisionCardDisplayTitle(decoded)

    fun dispatchSubmission(actionKey: String, rawSubmission: DecisionSubmission) {
        if (busy) return
        val submitNow = Instant.now()
        val sanitized = rawSubmission.sanitizedFor(decoded, currentActorId, submitNow)
        if (sanitized == null) {
            now = submitNow
            armedTwoStep = null
            return
        }
        armedTwoStep = null
        inlineError = null
        busyAction = actionKey
        haptics?.confirm()
        onSubmit(sanitized) { ok, err ->
            busyAction = null
            if (!ok && !err.isNullOrBlank()) {
                inlineError = err
            }
        }
    }

    val shape = TownTheme.shapes.card
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Header: kind eyebrow + status badge
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = stringResource(decisionKindLabelRes(decoded.kind)),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            Spacer(Modifier.width(8.dp))
            DecisionStatusBadge(status = effectiveStatus)
        }

        // Title & requester metadata (Tier C never renders untrusted card.title or card.intent)
        Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = displayTitle,
                style = TownTheme.typography.cardTitle.copy(fontSize = 15.sp),
                color = colors.ink,
                maxLines = 3,
                overflow = TextOverflow.Ellipsis,
            )
            if (card.requester.displayName.isNotBlank()) {
                val actorName = decoded.safeRequesterDisplayName()
                if (actorName.isNotEmpty()) {
                    val localizedIntent = decisionIntentLabelRes(card.intent)?.let { stringResource(it) }
                        ?: card.intent.trim()
                    val reqLine = buildString {
                        append(stringResource(R.string.decisions_requested_by, actorName))
                        if (!isCliAction && localizedIntent.isNotBlank() && localizedIntent != card.title) {
                            append(" · ")
                            append(localizedIntent)
                        }
                    }
                    Text(
                        text = reqLine,
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        maxLines = 3,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
        }

        // Kind-specific body and actions
        when (val payload = decoded.payload) {
            is DecisionCardPayload.CliActionConfirmation -> {
                CliActionConfirmationBody(
                    decoded = decoded,
                    payload = payload,
                    displayTitle = displayTitle,
                    currentActorId = currentActorId,
                    now = now,
                    pending = pending,
                    busy = busy,
                    busyAction = busyAction,
                    defaultExpanded = defaultExpanded,
                    armedTwoStep = effectiveArmed,
                    onArmTwoStep = { armedTwoStep = it },
                    onCancelTwoStep = { armedTwoStep = null },
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.RuntimePermission -> {
                RuntimePermissionBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    defaultExpanded = defaultExpanded,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ConnectorWrite -> {
                ConnectorWriteBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    defaultExpanded = defaultExpanded,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.Question -> {
                QuestionCardBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.AgentChange -> {
                AgentChangeBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    defaultExpanded = defaultExpanded,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.RoomCreation -> {
                RoomCreationBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ConnectionAuth -> {
                ConnectionAuthBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ProviderKey -> {
                ProviderKeyBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.SearchKey -> {
                SearchKeyBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.BrowserConnection -> {
                BrowserConnectionBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ComputerPermission -> {
                ComputerPermissionBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    defaultExpanded = defaultExpanded,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ProfileSetupApps -> {
                ProfileSetupAppsBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ProfileSetupSources -> {
                ProfileSetupSourcesBody(
                    card = card,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.ExternalAccessRequest -> {
                ExternalAccessRequestBody(
                    card = card,
                    payload = payload,
                    pending = pending && decoded.renderable,
                    busy = busy,
                    busyAction = busyAction,
                    onDispatch = ::dispatchSubmission,
                )
            }

            is DecisionCardPayload.UnknownPayload -> {
                // Fail-closed: never display an Approve button for unknown/malformed payloads.
                DecisionAlertBanner(
                    text = stringResource(R.string.decisions_unsupported_payload),
                    isDanger = true,
                )
                if (pending) {
                    val denyLbl = stringResource(
                        if (busyAction == DecisionVerb.DENY) R.string.decisions_denying else R.string.decisions_deny,
                    )
                    TownSecondaryButton(
                        label = denyLbl,
                        enabled = !busy,
                        loading = busyAction == DecisionVerb.DENY,
                        onClick = {
                            dispatchSubmission(
                                DecisionVerb.DENY,
                                DecisionSubmission(decision = DecisionVerb.DENY, expectedVersion = card.version),
                            )
                        },
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        }

        if (!isCliAction && expiredByClock) {
            DecisionAlertBanner(
                text = stringResource(R.string.decisions_cli_expired_notice),
                isDanger = true,
            )
        }

        if (!inlineError.isNullOrBlank()) {
            DecisionAlertBanner(text = inlineError.orEmpty(), isDanger = true)
        }

        if (!pending && !card.outcome.isNullOrBlank()) {
            val outcomeLabel = resolveOutcomeLabelRes(card.outcome)?.let { stringResource(it) } ?: card.outcome
            Text(
                text = stringResource(R.string.decisions_outcome, outcomeLabel),
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RuntimePermissionBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.RuntimePermission,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    defaultExpanded: Boolean,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    var expanded by remember(card.decisionId) { mutableStateOf(defaultExpanded) }
    var lightboxPreview by remember(card.decisionId) { mutableStateOf<ImageBitmap?>(null) }
    var showLightbox by remember(card.decisionId) { mutableStateOf(false) }

    val appLabel = payload.computerApp?.let { it.appName.ifBlank { it.bundleId } }.orEmpty()
    if (payload.tool.isNotBlank() || payload.kind.isNotBlank() || appLabel.isNotBlank()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (payload.tool.isNotBlank()) {
                TownBadge(label = stringResource(R.string.decisions_tool_label, payload.tool))
            }
            if (payload.kind.isNotBlank()) {
                TownBadge(label = payload.kind)
            }
            if (appLabel.isNotBlank()) {
                TownBadge(
                    label = stringResource(R.string.decisions_computer_app_target, appLabel),
                    dotColor = colors.infoDot,
                )
            }
        }
    }

    if (payload.page != null && payload.page.url.isNotBlank()) {
        val target = if (!payload.page.targetName.isNullOrBlank()) {
            "${payload.page.targetName} (${payload.page.url})"
        } else {
            payload.page.url
        }
        Text(
            text = stringResource(R.string.decisions_target_label, target),
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
        )
    }

    if (payload.input.isNotBlank()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = payload.input,
                style = TownTheme.typography.code,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f),
            )
            if (!payload.cwd.isNullOrBlank()) {
                Spacer(Modifier.width(8.dp))
                Text(
                    text = payload.cwd,
                    style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
                    color = colors.inkMuted,
                )
            }
        }
    }

    if (payload.hasExpandableDetails) {
        DecisionDetailsToggleRow(
            label = stringResource(R.string.decisions_details),
            expanded = expanded,
            onToggle = { expanded = !expanded },
        )

        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (payload.input.isNotBlank() && (payload.input.contains('\n') || payload.input.length > 48)) {
                    Text(
                        text = payload.input,
                        style = TownTheme.typography.code,
                        color = colors.ink,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.muted)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                }
                if (!payload.patch.isNullOrBlank()) {
                    DecisionDiffPlate(diff = payload.patch)
                }
                if (payload.script != null) {
                    DecisionScriptPlate(
                        path = payload.script.path,
                        sha256 = payload.script.sha256,
                        body = payload.script.body,
                    )
                }
                if (payload.rationale.isNotBlank()) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = stringResource(R.string.decisions_rationale_label),
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                        )
                        Text(
                            text = payload.rationale,
                            style = TownTheme.typography.meta,
                            color = colors.ink,
                        )
                    }
                }
            }
        }
    }

    if (payload.screenshot != null) {
        RuntimePermissionScreenshotPreview(
            decisionId = card.decisionId,
            onOpen = { bmp ->
                lightboxPreview = bmp
                showLightbox = true
            },
        )
    }

    if (showLightbox) {
        TownImageLightbox(
            title = card.title.ifBlank { stringResource(R.string.decisions_inspect_screenshot) },
            preview = lightboxPreview,
            initialFull = remember(card.decisionId) {
                DecisionScreenshotLoader.cached(card.decisionId, ATTACHMENT_FULL_MAX_SIDE)
            },
            loadFull = { DecisionScreenshotLoader.load(card.decisionId, ATTACHMENT_FULL_MAX_SIDE) },
            onDismiss = { showLightbox = false },
            cacheKey = "decision_shot_${card.decisionId}",
        )
    }

    ApproveDenyActionBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        approveLabel = stringResource(R.string.decisions_approve),
        denyLabel = stringResource(R.string.decisions_deny),
        requireDenyReason = false,
        onDispatch = onDispatch,
    )

    val compApp = payload.computerApp
    if (pending && compApp != null && compApp.bundleId.isNotBlank()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownSecondaryButton(
                label = stringResource(
                    if (busyAction == "approve_task") R.string.decisions_approving else R.string.decisions_scope_task,
                ),
                enabled = !busy,
                loading = busyAction == "approve_task",
                onClick = {
                    onDispatch(
                        "approve_task",
                        DecisionSubmission(
                            decision = DecisionVerb.APPROVE,
                            expectedVersion = card.version,
                            approvalScope = "task",
                        ),
                    )
                },
                modifier = Modifier.weight(1f),
            )
            if (compApp.canRemember && compApp.computerId.isNotBlank()) {
                TownSecondaryButton(
                    label = stringResource(
                        if (busyAction == "approve_always") R.string.decisions_approving else R.string.decisions_scope_always,
                    ),
                    enabled = !busy,
                    loading = busyAction == "approve_always",
                    onClick = {
                        onDispatch(
                            "approve_always",
                            DecisionSubmission(
                                decision = DecisionVerb.APPROVE,
                                expectedVersion = card.version,
                                approvalScope = "always",
                            ),
                        )
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun RuntimePermissionScreenshotPreview(
    decisionId: String,
    onOpen: (ImageBitmap) -> Unit,
) {
    val colors = TownTheme.colors
    var bitmap by remember(decisionId) {
        mutableStateOf(DecisionScreenshotLoader.cached(decisionId, ATTACHMENT_THUMB_MAX_SIDE))
    }
    var failed by remember(decisionId) { mutableStateOf(false) }
    var attempt by remember(decisionId) { mutableIntStateOf(0) }

    LaunchedEffect(decisionId, attempt) {
        if (bitmap != null) return@LaunchedEffect
        failed = false
        DecisionScreenshotLoader.load(decisionId, ATTACHMENT_THUMB_MAX_SIDE, forceRefresh = attempt > 0)
            .onSuccess { bitmap = it }
            .onFailure { failed = true }
    }

    val shape = RoundedCornerShape(10.dp)
    val openLabel = stringResource(R.string.decisions_inspect_screenshot)
    val loaded = bitmap
    if (loaded != null) {
        val ratio = (loaded.width.toFloat() / loaded.height.coerceAtLeast(1)).coerceIn(0.6f, 2.4f)
        Image(
            bitmap = loaded,
            contentDescription = openLabel,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 180.dp)
                .aspectRatio(ratio)
                .clip(shape)
                .background(colors.muted)
                .border(0.75.dp, colors.borderHairline, shape)
                .clickable(role = Role.Button, onClickLabel = openLabel) { onOpen(loaded) },
        )
    } else {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(128.dp)
                .clip(shape)
                .background(colors.muted)
                .border(0.75.dp, colors.borderHairline, shape)
                .then(if (failed) Modifier.clickable(role = Role.Button) { attempt++ } else Modifier),
            contentAlignment = Alignment.Center,
        ) {
            if (failed) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(5.dp),
                    modifier = Modifier.padding(12.dp),
                ) {
                    TownIcon(resId = R.drawable.ic_town_image, contentDescription = null, size = 18.dp, tint = colors.inkMuted)
                    Text(
                        text = stringResource(R.string.decisions_screenshot_failed),
                        style = TownTheme.typography.badge,
                        color = colors.inkMuted,
                    )
                }
            } else {
                CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 1.8.dp, color = colors.inkMuted)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConnectorWriteBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ConnectorWrite,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    defaultExpanded: Boolean,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    var expanded by remember(card.decisionId) { mutableStateOf(defaultExpanded) }
    val msg = payload.message

    if (payload.app.isNotBlank() || payload.account.isNotBlank()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (payload.app.isNotBlank()) {
                TownBadge(label = payload.app, dotColor = colors.infoDot)
            }
            if (payload.account.isNotBlank()) {
                TownBadge(label = payload.account)
            }
        }
    }

    val hasExpandableMsg = msg != null && (
        msg.body.isNotBlank() || msg.cc.isNotEmpty() || msg.bcc.isNotEmpty()
    )
    val hasExpandableFields = payload.fields.size > 1 || payload.fields.any {
        it.value.length > 48 || it.value.contains('\n')
    }
    val hasExpandableInput = msg == null &&
        payload.fields.isEmpty() &&
        payload.input.isNotBlank() &&
        (payload.input.contains('\n') || payload.input.length > 48)
    val hasDetails = hasExpandableMsg || hasExpandableFields || hasExpandableInput

    // Crisp 1-line summary above the fold so Approve / Don't send remain immediately visible.
    if (msg != null) {
        val summaryLine = when {
            !msg.subject.isNullOrBlank() && msg.to.isNotEmpty() ->
                "${msg.subject} · ${stringResource(R.string.decisions_email_to, msg.to.joinToString(", "))}"
            !msg.subject.isNullOrBlank() && !msg.destination.isNullOrBlank() ->
                "${msg.subject} · ${stringResource(R.string.decisions_email_channel, msg.destination)}"
            !msg.subject.isNullOrBlank() -> stringResource(R.string.decisions_email_subject, msg.subject)
            msg.to.isNotEmpty() -> stringResource(R.string.decisions_email_to, msg.to.joinToString(", "))
            !msg.destination.isNullOrBlank() -> stringResource(R.string.decisions_email_channel, msg.destination)
            else -> msg.body.replace('\n', ' ').trim()
        }
        if (summaryLine.isNotBlank()) {
            Text(
                text = summaryLine,
                style = TownTheme.typography.meta,
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.muted)
                    .padding(horizontal = 10.dp, vertical = 7.dp),
            )
        }
    } else if (payload.fields.isNotEmpty()) {
        val firstField = payload.fields.first()
        val summaryText = if (payload.fields.size > 1) {
            "${firstField.label}: ${firstField.value} (+${payload.fields.size - 1})"
        } else {
            "${firstField.label}: ${firstField.value}"
        }
        Text(
            text = summaryText,
            style = TownTheme.typography.meta,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    } else if (payload.input.isNotBlank()) {
        Text(
            text = payload.input,
            style = TownTheme.typography.code,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    }

    if (hasDetails) {
        DecisionDetailsToggleRow(
            label = stringResource(R.string.decisions_details),
            expanded = expanded,
            onToggle = { expanded = !expanded },
        )
        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                msg?.let { m ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.muted)
                            .padding(11.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        if (m.to.isNotEmpty()) {
                            Text(
                                text = stringResource(R.string.decisions_email_to, m.to.joinToString(", ")),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (m.cc.isNotEmpty()) {
                            Text(
                                text = stringResource(R.string.decisions_email_cc, m.cc.joinToString(", ")),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (m.bcc.isNotEmpty()) {
                            Text(
                                text = stringResource(R.string.decisions_email_bcc, m.bcc.joinToString(", ")),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (!m.destination.isNullOrBlank()) {
                            Text(
                                text = stringResource(R.string.decisions_email_channel, m.destination),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                        if (!m.subject.isNullOrBlank()) {
                            Text(
                                text = stringResource(R.string.decisions_email_subject, m.subject),
                                style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold),
                                color = colors.ink,
                            )
                        }
                        if (m.body.isNotBlank()) {
                            Text(
                                text = m.body,
                                style = TownTheme.typography.meta.copy(fontSize = 13.sp),
                                color = colors.ink,
                            )
                        }
                    }
                }
                if (payload.fields.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        payload.fields.forEach { f ->
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Text(
                                    text = "${f.label}:",
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.inkMuted,
                                )
                                Text(
                                    text = f.value,
                                    style = TownTheme.typography.badge,
                                    color = colors.ink,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
                if (hasExpandableInput) {
                    Text(
                        text = payload.input,
                        style = TownTheme.typography.code,
                        color = colors.ink,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.muted)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                }
            }
        }
    }

    val approveLbl = stringResource(
        if (payload.kind.equals("message", ignoreCase = true)) {
            R.string.decisions_email_send_approve
        } else {
            R.string.decisions_approve
        },
    )
    val denyLbl = stringResource(R.string.decisions_email_dont_send)
    ApproveDenyActionBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        approveLabel = approveLbl,
        denyLabel = denyLbl,
        requireDenyReason = false,
        onDispatch = onDispatch,
    )

    if (pending && payload.canRemember) {
        TownSecondaryButton(
            label = stringResource(
                if (busyAction == "approve_remember") R.string.decisions_approving else R.string.decisions_approve_always,
            ),
            enabled = !busy,
            loading = busyAction == "approve_remember",
            onClick = {
                onDispatch(
                    "approve_remember",
                    DecisionSubmission(
                        decision = DecisionVerb.APPROVE,
                        expectedVersion = card.version,
                        remember = true,
                    ),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun QuestionCardBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.Question,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val singleChoices = remember(card.decisionId) { mutableStateMapOf<String, String>() }
    val multiChoices = remember(card.decisionId) { mutableStateMapOf<String, Set<String>>() }
    val textAnswers = remember(card.decisionId) { mutableStateMapOf<String, String>() }

    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
        payload.questions.forEach { q ->
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (q.prompt.isNotBlank()) {
                    Text(
                        text = q.prompt,
                        style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                }
                if (q.options.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.muted)
                            .padding(vertical = 4.dp, horizontal = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        q.options.forEach { opt ->
                            val selected = if (q.isMultiSelect) {
                                opt.id in multiChoices[q.id].orEmpty()
                            } else {
                                singleChoices[q.id] == opt.id
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = TownTheme.spacing.touchTarget)
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable(
                                        enabled = pending && !busy,
                                        role = if (q.isMultiSelect) Role.Checkbox else Role.RadioButton,
                                    ) {
                                        haptics?.tick()
                                        if (q.isMultiSelect) {
                                            val cur = multiChoices[q.id].orEmpty()
                                            multiChoices[q.id] = if (opt.id in cur) cur - opt.id else cur + opt.id
                                        } else {
                                            singleChoices[q.id] = opt.id
                                        }
                                    }
                                    .padding(horizontal = 6.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                val indicatorShape = if (q.isMultiSelect) RoundedCornerShape(4.dp) else CircleShape
                                Box(
                                    modifier = Modifier
                                        .size(18.dp)
                                        .clip(indicatorShape)
                                        .background(if (selected) colors.ink else Color.Transparent)
                                        .border(1.25.dp, if (selected) colors.ink else colors.inkSubtle, indicatorShape),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (selected) {
                                        TownIcon(
                                            resId = R.drawable.ic_town_check,
                                            contentDescription = null,
                                            size = 11.dp,
                                            tint = colors.onPrimary,
                                        )
                                    }
                                }
                                Text(
                                    text = opt.label,
                                    style = TownTheme.typography.meta.copy(fontSize = 13.5.sp),
                                    color = colors.ink,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }
                }
                if (pending) {
                    TownTextField(
                        value = textAnswers[q.id].orEmpty(),
                        onValueChange = { textAnswers[q.id] = it },
                        placeholder = stringResource(R.string.decisions_question_placeholder),
                        enabled = !busy,
                        singleLine = true,
                    )
                }
            }
        }
    }

    if (!pending) return

    val allAnswered = payload.questions.isNotEmpty() && payload.questions.all { q ->
        val txt = textAnswers[q.id].orEmpty().trim()
        if (txt.isNotEmpty()) {
            true
        } else if (q.isMultiSelect) {
            multiChoices[q.id].orEmpty().isNotEmpty()
        } else {
            !singleChoices[q.id].isNullOrBlank()
        }
    }

    TownPrimaryButton(
        label = stringResource(
            if (busyAction == DecisionVerb.SUBMIT) R.string.decisions_question_submitting else R.string.decisions_question_submit,
        ),
        enabled = !busy && allAnswered,
        loading = busyAction == DecisionVerb.SUBMIT,
        onClick = {
            val answers = linkedMapOf<String, DecisionAnswerSubmission>()
            val noteParts = mutableListOf<String>()
            payload.questions.forEach { q ->
                val txt = textAnswers[q.id].orEmpty().trim()
                if (q.isMultiSelect) {
                    val values = multiChoices[q.id].orEmpty().sorted().toMutableList()
                    if (txt.isNotEmpty() && txt !in values) values.add(txt)
                    answers[q.id] = DecisionAnswerSubmission.Multi(values)
                } else {
                    val sel = singleChoices[q.id].orEmpty().trim()
                    if (sel.isNotEmpty()) {
                        answers[q.id] = DecisionAnswerSubmission.Single(sel)
                        if (txt.isNotEmpty()) {
                            noteParts.add(if (payload.questions.size > 1) "${q.prompt}: $txt" else txt)
                        }
                    } else if (txt.isNotEmpty()) {
                        answers[q.id] = DecisionAnswerSubmission.Single(txt)
                    }
                }
            }
            onDispatch(
                DecisionVerb.SUBMIT,
                DecisionSubmission(
                    decision = DecisionVerb.SUBMIT,
                    expectedVersion = card.version,
                    comment = noteParts.takeIf { it.isNotEmpty() }?.joinToString("\n"),
                    answers = answers,
                ),
            )
        },
        modifier = Modifier.fillMaxWidth(),
    )
}

@Composable
private fun AgentChangeBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.AgentChange,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    defaultExpanded: Boolean,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    var expanded by remember(card.decisionId) { mutableStateOf(defaultExpanded) }
    if (payload.agentName.isNotBlank()) {
        Text(
            text = stringResource(
                R.string.decisions_agent_label,
                payload.agentName,
                agentActionLabel(payload.action),
            ),
            style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold),
            color = colors.ink,
        )
    }
    if (payload.changes.isNotEmpty()) {
        val countLabel = if (payload.changes.size == 1) {
            stringResource(R.string.decisions_changes_one)
        } else {
            stringResource(R.string.decisions_changes_count, payload.changes.size)
        }
        val fieldsSummary = payload.changes
            .map { formatFieldLabel(it.field) }
            .filter { it.isNotBlank() }
            .joinToString(", ")
        Text(
            text = if (fieldsSummary.isNotBlank()) "$countLabel · $fieldsSummary" else countLabel,
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        DecisionDetailsToggleRow(
            label = stringResource(R.string.decisions_details),
            expanded = expanded,
            onToggle = { expanded = !expanded },
        )
        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                payload.changes.forEach { ch ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.muted)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = formatFieldLabel(ch.field),
                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                            color = colors.inkMuted,
                        )
                        if (!ch.before.isNullOrBlank()) {
                            Text(text = "- ${ch.before}", style = TownTheme.typography.meta, color = colors.danger)
                        }
                        Text(text = "+ ${ch.after}", style = TownTheme.typography.meta, color = colors.successText)
                    }
                }
            }
        }
    }
    ApproveDenyActionBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        approveLabel = stringResource(R.string.decisions_approve_change),
        denyLabel = stringResource(R.string.decisions_deny),
        requireDenyReason = false,
        onDispatch = onDispatch,
    )
}

@Composable
private fun RoomCreationBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.RoomCreation,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    if (payload.name.isNotBlank()) {
        Text(
            text = stringResource(R.string.decisions_new_room, payload.name),
            style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold),
            color = colors.ink,
        )
    }
    if (!payload.description.isNullOrBlank()) {
        Text(text = payload.description, style = TownTheme.typography.meta, color = colors.inkMuted)
    }
    if (payload.memberIds.isNotEmpty()) {
        Text(
            text = stringResource(R.string.decisions_initial_members, payload.memberIds.size),
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
        )
    }
    // TeamHub requires a comment when denying room_creation.
    ApproveDenyActionBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        approveLabel = stringResource(R.string.decisions_create_room),
        denyLabel = stringResource(R.string.decisions_deny),
        requireDenyReason = payload.requiresDenyReason,
        onDispatch = onDispatch,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ConnectionAuthBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ConnectionAuth,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
    availableConnections: List<ExternalConnectionDto> = emptyList(),
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val humanAppName = formatConnectorDisplayName(payload.appKey).ifBlank { payload.appKey }
    val appDisplay = buildString {
        append(humanAppName)
        if (!payload.account.isNullOrBlank()) append(" (${payload.account})")
    }
    if (appDisplay.isNotBlank()) {
        Text(
            text = stringResource(R.string.decisions_app_line, appDisplay),
            style = TownTheme.typography.meta.copy(fontSize = 13.sp),
            color = colors.ink,
        )
    }

    var fetchedConnections by remember(card.decisionId) { mutableStateOf(availableConnections) }
    LaunchedEffect(card.decisionId, pending, availableConnections) {
        if (availableConnections.isNotEmpty()) {
            fetchedConnections = availableConnections
            return@LaunchedEffect
        }
        if (!pending) return@LaunchedEffect
        val loaded = withContext(Dispatchers.IO) {
            runCatching {
                val resp = CoreBridge.dispatch("settings.integrations.get", null)
                if (resp.ok && resp.data != null) {
                    CoreBridgeJson.decodeFromJsonElement<SettingsIntegrationsResponseDto>(resp.data).connections
                } else {
                    emptyList()
                }
            }.getOrDefault(emptyList())
        }
        fetchedConnections = loaded
    }

    val matchingConnections = remember(payload.appKey, fetchedConnections) {
        matchConnectedExternalConnections(payload.appKey, fetchedConnections)
    }
    var selectedConnectionId by remember(card.decisionId, matchingConnections) {
        mutableStateOf(matchingConnections.firstOrNull()?.id)
    }
    val approveSubmission = buildConnectionAuthApproveSubmission(selectedConnectionId, card.version)

    if (pending) {
        if (matchingConnections.isNotEmpty()) {
            Text(
                text = stringResource(R.string.decisions_conn_auth_select_label),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            FlowRow(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                matchingConnections.forEach { conn ->
                    val selected = conn.id == selectedConnectionId
                    val chipShape = RoundedCornerShape(9.dp)
                    Box(
                        modifier = Modifier
                            .clip(chipShape)
                            .background(if (selected) colors.ink else colors.muted)
                            .border(
                                width = 0.75.dp,
                                color = if (selected) colors.ink else colors.borderHairline,
                                shape = chipShape,
                            )
                            .clickable(enabled = !busy, role = Role.RadioButton) {
                                haptics?.tick()
                                selectedConnectionId = conn.id
                            }
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                    ) {
                        Text(
                            text = conn.displayTitle,
                            style = TownTheme.typography.badge.copy(
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                            ),
                            color = if (selected) colors.onPrimary else colors.ink,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        } else {
            DecisionDesktopRequiredNote(
                text = stringResource(
                    R.string.decisions_conn_auth_none_hint,
                    humanAppName.ifBlank { stringResource(R.string.decisions_connected_apps_default) },
                ),
            )
        }

        // Never submit bare Approve without a selected connection_id (#AUDIT-10).
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownPrimaryButton(
                label = stringResource(R.string.decisions_approve_access),
                enabled = !busy && approveSubmission != null,
                loading = busy && busyAction == DecisionVerb.APPROVE,
                onClick = {
                    val sub = approveSubmission ?: return@TownPrimaryButton
                    onDispatch(DecisionVerb.APPROVE, sub)
                },
                modifier = Modifier.weight(1f),
            )
            TownSecondaryButton(
                label = stringResource(R.string.decisions_deny),
                enabled = !busy,
                loading = busy && busyAction == DecisionVerb.DENY,
                onClick = {
                    onDispatch(
                        DecisionVerb.DENY,
                        DecisionSubmission(decision = DecisionVerb.DENY, expectedVersion = card.version),
                    )
                },
                modifier = Modifier.weight(1f),
            )
        }
    }
}

@Composable
private fun ProviderKeyBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ProviderKey,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    val appKey = payload.appKey?.takeIf { it.isNotBlank() }
        ?: stringResource(R.string.decisions_connected_apps_default)
    Text(
        text = stringResource(R.string.decisions_provider_key_hint, appKey),
        style = TownTheme.typography.meta,
        color = colors.inkMuted,
    )
    SettingsOrDeclineBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        onDispatch = onDispatch,
    )
}

@Composable
private fun SearchKeyBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.SearchKey,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    Text(
        text = stringResource(R.string.decisions_search_key_hint, payload.backend, payload.reason),
        style = TownTheme.typography.meta,
        color = colors.inkMuted,
    )
    SettingsOrDeclineBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        onDispatch = onDispatch,
    )
}

@Composable
private fun BrowserConnectionBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.BrowserConnection,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    Text(
        text = stringResource(R.string.decisions_browser_hint, payload.computerId),
        style = TownTheme.typography.meta,
        color = colors.inkMuted,
    )
    SettingsOrDeclineBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        secondaryActionLabel = stringResource(
            if (busyAction == DecisionVerb.SKIPPED) R.string.decisions_saving else R.string.decisions_browser_use_builtin,
        ),
        secondaryActionLoading = busyAction == DecisionVerb.SKIPPED,
        onSecondaryAction = {
            onDispatch(
                DecisionVerb.SKIPPED,
                DecisionSubmission(decision = DecisionVerb.SKIPPED, expectedVersion = card.version),
            )
        },
        onDispatch = onDispatch,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ComputerPermissionBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ComputerPermission,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    defaultExpanded: Boolean,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    var expanded by remember(card.decisionId) { mutableStateOf(defaultExpanded) }
    if (payload.subject.isNotBlank() || payload.permissions.isNotEmpty()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (payload.subject.isNotBlank()) {
                TownBadge(label = payload.subject, dotColor = colors.infoDot)
            }
            payload.permissions.forEach { perm ->
                TownBadge(label = systemPermissionLabel(perm), dotColor = colors.warn)
            }
        }
    }
    if (!payload.reason.isNullOrBlank()) {
        Text(text = payload.reason, style = TownTheme.typography.meta, color = colors.inkMuted)
    }
    val legacyCommand = payload.legacyCommand?.takeIf { it.isNotBlank() }
    val legacyDiff = payload.legacyDiff?.takeIf { it.isNotBlank() }
    if (legacyCommand != null) {
        Text(
            text = legacyCommand,
            style = TownTheme.typography.code,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    }
    val hasExpandableLegacyCommand = legacyCommand != null && (legacyCommand.contains('\n') || legacyCommand.length > 48)
    if (hasExpandableLegacyCommand || legacyDiff != null) {
        DecisionDetailsToggleRow(
            label = stringResource(R.string.decisions_details),
            expanded = expanded,
            onToggle = { expanded = !expanded },
        )
        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                if (hasExpandableLegacyCommand) {
                    Text(
                        text = legacyCommand,
                        style = TownTheme.typography.code,
                        color = colors.ink,
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.muted)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                    )
                }
                if (legacyDiff != null) {
                    DecisionDiffPlate(diff = legacyDiff)
                }
            }
        }
    }
    SettingsOrDeclineBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        onDispatch = onDispatch,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ProfileSetupAppsBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ProfileSetupApps,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    if (payload.apps.isNotEmpty()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            payload.apps.forEach { appKey -> TownBadge(label = formatConnectorDisplayName(appKey)) }
        }
    }
    if (!pending) return
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownSecondaryButton(
            label = stringResource(R.string.decisions_skip),
            enabled = !busy,
            loading = busyAction == DecisionVerb.SKIPPED,
            onClick = {
                onDispatch(
                    DecisionVerb.SKIPPED,
                    DecisionSubmission(decision = DecisionVerb.SKIPPED, expectedVersion = card.version),
                )
            },
            modifier = Modifier.weight(1f),
        )
        TownPrimaryButton(
            label = stringResource(
                if (busyAction == DecisionVerb.CONNECTED) R.string.decisions_saving else R.string.decisions_connected_btn,
            ),
            enabled = !busy,
            loading = busyAction == DecisionVerb.CONNECTED,
            onClick = {
                onDispatch(
                    DecisionVerb.CONNECTED,
                    DecisionSubmission(decision = DecisionVerb.CONNECTED, expectedVersion = card.version),
                )
            },
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun ProfileSetupSourcesBody(
    card: DecisionCardDto,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    if (!pending) return
    var linksInput by remember(card.decisionId) { mutableStateOf("") }
    TownTextField(
        value = linksInput,
        onValueChange = { linksInput = it },
        label = stringResource(R.string.decisions_share_links_label),
        placeholder = stringResource(R.string.decisions_share_links_placeholder),
        enabled = !busy,
        singleLine = true,
    )
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownSecondaryButton(
            label = stringResource(R.string.decisions_skip),
            enabled = !busy,
            loading = busyAction == DecisionVerb.SKIPPED,
            onClick = {
                onDispatch(
                    DecisionVerb.SKIPPED,
                    DecisionSubmission(decision = DecisionVerb.SKIPPED, expectedVersion = card.version),
                )
            },
            modifier = Modifier.weight(1f),
        )
        TownPrimaryButton(
            label = stringResource(
                if (busyAction == DecisionVerb.DONE) R.string.decisions_saving else R.string.decisions_done,
            ),
            enabled = !busy,
            loading = busyAction == DecisionVerb.DONE,
            onClick = {
                val links = linksInput.split(",").map { it.trim() }.filter { it.isNotEmpty() }
                onDispatch(
                    DecisionVerb.DONE,
                    DecisionSubmission(
                        decision = DecisionVerb.DONE,
                        expectedVersion = card.version,
                        links = links,
                    ),
                )
            },
            modifier = Modifier.weight(1f),
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun ExternalAccessRequestBody(
    card: DecisionCardDto,
    payload: DecisionCardPayload.ExternalAccessRequest,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    val uriHandler = LocalUriHandler.current
    val providerLabel = externalProviderLabel(payload.provider)
    val pillWorkspace = payload.workspaceName.ifEmpty { payload.workspaceId }
    val agentName = payload.agentDisplayName
        .ifEmpty { card.requester.displayName }
        .ifEmpty { payload.agentActorId }

    if (providerLabel.isNotEmpty() || pillWorkspace.isNotEmpty()) {
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (providerLabel.isNotEmpty()) {
                TownBadge(label = providerLabel, dotColor = colors.infoDot)
            }
            if (pillWorkspace.isNotEmpty()) {
                TownBadge(label = pillWorkspace)
            }
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        if (payload.requesterDisplay.isNotEmpty()) {
            Text(
                text = stringResource(R.string.decisions_external_requester, payload.requesterDisplay),
                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                color = colors.ink,
            )
        }
        if (payload.workspaceDisplay.isNotEmpty()) {
            Text(
                text = stringResource(R.string.decisions_external_workspace, payload.workspaceDisplay),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }
        if (agentName.isNotEmpty()) {
            Text(
                text = stringResource(R.string.decisions_external_agent, agentName),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }
        if (payload.threadDisplay.isNotEmpty()) {
            Text(
                text = stringResource(R.string.decisions_external_thread, payload.threadDisplay),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }
    }

    if (payload.messagePreview.isNotEmpty()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.muted)
                .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Text(
                text = stringResource(R.string.decisions_external_preview_label),
                style = TownTheme.typography.badge,
                color = colors.inkSubtle,
            )
            Text(
                text = payload.messagePreview,
                style = TownTheme.typography.meta,
                color = colors.ink,
            )
        }
    }

    if (payload.externalUrl.isNotEmpty()) {
        TownSecondaryButton(
            label = stringResource(R.string.decisions_external_open_source),
            onClick = { runCatching { uriHandler.openUri(payload.externalUrl) } },
            modifier = Modifier.fillMaxWidth(),
        )
    }

    if (agentName.isNotEmpty()) {
        Text(
            text = stringResource(R.string.decisions_external_security_note, agentName),
            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
            color = colors.inkSubtle,
        )
    }

    ApproveDenyActionBar(
        card = card,
        pending = pending,
        busy = busy,
        busyAction = busyAction,
        approveLabel = stringResource(R.string.decisions_grant_access),
        approvingLabel = stringResource(R.string.decisions_granting_access),
        denyLabel = stringResource(R.string.decisions_decline),
        denyingLabel = stringResource(R.string.decisions_declining),
        requireDenyReason = false,
        onDispatch = onDispatch,
    )
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun CliActionConfirmationBody(
    decoded: DecodedDecisionCard,
    payload: DecisionCardPayload.CliActionConfirmation,
    displayTitle: String,
    currentActorId: String,
    now: Instant,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    defaultExpanded: Boolean,
    armedTwoStep: ArmedTwoStepAction?,
    onArmTwoStep: (ArmedTwoStepAction) -> Unit,
    onCancelTwoStep: () -> Unit,
    onDispatch: (String, DecisionSubmission) -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val card = decoded.raw
    var detailsExpanded by remember(card.decisionId) { mutableStateOf(defaultExpanded) }
    var rationaleExpanded by remember(card.decisionId) { mutableStateOf(false) }

    // Layer 1: Neutral TownBadges with semantic 6dp dots derived strictly from server-frozen fields
    FlowRow(
        horizontalArrangement = Arrangement.spacedBy(6.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        TownBadge(
            label = stringResource(
                if (payload.critical) R.string.decisions_cli_risk_critical else R.string.decisions_cli_risk_high,
            ),
            dotColor = if (payload.critical) colors.dangerDot else colors.warn,
        )
        if (payload.securityDowngrade) {
            TownBadge(
                label = stringResource(R.string.decisions_cli_flag_security_downgrade),
                dotColor = colors.dangerDot,
            )
        }
        if (payload.irreversible) {
            TownBadge(
                label = stringResource(R.string.decisions_cli_flag_irreversible),
                dotColor = colors.dangerDot,
            )
        }
        if (payload.actionCode.isNotEmpty()) {
            TownBadge(label = payload.actionCode)
        }
        if (pending) {
            decoded.expiryCountdown(now)?.let { cd ->
                val cdDot = when (cd.urgency) {
                    ExpiryUrgency.DANGER -> colors.dangerDot
                    ExpiryUrgency.WARNING -> colors.warn
                    ExpiryUrgency.NEUTRAL -> colors.inkMuted
                }
                val cdLabel = if (cd.underOneMinute) {
                    stringResource(R.string.decisions_cli_expires_soon)
                } else {
                    stringResource(R.string.decisions_cli_expires_in_minutes, cd.minutesRemaining)
                }
                TownBadge(label = cdLabel, dotColor = cdDot)
            }
        }
    }

    val canDecideOwner = decoded.canDecideOwner(currentActorId)
    val approveLabel = cliActionApproveLabel(payload)
    val denyLabel = cliActionDenyLabel(payload)

    // Fail-closed gate: missing/malformed server-frozen payload NEVER renders Layer 2/3 or Approve CTA.
    if (!payload.parseValid) {
        DecisionAlertBanner(
            text = stringResource(R.string.decisions_cli_invalid_payload),
            isDanger = true,
        )
        if (!pending) {
            if (decoded.isExpired(now)) {
                DecisionAlertBanner(
                    text = stringResource(cliExpiredNoticeRes(decoded)),
                    isDanger = true,
                )
            }
            return
        }
        if (!canDecideOwner) {
            CliOwnerOnlyNotice(card = card)
            return
        }
        TownSecondaryButton(
            label = if (busyAction == DecisionVerb.DENY) stringResource(R.string.decisions_denying) else denyLabel,
            enabled = !busy,
            loading = busyAction == DecisionVerb.DENY,
            onClick = {
                onDispatch(
                    DecisionVerb.DENY,
                    DecisionSubmission(
                        decision = DecisionVerb.DENY,
                        expectedVersion = card.version,
                        remember = false,
                        approvalScope = null,
                    ),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        )
        return
    }

    // Layer 2: Server-frozen verified details — 1-line summary above + collapsible full diff/command slab
    val hasExpandableCliDetails = payload.frozenDiff.isNotEmpty() ||
        payload.commandPreview.isNotEmpty() ||
        payload.targetSummary.length > 64 ||
        payload.targetSummary.contains('\n')
    if (payload.targetSummary.isNotEmpty()) {
        Text(
            text = stringResource(R.string.decisions_target_label, payload.targetSummary),
            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    } else if (payload.commandPreview.isNotEmpty()) {
        Text(
            text = payload.commandPreview,
            style = TownTheme.typography.code,
            color = colors.ink,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
        )
    } else if (payload.frozenDiff.isNotEmpty()) {
        val countSummary = if (payload.frozenDiff.size == 1) {
            stringResource(R.string.decisions_changes_one)
        } else {
            stringResource(R.string.decisions_changes_count, payload.frozenDiff.size)
        }
        Text(
            text = countSummary,
            style = TownTheme.typography.meta,
            color = colors.inkMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }

    if (hasExpandableCliDetails) {
        DecisionDetailsToggleRow(
            label = stringResource(R.string.decisions_cli_verified_details),
            expanded = detailsExpanded,
            onToggle = { detailsExpanded = !detailsExpanded },
        )
        AnimatedVisibility(visible = detailsExpanded) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(colors.muted)
                    .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                    .padding(10.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (payload.targetSummary.isNotEmpty()) {
                    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(
                            text = stringResource(R.string.decisions_cli_target_label),
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                        )
                        Text(
                            text = payload.targetSummary,
                            style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                            color = colors.ink,
                        )
                    }
                }
                payload.frozenDiff.forEach { item ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.surface)
                            .border(0.5.dp, colors.borderHairline, RoundedCornerShape(8.dp))
                            .padding(horizontal = 9.dp, vertical = 7.dp),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        val fieldLbl = cliDiffFieldLabel(item.rawField)
                        if (fieldLbl.isNotEmpty()) {
                            Text(
                                text = fieldLbl,
                                style = TownTheme.typography.badge,
                                color = colors.inkMuted,
                            )
                        }
                        val beforeLbl = cliDiffValueLabel(item.rawField, item.before)
                        if (beforeLbl.isNotEmpty()) {
                            Text(text = "- $beforeLbl", style = TownTheme.typography.meta, color = colors.danger)
                        }
                        val afterLbl = cliDiffValueLabel(item.rawField, item.after)
                        if (afterLbl.isNotEmpty()) {
                            Text(
                                text = "+ $afterLbl",
                                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.Medium),
                                color = colors.successText,
                            )
                        }
                    }
                }
                if (payload.commandPreview.isNotEmpty()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(8.dp))
                            .background(colors.codePlateBg)
                            .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(8.dp))
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.decisions_cli_command_preview),
                            style = TownTheme.typography.badge,
                            color = colors.codePlateMuted,
                        )
                        Text(
                            text = payload.commandPreview,
                            style = TownTheme.typography.code,
                            color = colors.codePlateInk,
                        )
                    }
                }
            }
        }
    }

    // Layer 3: Untrusted Agent rationale (collapsed by default, inert plain text only)
    if (payload.agentRationale.isNotEmpty()) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.canvas)
                .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
                .padding(horizontal = 10.dp, vertical = 4.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        rationaleExpanded = !rationaleExpanded
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = stringResource(R.string.decisions_cli_rationale_title),
                    style = TownTheme.typography.badge,
                    color = colors.inkMuted,
                    modifier = Modifier.weight(1f),
                )
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = stringResource(
                            if (rationaleExpanded) R.string.decisions_cli_rationale_hide else R.string.decisions_cli_rationale_show,
                        ),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.inkMuted,
                    )
                    TownIcon(
                        resId = R.drawable.ic_town_chevron_down,
                        contentDescription = null,
                        size = 12.dp,
                        tint = colors.inkMuted,
                        modifier = Modifier.rotate(if (rationaleExpanded) 180f else 0f),
                    )
                }
            }
            AnimatedVisibility(visible = rationaleExpanded) {
                Text(
                    text = payload.agentRationale,
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(bottom = 6.dp),
                )
            }
        }
    }

    if (!pending) {
        if (decoded.isExpired(now)) {
            DecisionAlertBanner(
                text = stringResource(cliExpiredNoticeRes(decoded)),
                isDanger = true,
            )
        }
        return
    }

    if (!canDecideOwner) {
        CliOwnerOnlyNotice(card = card)
        return
    }

    Text(
        text = stringResource(R.string.decisions_cli_no_remember_note),
        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
        color = colors.inkMuted,
    )

    val fontScale = LocalDensity.current.fontScale

    if (armedTwoStep != null) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .background(colors.dangerSoft)
                .border(1.dp, colors.danger.copy(alpha = 0.42f), RoundedCornerShape(10.dp))
                .padding(11.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Text(
                text = stringResource(R.string.decisions_cli_arm_confirm_note, armedTwoStep.title),
                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
            )
            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                val stackButtons = shouldStackCliActionButtons(maxWidth.value, fontScale)
                if (stackButtons) {
                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownSecondaryButton(
                            label = stringResource(R.string.decisions_cancel),
                            enabled = !busy,
                            onClick = onCancelTwoStep,
                            horizontalPadding = 10.dp,
                            maxLines = 2,
                            modifier = Modifier.fillMaxWidth(),
                        )
                        TownSolidDestructiveButton(
                            label = stringResource(R.string.decisions_cli_arm_confirm_btn),
                            enabled = !busy,
                            loading = busyAction == armedTwoStep.actionKey,
                            onClick = { onDispatch(armedTwoStep.actionKey, armedTwoStep.submission) },
                            horizontalPadding = 10.dp,
                            maxLines = 2,
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownSecondaryButton(
                            label = stringResource(R.string.decisions_cancel),
                            enabled = !busy,
                            onClick = onCancelTwoStep,
                            horizontalPadding = 10.dp,
                            maxLines = 2,
                        )
                        TownSolidDestructiveButton(
                            label = stringResource(R.string.decisions_cli_arm_confirm_btn),
                            enabled = !busy,
                            loading = busyAction == armedTwoStep.actionKey,
                            onClick = { onDispatch(armedTwoStep.actionKey, armedTwoStep.submission) },
                            horizontalPadding = 10.dp,
                            maxLines = 2,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
        return
    }

    val denyButtonLabel = if (busyAction == DecisionVerb.DENY) stringResource(R.string.decisions_denying) else denyLabel
    val onDenyClick: () -> Unit = {
        onDispatch(
            DecisionVerb.DENY,
            DecisionSubmission(
                decision = DecisionVerb.DENY,
                expectedVersion = card.version,
                remember = false,
                approvalScope = null,
            ),
        )
    }
    val approveButtonLabel = if (busyAction == DecisionVerb.APPROVE) stringResource(R.string.decisions_approving) else approveLabel
    val approveSubmission = DecisionSubmission(
        decision = DecisionVerb.APPROVE,
        expectedVersion = card.version,
        remember = false,
        approvalScope = null,
    )
    val onApproveClick: () -> Unit = {
        if (payload.requiresTwoStep) {
            haptics?.confirm()
            onArmTwoStep(ArmedTwoStepAction(DecisionVerb.APPROVE, approveSubmission, displayTitle))
        } else {
            onDispatch(DecisionVerb.APPROVE, approveSubmission)
        }
    }

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val stackButtons = shouldStackCliActionButtons(maxWidth.value, fontScale)
        if (stackButtons) {
            Column(
                modifier = Modifier.fillMaxWidth(),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = denyButtonLabel,
                    enabled = !busy,
                    loading = busyAction == DecisionVerb.DENY,
                    onClick = onDenyClick,
                    horizontalPadding = 10.dp,
                    maxLines = 2,
                    modifier = Modifier.fillMaxWidth(),
                )
                if (payload.requiresTwoStep) {
                    TownDestructiveButton(
                        label = approveButtonLabel,
                        enabled = !busy,
                        loading = busyAction == DecisionVerb.APPROVE,
                        onClick = onApproveClick,
                        horizontalPadding = 10.dp,
                        maxLines = 2,
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    TownPrimaryButton(
                        label = approveButtonLabel,
                        enabled = !busy,
                        loading = busyAction == DecisionVerb.APPROVE,
                        onClick = onApproveClick,
                        horizontalPadding = 10.dp,
                        maxLines = 2,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = denyButtonLabel,
                    enabled = !busy,
                    loading = busyAction == DecisionVerb.DENY,
                    onClick = onDenyClick,
                    horizontalPadding = 10.dp,
                    maxLines = 2,
                    modifier = Modifier.weight(1f),
                )
                if (payload.requiresTwoStep) {
                    TownDestructiveButton(
                        label = approveButtonLabel,
                        enabled = !busy,
                        loading = busyAction == DecisionVerb.APPROVE,
                        onClick = onApproveClick,
                        horizontalPadding = 10.dp,
                        maxLines = 2,
                        modifier = Modifier.weight(1f),
                    )
                } else {
                    TownPrimaryButton(
                        label = approveButtonLabel,
                        enabled = !busy,
                        loading = busyAction == DecisionVerb.APPROVE,
                        onClick = onApproveClick,
                        horizontalPadding = 10.dp,
                        maxLines = 2,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }
    }
}

@Composable
private fun CliOwnerOnlyNotice(card: DecisionCardDto) {
    val colors = TownTheme.colors
    val ownerName = sanitizeCliActionSingleLine(card.decisionOwner.displayName, 80)
    val msg = if (ownerName.isNotEmpty()) {
        stringResource(R.string.decisions_cli_owner_only, ownerName)
    } else {
        stringResource(R.string.decisions_cli_owner_only_generic)
    }
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 11.dp, vertical = 9.dp),
    ) {
        Text(text = msg, style = TownTheme.typography.meta, color = colors.inkMuted)
    }
}

@Composable
private fun DecisionDetailsToggleRow(
    label: String,
    expanded: Boolean,
    onToggle: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(RoundedCornerShape(6.dp))
            .clickable(role = Role.Button) {
                haptics?.tick()
                onToggle()
            }
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.badge,
            color = colors.inkMuted,
        )
        TownIcon(
            resId = R.drawable.ic_town_chevron_down,
            contentDescription = null,
            size = 13.dp,
            tint = colors.inkSubtle,
            modifier = Modifier.rotate(if (expanded) 180f else 0f),
        )
    }
}

@Composable
private fun DecisionDesktopRequiredNote(text: String) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, RoundedCornerShape(10.dp))
            .padding(horizontal = 11.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_info,
            contentDescription = null,
            size = 15.dp,
            tint = colors.inkMuted,
        )
        Text(
            text = text,
            style = TownTheme.typography.meta,
            color = colors.inkSecondary,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun SettingsOrDeclineBar(
    card: DecisionCardDto,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    onDispatch: (String, DecisionSubmission) -> Unit,
    secondaryActionLabel: String? = null,
    secondaryActionLoading: Boolean = false,
    onSecondaryAction: (() -> Unit)? = null,
) {
    if (!pending) return
    DecisionDesktopRequiredNote(text = stringResource(R.string.decisions_desktop_required_note))
    val declineBtnLabel = stringResource(
        if (busyAction == DecisionVerb.DENY) R.string.decisions_declining else R.string.decisions_decline,
    )
    if (!secondaryActionLabel.isNullOrBlank() && onSecondaryAction != null) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownDestructiveButton(
                label = declineBtnLabel,
                enabled = !busy,
                loading = busyAction == DecisionVerb.DENY,
                onClick = {
                    onDispatch(
                        DecisionVerb.DENY,
                        DecisionSubmission(decision = DecisionVerb.DENY, expectedVersion = card.version),
                    )
                },
                modifier = Modifier.weight(1f),
            )
            TownSecondaryButton(
                label = secondaryActionLabel,
                enabled = !busy,
                loading = secondaryActionLoading,
                onClick = onSecondaryAction,
                modifier = Modifier.weight(1f),
            )
        }
    } else {
        TownDestructiveButton(
            label = declineBtnLabel,
            enabled = !busy,
            loading = busyAction == DecisionVerb.DENY,
            onClick = {
                onDispatch(
                    DecisionVerb.DENY,
                    DecisionSubmission(decision = DecisionVerb.DENY, expectedVersion = card.version),
                )
            },
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun ApproveDenyActionBar(
    card: DecisionCardDto,
    pending: Boolean,
    busy: Boolean,
    busyAction: String?,
    approveLabel: String,
    denyLabel: String,
    requireDenyReason: Boolean,
    onDispatch: (String, DecisionSubmission) -> Unit,
    approvingLabel: String = stringResource(R.string.decisions_approving),
    denyingLabel: String = stringResource(R.string.decisions_denying),
) {
    if (!pending) return
    val colors = TownTheme.colors
    var denyExpanded by remember(card.decisionId) { mutableStateOf(false) }
    var denyReason by remember(card.decisionId) { mutableStateOf("") }
    var denyReasonErr by remember(card.decisionId) { mutableStateOf(false) }

    if (denyExpanded) {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            TownTextField(
                value = denyReason,
                onValueChange = {
                    denyReason = it
                    if (it.isNotBlank()) denyReasonErr = false
                },
                label = stringResource(
                    if (requireDenyReason) R.string.decisions_reason_required_label else R.string.decisions_reason_label,
                ),
                placeholder = stringResource(R.string.decisions_reason_placeholder),
                enabled = !busy,
                isError = denyReasonErr,
                singleLine = true,
            )
            if (denyReasonErr && requireDenyReason && denyReason.isBlank()) {
                Text(
                    text = stringResource(R.string.decisions_reason_required_error),
                    style = TownTheme.typography.badge,
                    color = colors.danger,
                )
            }
        }
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownDestructiveButton(
            label = if (busyAction == DecisionVerb.DENY) denyingLabel else denyLabel,
            enabled = !busy,
            loading = busyAction == DecisionVerb.DENY,
            onClick = {
                val trimmed = denyReason.trim()
                if (requireDenyReason && trimmed.isEmpty()) {
                    denyExpanded = true
                    denyReasonErr = true
                    return@TownDestructiveButton
                }
                denyReasonErr = false
                onDispatch(
                    DecisionVerb.DENY,
                    DecisionSubmission(
                        decision = DecisionVerb.DENY,
                        expectedVersion = card.version,
                        comment = trimmed.takeIf { it.isNotEmpty() },
                    ),
                )
            },
            modifier = Modifier.weight(1f),
        )
        TownPrimaryButton(
            label = if (busyAction == DecisionVerb.APPROVE) approvingLabel else approveLabel,
            enabled = !busy,
            loading = busyAction == DecisionVerb.APPROVE,
            onClick = {
                onDispatch(
                    DecisionVerb.APPROVE,
                    DecisionSubmission(decision = DecisionVerb.APPROVE, expectedVersion = card.version),
                )
            },
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun DecisionDiffPlate(diff: String) {
    val colors = TownTheme.colors
    val lines = remember(diff) { diff.lines().take(24) }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.codePlateBg)
            .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(8.dp))
            .padding(vertical = 8.dp),
    ) {
        lines.forEach { line ->
            val (bg, fg) = when {
                line.startsWith("+") && !line.startsWith("+++") -> colors.diffAddBg to colors.diffAdd
                line.startsWith("-") && !line.startsWith("---") -> colors.diffDelBg to colors.diffDel
                line.startsWith("@@") -> Color.Transparent to colors.diffHunk
                line.startsWith("---") || line.startsWith("+++") -> Color.Transparent to colors.codePlateMuted
                else -> Color.Transparent to colors.codePlateInk
            }
            Text(
                text = line,
                style = TownTheme.typography.code.copy(fontSize = 10.5.sp, lineHeight = 15.5.sp),
                color = fg,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(bg)
                    .padding(horizontal = 10.dp, vertical = 1.dp),
            )
        }
    }
}

@Composable
private fun DecisionScriptPlate(
    path: String,
    sha256: String?,
    body: String,
) {
    val colors = TownTheme.colors
    val lines = remember(body) { body.lines().take(18) }
    val header = buildString {
        append(stringResource(R.string.decisions_script_label))
        if (path.isNotBlank()) append(": $path")
        if (!sha256.isNullOrBlank()) append(" (${truncateCodePoints(sha256.trim(), 16)})")
    }
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(colors.codePlateBg)
            .border(0.75.dp, colors.codePlateBorder, RoundedCornerShape(8.dp))
            .padding(vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = header,
            style = TownTheme.typography.badge,
            color = colors.codePlateMuted,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 10.dp),
        )
        lines.forEach { line ->
            Text(
                text = line,
                style = TownTheme.typography.code.copy(fontSize = 10.5.sp, lineHeight = 15.5.sp),
                color = colors.codePlateInk,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp),
            )
        }
    }
}

@Composable
internal fun DecisionAlertBanner(
    text: String,
    isDanger: Boolean,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(if (isDanger) colors.dangerSoft else colors.warnSoft)
            .padding(horizontal = 10.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = R.drawable.ic_town_alert,
            contentDescription = null,
            size = 15.dp,
            tint = if (isDanger) colors.danger else colors.warnText,
        )
        Text(
            text = text,
            style = TownTheme.typography.meta,
            color = if (isDanger) colors.danger else colors.warnText,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun DecisionStatusBadge(status: String) {
    val colors = TownTheme.colors
    val norm = status.trim().lowercase(Locale.ROOT)
    val (labelRes, dotColor) = when (norm) {
        "pending", "open", "waiting", "requested" -> R.string.decisions_status_pending to colors.warn
        "approved", "succeeded", "consumed", "configured" -> R.string.decisions_status_approved to colors.successDot
        "answered" -> R.string.decisions_status_answered to colors.successDot
        "connected" -> R.string.decisions_status_connected to colors.successDot
        "done" -> R.string.decisions_status_done to colors.successDot
        "granted" -> R.string.decisions_status_granted to colors.successDot
        "denied" -> R.string.decisions_status_denied to colors.dangerDot
        "expired" -> R.string.decisions_status_expired to colors.dangerDot
        "failed" -> R.string.decisions_status_failed to colors.dangerDot
        "executing", "authorizing" -> R.string.decisions_status_executing to colors.infoDot
        "skipped" -> R.string.decisions_status_skipped to colors.inkSubtle
        else -> R.string.decisions_status_decided to colors.inkSubtle
    }
    TownBadge(label = stringResource(labelRes), dotColor = dotColor)
}

@StringRes
internal fun resolveOutcomeLabelRes(raw: String): Int? = when (raw.trim().lowercase(Locale.ROOT)) {
    "approved" -> R.string.decisions_status_approved
    "denied" -> R.string.decisions_status_denied
    "skipped" -> R.string.decisions_status_skipped
    "expired" -> R.string.decisions_status_expired
    "cancelled", "canceled" -> R.string.decisions_outcome_cancelled
    "completed" -> R.string.decisions_outcome_completed
    "done" -> R.string.decisions_status_done
    "answered" -> R.string.decisions_status_answered
    "connected" -> R.string.decisions_status_connected
    "granted" -> R.string.decisions_status_granted
    "failed" -> R.string.decisions_status_failed
    else -> null
}

private fun formatFieldLabel(rawField: String): String =
    rawField.trim()
        .replace('_', ' ')
        .replace('-', ' ')
        .split(' ')
        .filter { it.isNotEmpty() }
        .joinToString(" ") { part -> part.replaceFirstChar { it.titlecase(Locale.ROOT) } }

@StringRes
private fun decisionKindLabelRes(kind: DecisionKind): Int = when (kind) {
    DecisionKind.RUNTIME_PERMISSION -> R.string.decisions_kind_runtime_permission
    DecisionKind.CONNECTOR_WRITE -> R.string.decisions_kind_connector_write
    DecisionKind.QUESTION -> R.string.decisions_kind_question
    DecisionKind.AGENT_CHANGE -> R.string.decisions_kind_agent_change
    DecisionKind.ROOM_CREATION -> R.string.decisions_kind_room_creation
    DecisionKind.CONNECTION_AUTH -> R.string.decisions_kind_connection_auth
    DecisionKind.PROVIDER_KEY -> R.string.decisions_kind_provider_key
    DecisionKind.SEARCH_KEY -> R.string.decisions_kind_search_key
    DecisionKind.BROWSER_CONNECTION -> R.string.decisions_kind_browser_connection
    DecisionKind.COMPUTER_PERMISSION -> R.string.decisions_kind_computer_permission
    DecisionKind.PROFILE_SETUP_APPS -> R.string.decisions_kind_profile_setup_apps
    DecisionKind.PROFILE_SETUP_SOURCES -> R.string.decisions_kind_profile_setup_sources
    DecisionKind.EXTERNAL_ACCESS_REQUEST -> R.string.decisions_kind_external_access_request
    DecisionKind.CLI_ACTION_CONFIRMATION -> R.string.decisions_kind_cli_action_confirmation
    DecisionKind.UNKNOWN -> R.string.decisions_kind_unknown
}

@Composable
private fun agentActionLabel(action: String): String = when (action.trim().lowercase(Locale.ROOT)) {
    "create" -> stringResource(R.string.decisions_agent_action_create)
    "update" -> stringResource(R.string.decisions_agent_action_update)
    "delete" -> stringResource(R.string.decisions_agent_action_delete)
    "enable" -> stringResource(R.string.decisions_agent_action_enable)
    "disable" -> stringResource(R.string.decisions_agent_action_disable)
    else -> action
}

@Composable
private fun externalProviderLabel(provider: String): String = when (provider.trim().lowercase(Locale.ROOT)) {
    "slack" -> stringResource(R.string.decisions_external_provider_slack)
    "github" -> stringResource(R.string.decisions_external_provider_github)
    "linear" -> stringResource(R.string.decisions_external_provider_linear)
    else -> provider.trim()
}

@Composable
private fun systemPermissionLabel(id: String): String = when (id.trim().lowercase(Locale.ROOT)) {
    "screen_recording" -> stringResource(R.string.decisions_perm_screen_recording)
    "accessibility" -> stringResource(R.string.decisions_perm_accessibility)
    "microphone" -> stringResource(R.string.decisions_perm_microphone)
    "camera" -> stringResource(R.string.decisions_perm_camera)
    "automation" -> stringResource(R.string.decisions_perm_automation)
    "full_disk_access" -> stringResource(R.string.decisions_perm_full_disk_access)
    "input_monitoring" -> stringResource(R.string.decisions_perm_input_monitoring)
    else -> id
}

@Composable
internal fun decisionCardDisplayTitle(decoded: DecodedDecisionCard): String {
    val cliPayload = decoded.payload as? DecisionCardPayload.CliActionConfirmation
    if (decoded.kind == DecisionKind.CLI_ACTION_CONFIRMATION && cliPayload != null) {
        return cliActionTitle(cliPayload)
    }
    return decoded.raw.title.ifBlank { stringResource(decisionKindLabelRes(decoded.kind)) }
}

@Composable
private fun cliActionTitle(payload: DecisionCardPayload.CliActionConfirmation): String =
    when (payload.canonicalActionCode) {
        "privacy.policy.downgrade" -> stringResource(R.string.decisions_cli_act_privacy_policy_downgrade_title)
        "privacy.glossary.remove_or_clear" -> stringResource(R.string.decisions_cli_act_privacy_glossary_remove_title)
        "privacy.vault.clear" -> stringResource(R.string.decisions_cli_act_privacy_vault_clear_title)
        "models.download" -> stringResource(R.string.decisions_cli_act_models_download_title)
        "models.remove" -> stringResource(R.string.decisions_cli_act_models_remove_title)
        "models.load.force_memory" -> stringResource(R.string.decisions_cli_act_models_load_force_memory_title)
        "models.kit.apply" -> stringResource(R.string.decisions_cli_act_models_kit_apply_title)
        "models.source.switch" -> stringResource(R.string.decisions_cli_act_models_source_switch_title)
        "models.magpie.takeover" -> stringResource(R.string.decisions_cli_act_models_magpie_takeover_title)
        "models.magpie.restore" -> stringResource(R.string.decisions_cli_act_models_magpie_restore_title)
        "widgets.desktop_pin" -> stringResource(R.string.decisions_cli_act_widgets_desktop_pin_title)
        "room.archive" -> stringResource(R.string.decisions_cli_act_room_archive_title)
        "prefs.security.change" -> stringResource(R.string.decisions_cli_act_prefs_security_change_title)
        "" -> stringResource(R.string.decisions_cli_fallback_title_empty)
        else -> stringResource(R.string.decisions_cli_fallback_title, payload.canonicalActionCode)
    }

@Composable
private fun cliActionApproveLabel(payload: DecisionCardPayload.CliActionConfirmation): String =
    when (payload.canonicalActionCode) {
        "privacy.policy.downgrade" -> stringResource(R.string.decisions_cli_act_privacy_policy_downgrade_approve)
        "privacy.glossary.remove_or_clear" -> stringResource(R.string.decisions_cli_act_privacy_glossary_remove_approve)
        "privacy.vault.clear" -> stringResource(R.string.decisions_cli_act_privacy_vault_clear_approve)
        "models.download" -> stringResource(R.string.decisions_cli_act_models_download_approve)
        "models.remove" -> stringResource(R.string.decisions_cli_act_models_remove_approve)
        "models.load.force_memory" -> stringResource(R.string.decisions_cli_act_models_load_force_memory_approve)
        "models.kit.apply" -> stringResource(R.string.decisions_cli_act_models_kit_apply_approve)
        "models.source.switch" -> stringResource(R.string.decisions_cli_act_models_source_switch_approve)
        "models.magpie.takeover" -> stringResource(R.string.decisions_cli_act_models_magpie_takeover_approve)
        "models.magpie.restore" -> stringResource(R.string.decisions_cli_act_models_magpie_restore_approve)
        "widgets.desktop_pin" -> stringResource(R.string.decisions_cli_act_widgets_desktop_pin_approve)
        "room.archive" -> stringResource(R.string.decisions_cli_act_room_archive_approve)
        "prefs.security.change" -> stringResource(R.string.decisions_cli_act_prefs_security_change_approve)
        else -> stringResource(R.string.decisions_cli_fallback_approve)
    }

@Composable
private fun cliActionDenyLabel(payload: DecisionCardPayload.CliActionConfirmation): String =
    when (payload.canonicalActionCode) {
        "privacy.policy.downgrade" -> stringResource(R.string.decisions_cli_act_privacy_policy_downgrade_deny)
        "privacy.glossary.remove_or_clear" -> stringResource(R.string.decisions_cli_act_privacy_glossary_remove_deny)
        "privacy.vault.clear" -> stringResource(R.string.decisions_cli_act_privacy_vault_clear_deny)
        "models.download" -> stringResource(R.string.decisions_cli_act_models_download_deny)
        "models.remove" -> stringResource(R.string.decisions_cli_act_models_remove_deny)
        "models.load.force_memory" -> stringResource(R.string.decisions_cli_act_models_load_force_memory_deny)
        "models.kit.apply" -> stringResource(R.string.decisions_cli_act_models_kit_apply_deny)
        "models.source.switch" -> stringResource(R.string.decisions_cli_act_models_source_switch_deny)
        "models.magpie.takeover" -> stringResource(R.string.decisions_cli_act_models_magpie_takeover_deny)
        "models.magpie.restore" -> stringResource(R.string.decisions_cli_act_models_magpie_restore_deny)
        "widgets.desktop_pin" -> stringResource(R.string.decisions_cli_act_widgets_desktop_pin_deny)
        "room.archive" -> stringResource(R.string.decisions_cli_act_room_archive_deny)
        "prefs.security.change" -> stringResource(R.string.decisions_cli_act_prefs_security_change_deny)
        else -> stringResource(R.string.decisions_cli_fallback_deny)
    }

@Composable
private fun cliDiffFieldLabel(rawField: String): String {
    val norm = rawField.trim().lowercase(Locale.ROOT).replace('-', '_')
    return when (norm) {
        "privacy_mode" -> stringResource(R.string.decisions_cli_diff_privacy_mode)
        "mode" -> stringResource(R.string.decisions_cli_diff_mode)
        "task_kind" -> stringResource(R.string.decisions_cli_diff_task_kind)
        "routing_tier", "tier" -> stringResource(R.string.decisions_cli_diff_routing_tier)
        "require_airlock", "require_privacy_airlock_on_cloud" -> stringResource(R.string.decisions_cli_diff_require_airlock)
        "glossary_count" -> stringResource(R.string.decisions_cli_diff_glossary_count)
        "vault_entries" -> stringResource(R.string.decisions_cli_diff_vault_entries)
        "model_id", "model" -> stringResource(R.string.decisions_cli_diff_model_id)
        "disk_size" -> stringResource(R.string.decisions_cli_diff_disk_size)
        "memory_guard", "memory_guard_override" -> stringResource(R.string.decisions_cli_diff_memory_guard)
        "gateway_target" -> stringResource(R.string.decisions_cli_diff_gateway_target)
        "gateway_port", "port" -> stringResource(R.string.decisions_cli_diff_gateway_port)
        "magpie_takeover" -> stringResource(R.string.decisions_cli_diff_magpie_takeover)
        "runtime" -> stringResource(R.string.decisions_cli_diff_runtime)
        "screen_recall" -> stringResource(R.string.decisions_cli_diff_screen_recall)
        "time_window" -> stringResource(R.string.decisions_cli_diff_time_window)
        "desktop_pinned" -> stringResource(R.string.decisions_cli_diff_desktop_pinned)
        "room_state" -> stringResource(R.string.decisions_cli_diff_room_state)
        "setting_key" -> stringResource(R.string.decisions_cli_diff_setting_key)
        "computer" -> stringResource(R.string.decisions_cli_diff_computer)
        "model_source" -> stringResource(R.string.decisions_cli_diff_model_source)
        "kit_version" -> stringResource(R.string.decisions_cli_diff_kit_version)
        else -> rawField.replace('_', ' ').replace('-', ' ').split(' ')
            .filter { it.isNotEmpty() }
            .joinToString(" ") { part -> part.replaceFirstChar { it.titlecase(Locale.ROOT) } }
    }
}

@Composable
private fun cliDiffValueLabel(rawField: String, rawValue: String): String {
    val trimmed = rawValue.trim()
    if (trimmed.isEmpty()) return ""
    val normField = rawField.trim().lowercase(Locale.ROOT).replace('-', '_')
    val normVal = trimmed.lowercase(Locale.ROOT).replace('-', '_')
    val boolFields = setOf(
        "privacy_mode", "mode", "require_airlock", "require_privacy_airlock_on_cloud",
        "memory_guard", "memory_guard_override", "magpie_takeover", "screen_recall", "desktop_pinned",
    )
    return when (normVal) {
        "strict" -> stringResource(R.string.decisions_cli_val_strict)
        "balanced" -> stringResource(R.string.decisions_cli_val_balanced)
        "standard" -> stringResource(R.string.decisions_cli_val_standard)
        "permissive" -> stringResource(R.string.decisions_cli_val_permissive)
        "off", "false", "disabled" -> if (normField in boolFields) stringResource(R.string.decisions_cli_val_off) else trimmed
        "on", "true", "enabled" -> if (normField in boolFields) stringResource(R.string.decisions_cli_val_on) else trimmed
        "local_only" -> stringResource(R.string.decisions_cli_val_local_only)
        "local_first_escalate" -> stringResource(R.string.decisions_cli_val_local_first_escalate)
        "cloud_with_airlock" -> stringResource(R.string.decisions_cli_val_cloud_with_airlock)
        "cloud_direct" -> stringResource(R.string.decisions_cli_val_cloud_direct)
        "active" -> stringResource(R.string.decisions_cli_val_active)
        "archived" -> stringResource(R.string.decisions_cli_val_archived)
        else -> trimmed
    }
}
