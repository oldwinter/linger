package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.BrowserConnectionStatusDto
import dev.oldwinter.lingerx.core.ByokFormDraft
import dev.oldwinter.lingerx.core.ByokModelDto
import dev.oldwinter.lingerx.core.ByokTestResultDto
import dev.oldwinter.lingerx.core.ComputerPermissionStatusDto
import dev.oldwinter.lingerx.core.ForceLoadDialogState
import dev.oldwinter.lingerx.core.LocalComputerAppGrantDto
import dev.oldwinter.lingerx.core.LocalComputerDto
import dev.oldwinter.lingerx.core.MakeRoomDialogState
import dev.oldwinter.lingerx.core.ModelSourceStatusDto
import dev.oldwinter.lingerx.core.OpsMemoryMath
import dev.oldwinter.lingerx.core.OpsModelSourceHelper
import dev.oldwinter.lingerx.core.RemoveModelDialogState
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatByokBackendLabel
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.util.Locale

private enum class ByokPendingAction {
    TEST,
    BROWSE,
    APPLY,
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ComputerPermissionsSheet(
    computerId: String,
    loading: Boolean,
    status: ComputerPermissionStatusDto?,
    busyKey: String?,
    appGrants: List<LocalComputerAppGrantDto>,
    revokingGrantId: String?,
    error: String?,
    onDismiss: () -> Unit,
    onActPermission: (subject: String, permissionId: String, action: String) -> Unit,
    onRevokeGrant: (grantId: String) -> Unit,
) {
    val colors = TownTheme.colors

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ops_perms_title),
        subtitle = status?.let { listOf(it.host, it.platform).filter { s -> s.isNotBlank() }.joinToString(" · ") }
            ?: stringResource(R.string.ops_perms_subtitle),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (!error.isNullOrBlank()) {
                TownNoticeBanner(message = error, isError = true)
            }

            if (loading && status == null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 28.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(22.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else if (status != null) {
                status.subjects.forEach { subj ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.ops_perms_subject_title, subj.subject),
                            style = TownTheme.typography.cardTitle,
                            color = colors.ink,
                        )

                        subj.permissions.forEachIndexed { idx, perm ->
                            if (idx > 0) {
                                TownHairline(color = colors.borderHairline)
                            }
                            val key = "${subj.subject}:${perm.id}"
                            val isBusy = busyKey == key
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = TownTheme.spacing.touchTarget),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = systemPermissionLabel(perm.id),
                                        style = TownTheme.typography.rowTitle,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                TownBadge(
                                    label = stringResource(
                                        if (perm.isGranted) R.string.ops_perms_granted else R.string.ops_perms_denied,
                                    ),
                                    dotColor = if (perm.isGranted) colors.successDot else colors.warn,
                                )
                                if (!perm.isGranted) {
                                    val action = if (perm.canPrompt) "prompt" else "open_settings"
                                    val label = stringResource(
                                        if (perm.canPrompt) R.string.ops_perms_prompt_btn else R.string.ops_perms_settings_btn,
                                    )
                                    TownCompactButton(
                                        label = label,
                                        loading = isBusy,
                                        enabled = !isBusy,
                                        onClick = { onActPermission(subj.subject, perm.id, action) },
                                    )
                                } else if (perm.relaunchRequired) {
                                    TownCompactButton(
                                        label = stringResource(R.string.ops_perms_relaunch_btn),
                                        loading = isBusy,
                                        enabled = !isBusy,
                                        onClick = { onActPermission(subj.subject, perm.id, "relaunch") },
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Always-Allowed Apps (Per-app Computer Use Grants)
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.ops_grants_title, appGrants.size),
                    style = TownTheme.typography.cardTitle.tabular(),
                    color = colors.ink,
                )
                Text(
                    text = stringResource(R.string.ops_grants_subtitle),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
                if (appGrants.isEmpty()) {
                    Text(
                        text = stringResource(R.string.ops_grants_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkSubtle,
                        modifier = Modifier.padding(vertical = 4.dp),
                    )
                } else {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card),
                    ) {
                        appGrants.forEachIndexed { idx, grant ->
                            if (idx > 0) {
                                TownHairline(startInset = 12.dp, endInset = 12.dp, color = colors.borderHairline)
                            }
                            val revoking = revokingGrantId == grant.id
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 52.dp)
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = grant.appName.ifBlank { grant.bundleId },
                                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = stringResource(
                                            R.string.ops_grants_meta,
                                            grant.agentDisplayName.ifBlank { grant.agentActorId },
                                            grant.bundleId,
                                        ),
                                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                        color = colors.inkMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                TownDestructiveButton(
                                    label = stringResource(R.string.ops_grants_revoke),
                                    loading = revoking,
                                    enabled = revokingGrantId == null,
                                    onClick = { onRevokeGrant(grant.id) },
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ComputerBrowserSheet(
    computerId: String,
    loading: Boolean,
    status: BrowserConnectionStatusDto?,
    busy: Boolean,
    error: String?,
    notice: String?,
    onDismiss: () -> Unit,
    onRefresh: () -> Unit,
    onStartPairing: (profile: String) -> Unit,
    onCancelPairing: () -> Unit,
    onConnectToken: (token: String, profile: String) -> Unit,
    onDisconnect: () -> Unit,
    onDismissBanners: () -> Unit,
) {
    val colors = TownTheme.colors
    var profile by remember(computerId) { mutableStateOf(status?.profile.orEmpty()) }
    var extensionToken by remember(computerId) { mutableStateOf("") }

    LaunchedEffect(status?.profile) {
        val srvProfile = status?.profile.orEmpty()
        if (srvProfile.isNotBlank() && profile.isBlank()) {
            profile = srvProfile
        }
    }

    // Wipe sensitive extension token buffer immediately when sheet closes.
    DisposableEffect(computerId) {
        onDispose { extensionToken = "" }
    }

    val pairingActive = status?.isPairingActive == true

    TownModalSheet(
        onDismissRequest = {
            extensionToken = ""
            onDismiss()
        },
        title = stringResource(R.string.ops_browser_title),
        subtitle = stringResource(R.string.ops_browser_subtitle),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!error.isNullOrBlank()) {
                TownNoticeBanner(
                    message = error,
                    isError = true,
                    onDismiss = onDismissBanners,
                )
            }
            if (!notice.isNullOrBlank()) {
                TownNoticeBanner(
                    message = notice,
                    isError = false,
                    onDismiss = onDismissBanners,
                )
            }

            if (loading && status == null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 20.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(22.dp),
                        strokeWidth = 2.dp,
                        color = colors.ink,
                    )
                }
            } else if (status != null) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    val stateLabel = if (status.isConnected) {
                        stringResource(R.string.ops_browser_state_connected)
                    } else {
                        stringResource(R.string.ops_browser_state_not_connected)
                    }
                    val modeLabel = browserModeLabel(status.mode)
                    val dotColor = when {
                        status.isConnected -> colors.successDot
                        status.state.equals("token_invalid", ignoreCase = true) ||
                            status.state.equals("browser_unavailable", ignoreCase = true) ||
                            status.state.equals("extension_unavailable", ignoreCase = true) -> colors.warn
                        else -> colors.infoDot
                    }
                    TownBadge(
                        label = "$stateLabel ($modeLabel)",
                        dotColor = dotColor,
                    )
                    status.extension?.takeIf { it.isNotBlank() }?.let { ext ->
                        TownBadge(label = ext)
                    }
                }
                status.message?.takeIf { it.isNotBlank() }?.let { msg ->
                    Text(
                        text = msg,
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            }

            if (pairingActive && status?.pairing != null) {
                val code = status.pairing.code?.trim()?.takeIf { it.isNotEmpty() } ?: "----"
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.ink.copy(alpha = 0.25f), TownTheme.shapes.card)
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = stringResource(R.string.ops_browser_pairing_title),
                        style = TownTheme.typography.eyebrow.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                    )
                    Text(
                        text = code,
                        style = TownTheme.typography.code.copy(
                            fontSize = 28.sp,
                            lineHeight = 34.sp,
                            fontWeight = FontWeight.SemiBold,
                            letterSpacing = 4.sp,
                        ),
                        color = colors.ink,
                    )
                    Text(
                        text = stringResource(R.string.ops_browser_pairing_hint),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        TownSecondaryButton(
                            label = stringResource(R.string.ops_browser_refresh_btn),
                            leadingIconRes = R.drawable.ic_town_refresh,
                            enabled = !busy,
                            onClick = onRefresh,
                            modifier = Modifier.weight(1f),
                        )
                        TownDestructiveButton(
                            label = stringResource(R.string.ops_browser_cancel_pairing_btn),
                            enabled = !busy,
                            onClick = onCancelPairing,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }

            TownTextField(
                value = profile,
                onValueChange = { profile = it },
                label = stringResource(R.string.ops_browser_profile_label),
                placeholder = stringResource(R.string.ops_browser_profile_placeholder),
                enabled = !busy,
            )

            TownPrimaryButton(
                label = stringResource(R.string.ops_browser_start_pairing_btn),
                loading = busy,
                enabled = !busy && !pairingActive,
                onClick = { onStartPairing(profile) },
                modifier = Modifier.fillMaxWidth(),
            )

            TownHairline(color = colors.borderHairline)

            TownTextField(
                value = extensionToken,
                onValueChange = { extensionToken = it },
                label = stringResource(R.string.ops_browser_token_label),
                placeholder = stringResource(R.string.ops_browser_token_placeholder),
                isPassword = true,
                enabled = !busy,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.ops_browser_connect_btn),
                    enabled = !busy && extensionToken.trim().isNotEmpty(),
                    onClick = {
                        val tok = extensionToken.trim()
                        val prof = profile.trim()
                        extensionToken = ""
                        onConnectToken(tok, prof)
                    },
                    modifier = Modifier.weight(1f),
                )
                TownDestructiveButton(
                    label = stringResource(R.string.ops_browser_disconnect_btn),
                    enabled = !busy,
                    onClick = onDisconnect,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ByokConfigSheet(
    status: ModelSourceStatusDto?,
    busy: Boolean,
    testResult: ByokTestResultDto?,
    error: String?,
    providerModels: List<ByokModelDto>,
    browserOpen: Boolean,
    onDismiss: () -> Unit,
    onDismissBrowser: () -> Unit,
    onTestConnection: (ByokFormDraft) -> Unit,
    onBrowseModels: (ByokFormDraft) -> Unit,
    onApplyByok: (ByokFormDraft) -> Unit,
    detectedBackend: String? = null,
) {
    val colors = TownTheme.colors
    // Key on upstream protocol rather than full status so background compute polls
    // do not wipe in-progress edits while the user is typing.
    var draft by remember(status?.byok?.protocol) { mutableStateOf(OpsModelSourceHelper.draftFromStatus(status)) }
    var pendingAction by remember { mutableStateOf<ByokPendingAction?>(null) }
    var sawBusy by remember { mutableStateOf(false) }

    LaunchedEffect(busy) {
        if (busy) {
            sawBusy = true
        } else if (sawBusy) {
            if (pendingAction == ByokPendingAction.APPLY && error.isNullOrBlank()) {
                draft = draft.copy(apiKey = "")
            }
            pendingAction = null
            sawBusy = false
        }
    }

    // Wipe sensitive API key buffer when BYOK sheet closes.
    DisposableEffect(Unit) {
        onDispose { draft = draft.copy(apiKey = "") }
    }

    TownModalSheet(
        onDismissRequest = {
            if (!busy) {
                draft = draft.copy(apiKey = "")
                onDismiss()
            }
        },
        title = stringResource(R.string.ops_byok_title),
        subtitle = stringResource(R.string.ops_byok_subtitle),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            if (!error.isNullOrBlank()) {
                TownNoticeBanner(message = error, isError = true)
            }
            if (testResult != null) {
                val msg = if (testResult.ok) {
                    stringResource(
                        R.string.ops_byok_test_ok,
                        testResult.modelId.ifBlank { draft.modelId },
                        testResult.contextWindow,
                    )
                } else {
                    stringResource(R.string.ops_byok_test_not_ok)
                }
                TownNoticeBanner(message = msg, isError = !testResult.ok)
                val backend = testResult.detectedBackend?.takeIf { it.isNotBlank() } ?: detectedBackend
                if (!backend.isNullOrBlank()) {
                    TownBadge(
                        label = stringResource(R.string.telemetry_byok_backend_badge, formatByokBackendLabel(backend)),
                        dotColor = TownTheme.telemetry.weights,
                    )
                }
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.ops_compute_harness_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                TownSegmentedPill(
                    options = listOf(
                        "pi" to stringResource(R.string.ops_compute_harness_pi),
                        "claude" to stringResource(R.string.ops_compute_harness_claude),
                        "codex" to stringResource(R.string.ops_compute_harness_codex),
                    ),
                    selectedKey = draft.runtime,
                    onSelect = { draft = draft.copy(runtime = it) },
                    width = null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.ops_byok_protocol_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                TownSegmentedPill(
                    options = listOf(
                        "openai-chat" to stringResource(R.string.ops_byok_protocol_openai_chat),
                        "openai-responses" to stringResource(R.string.ops_byok_protocol_responses),
                        "anthropic" to stringResource(R.string.ops_byok_protocol_anthropic),
                    ),
                    selectedKey = draft.protocol,
                    onSelect = { draft = draft.copy(protocol = it) },
                    width = null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            TownTextField(
                value = draft.baseUrl,
                onValueChange = { draft = draft.copy(baseUrl = it) },
                label = stringResource(R.string.ops_byok_base_url),
                placeholder = stringResource(R.string.ops_byok_base_url_placeholder),
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Uri,
                    imeAction = ImeAction.Next,
                ),
                enabled = !busy,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownTextField(
                    value = draft.path,
                    onValueChange = { draft = draft.copy(path = it) },
                    label = stringResource(R.string.ops_byok_path),
                    placeholder = stringResource(R.string.ops_byok_path_placeholder),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Uri,
                        imeAction = ImeAction.Next,
                    ),
                    enabled = !busy,
                    modifier = Modifier.weight(0.42f),
                )
                TownTextField(
                    value = draft.endpoint,
                    onValueChange = { draft = draft.copy(endpoint = it) },
                    label = stringResource(R.string.ops_byok_endpoint),
                    placeholder = stringResource(R.string.ops_byok_endpoint_placeholder),
                    keyboardOptions = KeyboardOptions(
                        keyboardType = KeyboardType.Uri,
                        imeAction = ImeAction.Next,
                    ),
                    enabled = !busy,
                    modifier = Modifier.weight(0.58f),
                )
            }

            TownTextField(
                value = draft.modelId,
                onValueChange = { draft = draft.copy(modelId = it) },
                label = stringResource(R.string.ops_byok_model_id),
                placeholder = stringResource(R.string.ops_byok_model_id_placeholder),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Next),
                enabled = !busy,
            )

            TownTextField(
                value = draft.apiKey,
                onValueChange = { draft = draft.copy(apiKey = it) },
                label = stringResource(R.string.ops_byok_api_key),
                placeholder = stringResource(
                    if (draft.keySaved) R.string.ops_byok_api_key_saved_placeholder else R.string.ops_byok_api_key_placeholder,
                ),
                isPassword = true,
                keyboardOptions = KeyboardOptions(
                    keyboardType = KeyboardType.Password,
                    imeAction = ImeAction.Done,
                ),
                enabled = !busy,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.ops_byok_test_btn),
                    enabled = !busy && draft.canTestOrApply,
                    loading = busy && pendingAction == ByokPendingAction.TEST,
                    onClick = {
                        pendingAction = ByokPendingAction.TEST
                        onTestConnection(draft)
                    },
                    modifier = Modifier.weight(1f),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.ops_byok_browse_models_btn),
                    enabled = !busy && draft.canBrowseModels,
                    loading = busy && pendingAction == ByokPendingAction.BROWSE,
                    onClick = {
                        pendingAction = ByokPendingAction.BROWSE
                        onBrowseModels(draft)
                    },
                    modifier = Modifier.weight(1f),
                )
            }

            TownPrimaryButton(
                label = stringResource(R.string.ops_byok_apply_btn),
                loading = busy && pendingAction == ByokPendingAction.APPLY,
                enabled = !busy && draft.canTestOrApply,
                onClick = {
                    pendingAction = ByokPendingAction.APPLY
                    onApplyByok(draft)
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }

    if (browserOpen) {
        ByokProviderModelsSheet(
            models = providerModels,
            selectedModelId = draft.modelId,
            detectedBackend = detectedBackend ?: testResult?.detectedBackend,
            onDismiss = onDismissBrowser,
            onSelectModel = { picked ->
                draft = draft.copy(modelId = picked.id)
                onDismissBrowser()
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ByokProviderModelsSheet(
    models: List<ByokModelDto>,
    selectedModelId: String,
    onDismiss: () -> Unit,
    onSelectModel: (ByokModelDto) -> Unit,
    detectedBackend: String? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var query by remember { mutableStateOf("") }
    val filtered = remember(models, query) {
        val q = query.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) {
            models
        } else {
            models.filter {
                it.id.lowercase(Locale.ROOT).contains(q) ||
                    it.name.orEmpty().lowercase(Locale.ROOT).contains(q)
            }
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.ops_byok_browser_title, models.size),
        subtitle = stringResource(R.string.ops_byok_browser_subtitle),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .imePadding(),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!detectedBackend.isNullOrBlank()) {
                TownBadge(
                    label = stringResource(
                        R.string.telemetry_byok_backend_badge,
                        formatByokBackendLabel(detectedBackend),
                    ),
                    dotColor = TownTheme.telemetry.weights,
                )
            }

            TownTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = stringResource(R.string.ops_byok_browser_search),
                leadingIconRes = R.drawable.ic_town_search,
            )

            if (filtered.isEmpty()) {
                Text(
                    text = stringResource(R.string.ops_byok_browser_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(vertical = 12.dp),
                )
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.card)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card),
                ) {
                    filtered.forEachIndexed { idx, model ->
                        if (idx > 0) {
                            TownHairline(startInset = 12.dp, endInset = 12.dp, color = colors.borderHairline)
                        }
                        val isSelected = model.id == selectedModelId
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 48.dp)
                                .clickable(role = Role.Button) {
                                    haptics?.tick()
                                    onSelectModel(model)
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Column(
                                modifier = Modifier.weight(1f),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = model.displayLabel,
                                    style = TownTheme.typography.rowTitle.copy(
                                        fontWeight = if (isSelected) FontWeight.SemiBold else FontWeight.Medium,
                                    ),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val metaParts = buildList {
                                    model.state?.takeIf { it.isNotBlank() }?.let { st ->
                                        add(
                                            stringResource(
                                                if (st.equals("loaded", ignoreCase = true)) {
                                                    R.string.telemetry_byok_model_loaded
                                                } else {
                                                    R.string.telemetry_byok_model_unloaded
                                                },
                                            ),
                                        )
                                    }
                                    model.parameterSize?.takeIf { it.isNotBlank() }?.let { add(it) }
                                    model.quantization?.takeIf { it.isNotBlank() }?.let { add(it) }
                                    model.effectiveContextWindow?.takeIf { it > 0 }?.let { ctx ->
                                        add(stringResource(R.string.ops_byok_browser_ctx, ctx))
                                    }
                                }
                                if (metaParts.isNotEmpty()) {
                                    Text(
                                        text = metaParts.joinToString(" · "),
                                        style = TownTheme.typography.code,
                                        color = colors.inkMuted,
                                    )
                                }
                            }
                            if (isSelected) {
                                TownIcon(
                                    resId = R.drawable.ic_town_check,
                                    contentDescription = null,
                                    size = 16.dp,
                                    tint = colors.successDot,
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MakeRoomLoadSheet(
    dialog: MakeRoomDialogState,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
    busy: Boolean = false,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = { if (!busy) onDismiss() },
        title = stringResource(R.string.ops_models_make_room_title, dialog.modelName),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                text = stringResource(
                    R.string.ops_models_make_room_body,
                    dialog.unloadNames.joinToString(", "),
                    dialog.modelName,
                ),
                style = TownTheme.typography.body,
                color = colors.inkSecondary,
            )
            if (dialog.shortfallBytes > 0L) {
                Text(
                    text = stringResource(
                        R.string.ops_models_make_room_shortfall,
                        OpsMemoryMath.formatBytes(dialog.shortfallBytes),
                    ),
                    style = TownTheme.typography.meta.tabular(),
                    color = colors.warnText,
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.ops_agents_cancel),
                    enabled = !busy,
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.ops_models_make_room_confirm),
                    loading = busy,
                    enabled = !busy,
                    onClick = onConfirm,
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
fun ForceLoadConfirmSheet(
    dialog: ForceLoadDialogState,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
    busy: Boolean = false,
) {
    val body = if (dialog.shortfallBytes > 0L) {
        stringResource(
            R.string.ops_models_force_load_shortfall,
            OpsMemoryMath.formatBytes(dialog.shortfallBytes),
        )
    } else {
        stringResource(R.string.ops_models_force_load_body)
    }
    TownConfirmSheet(
        title = stringResource(R.string.ops_models_force_load_title, dialog.modelName),
        body = body,
        confirmLabel = stringResource(R.string.ops_models_load_anyway),
        cancelLabel = stringResource(R.string.ops_agents_cancel),
        destructive = true,
        loading = busy,
        onDismiss = onDismiss,
        onConfirm = onConfirm,
    )
}

@Composable
fun RemoveModelConfirmSheet(
    dialog: RemoveModelDialogState,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
    busy: Boolean = false,
) {
    TownConfirmSheet(
        title = stringResource(R.string.ops_models_remove_title, dialog.modelName),
        body = stringResource(R.string.ops_models_remove_body),
        confirmLabel = stringResource(R.string.ops_models_delete_weights),
        cancelLabel = stringResource(R.string.ops_agents_cancel),
        destructive = true,
        loading = busy,
        onDismiss = onDismiss,
        onConfirm = onConfirm,
    )
}

@Composable
fun RemoveComputerConfirmSheet(
    computer: LocalComputerDto,
    busy: Boolean,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    TownConfirmSheet(
        title = stringResource(R.string.ops_compute_remove_computer_title, computer.displayName),
        body = stringResource(R.string.ops_compute_remove_computer_body),
        confirmLabel = stringResource(R.string.ops_compute_remove_computer_confirm),
        cancelLabel = stringResource(R.string.ops_agents_cancel),
        destructive = true,
        loading = busy,
        onDismiss = onDismiss,
        onConfirm = onConfirm,
    )
}

@Composable
private fun systemPermissionLabel(id: String): String = when (id.trim().lowercase(Locale.ROOT)) {
    "screen_recording" -> stringResource(R.string.ops_perms_screen_recording)
    "accessibility" -> stringResource(R.string.ops_perms_accessibility)
    "microphone" -> stringResource(R.string.ops_perms_microphone)
    "camera" -> stringResource(R.string.ops_perms_camera)
    "automation" -> stringResource(R.string.ops_perms_automation)
    "full_disk_access" -> stringResource(R.string.ops_perms_full_disk_access)
    "input_monitoring" -> stringResource(R.string.ops_perms_input_monitoring)
    else -> id
}

@Composable
private fun browserModeLabel(mode: String): String = when (mode.trim().lowercase(Locale.ROOT)) {
    "isolated" -> stringResource(R.string.ops_browser_mode_isolated)
    "user_chrome" -> stringResource(R.string.ops_browser_mode_user_chrome)
    else -> stringResource(R.string.ops_browser_mode_extension)
}
