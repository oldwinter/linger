package dev.oldwinter.lingerx.ui.screens

import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.activity.compose.BackHandler
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.WorkspaceHeader
import androidx.compose.foundation.layout.imePadding
import android.content.Context
import android.content.Intent
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.BuildConfig
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ApkInstaller
import dev.oldwinter.lingerx.core.CompanionDeviceDto
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.ExperimentalFeatureId
import dev.oldwinter.lingerx.core.HostProfileDto
import dev.oldwinter.lingerx.core.RootTab
import dev.oldwinter.lingerx.core.RoutePreference
import dev.oldwinter.lingerx.core.RouteTierKind
import dev.oldwinter.lingerx.core.SettingsBusy
import dev.oldwinter.lingerx.core.SettingsController
import dev.oldwinter.lingerx.core.SettingsDetailSection
import dev.oldwinter.lingerx.core.SettingsScopeDto
import dev.oldwinter.lingerx.core.SettingsUiState
import dev.oldwinter.lingerx.core.UpdatePhase
import dev.oldwinter.lingerx.core.UpdaterSnapshotDto
import dev.oldwinter.lingerx.core.VoicePackPhase
import dev.oldwinter.lingerx.core.VoicePackUiState
import dev.oldwinter.lingerx.core.canRotateToken
import dev.oldwinter.lingerx.core.effectivePreferredRoute
import dev.oldwinter.lingerx.core.formatByteSize
import dev.oldwinter.lingerx.core.fraction
import dev.oldwinter.lingerx.core.hasRelayConfig
import dev.oldwinter.lingerx.core.isOfflineFullFallbackToSlim
import dev.oldwinter.lingerx.core.phase
import dev.oldwinter.lingerx.core.resolveTransparentRoute
import dev.oldwinter.lingerx.core.routeOptions
import dev.oldwinter.lingerx.ui.components.ExploreEntry
import dev.oldwinter.lingerx.ui.components.LocalExperimentalFeatures
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.ModeMenuRow
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.VoicePackActions
import dev.oldwinter.lingerx.ui.components.VoicePackSettingsSection
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

private enum class MorePage { HOME, CONNECTION, SETTINGS }

private sealed interface MoreSheet {
    data class HostActions(val host: HostProfileDto) : MoreSheet
    data class RoutePicker(val host: HostProfileDto) : MoreSheet
    data class ConfirmUnpair(val host: HostProfileDto) : MoreSheet
    data object ConfirmRotate : MoreSheet
    data object ConfirmClearCache : MoreSheet
    data class ConfirmRevoke(val device: CompanionDeviceDto) : MoreSheet
    data object ConfirmDisconnect : MoreSheet
    data object ConfirmDownloadVoicePack : MoreSheet
    data object ConfirmRemoveVoicePack : MoreSheet
    data class ConfirmSlimDowngradeUpdate(val installImmediately: Boolean) : MoreSheet
}

/**
 * Grouped Settings / More tab: active connection, saved computers (switch, route,
 * unpair), paired devices, preferences (theme, language, haptics, Return key,
 * app lock), offline cache, in-app updates, and About. Ports the legacy
 * screens/settings/{settings,preferences,updates}.go and shell/host_switcher.go.
 */
@Composable
fun MoreScreen(
    core: CoreScopeDto,
    settings: SettingsScopeDto,
    settingsUi: SettingsUiState,
    controller: SettingsController,
    nativeCoreActive: Boolean,
    biometricAvailable: Boolean,
    onSelectTheme: (String) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onToggleHaptics: (Boolean) -> Unit,
    onRefresh: () -> Unit,
    onReconnect: () -> Unit = onRefresh,
    onOpenConnect: () -> Unit,
    onOpenWorkspace: () -> Unit = {},
    onDisconnect: () -> Unit,
    onOpenTerminals: () -> Unit = {},
    onOpenBriefing: () -> Unit = {},
    onOpenWorldRadio: () -> Unit = {},
    onOpenQuickTalk: () -> Unit = {},
    onOpenPinnedCards: () -> Unit = {},
    onOpenHelpers: (() -> Unit)? = null,
    onOpenSettingsDetail: (SettingsDetailSection) -> Unit = {},
    onShowToast: (String) -> Unit = {},
    modifier: Modifier = Modifier,
    selectedDetailSection: SettingsDetailSection? = null,
    voicePackState: VoicePackUiState = VoicePackUiState(),
    voicePackActions: VoicePackActions = VoicePackActions(),
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val adaptive = TownTheme.adaptive
    val context = LocalContext.current
    val refreshedToast = stringResource(R.string.more_refreshed_toast)
    val shareTitle = stringResource(R.string.settings_diag_share_title)
    val host = settings.activeHost ?: core.activeHost
    var sheet by remember { mutableStateOf<MoreSheet?>(null) }
    val busy = settingsUi.busy

    LaunchedEffect(host?.id, core.phase) { controller.refreshDevices() }

    val isActuallyConnected = core.demoMode || (core.online && core.phase == "connected")
    val hostSubtitle = when {
        core.demoMode -> stringResource(R.string.more_host_demo_subtitle)
        !core.online -> stringResource(R.string.status_offline)
        core.phase == "connected" -> buildString {
            append(stringResource(R.string.more_host_connected_subtitle))
            if (core.rttMs > 0) append(" · ${core.rttMs} ms")
        }
        core.phase == "connecting" || core.phase == "reconnecting" ->
            stringResource(R.string.more_host_reconnecting_subtitle)
        core.phase == "expired" ->
            stringResource(R.string.more_host_expired_subtitle)
        else -> stringResource(R.string.more_host_disconnected_subtitle)
    }
    val statusBadgeLabel = when {
        core.demoMode -> stringResource(R.string.connect_demo_badge)
        !core.online -> stringResource(R.string.status_offline)
        core.phase == "connected" -> stringResource(R.string.status_online)
        core.phase == "connecting" || core.phase == "reconnecting" -> stringResource(R.string.status_reconnecting)
        core.phase == "expired" -> stringResource(R.string.status_expired)
        else -> stringResource(R.string.status_disconnected)
    }
    val statusBadgeDot = when {
        core.demoMode -> colors.inkSubtle
        !core.online -> colors.dangerDot
        core.phase == "connected" -> colors.successDot
        core.phase == "connecting" || core.phase == "reconnecting" -> colors.warn
        else -> colors.dangerDot
    }
    val refreshOrReconnectLabel = if (!isActuallyConnected) {
        stringResource(R.string.more_reconnect_action)
    } else {
        stringResource(R.string.common_refresh)
    }

    val modes = LocalModes.current
    var page by rememberSaveable { mutableStateOf(if (selectedDetailSection == null) MorePage.HOME else MorePage.SETTINGS) }
    var search by rememberSaveable { mutableStateOf("") }
    val query = search.trim()
    val home = rememberScrollState()
    val preferences = rememberScrollState()
    val searchScope = rememberCoroutineScope()
    val connection = rememberScrollState()
    val scroll = when (page) {
        MorePage.HOME -> home
        MorePage.SETTINGS -> preferences
        MorePage.CONNECTION -> connection
    }
    fun back() {
        if (page == MorePage.SETTINGS && search.isNotEmpty()) search = ""
        else page = MorePage.HOME
    }
    BackHandler(enabled = page != MorePage.HOME && selectedDetailSection == null && sheet == null) { back() }
    val moreRouteBadge = remember(core, settings.routeDiagnostics, host) {
        resolveTransparentRoute(
            activeHost = host,
            routeDiagnostics = core.routeDiagnostics ?: settings.routeDiagnostics,
            activeRouteTier = core.activeRouteTier,
            activeVia = core.activeVia,
            activeEndpoint = core.activeEndpoint,
            rttMs = core.rttMs,
            relayEncrypted = core.relayEncrypted,
            relayHost = core.relayHost,
            staticPublicKeyPinned = core.staticPublicKeyPinned,
            spkiPinned = core.spkiPinned,
        )
    }

    TownReadableContainer {
        Column(
            modifier.fillMaxSize().background(if (page == MorePage.HOME) colors.canvasFlush else colors.canvas)
                .statusBarsPadding().imePadding()
                .then(if (adaptive.useNavRail) Modifier.navigationBarsPadding() else Modifier),
        ) {
            if (page == MorePage.HOME) {
                WorkspaceHeader(stringResource(R.string.tab_more), { page = MorePage.CONNECTION }, actions = {
                    TownCompactIconButton(R.drawable.ic_town_settings, stringResource(R.string.graphite_settings),
                        { page = MorePage.SETTINGS })
                })
            } else {
                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                    TownCompactIconButton(R.drawable.ic_town_back, stringResource(R.string.chat_back_a11y), { back() })
                    Text(stringResource(if (page == MorePage.SETTINGS) R.string.graphite_settings else R.string.more_section_connection),
                        style = TownTheme.typography.subScreenTitle, color = colors.ink)
                }
                if (page == MorePage.SETTINGS) {
                    TownTextField(search, {
                        search = it
                        searchScope.launch { preferences.scrollTo(0) }
                    }, Modifier.padding(horizontal = adaptive.pageHorizontalPadding),
                        placeholder = stringResource(R.string.graphite_find_settings), leadingIconRes = R.drawable.ic_town_search)
                }
            }
            Column(
                Modifier.fillMaxWidth().weight(1f).verticalScroll(scroll)
                    .padding(horizontal = adaptive.pageHorizontalPadding).padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when (page) {
                    MorePage.HOME -> {
                        SettingsCard(verticalPadding = 8.dp) {
                            TownSheetActionRow(R.drawable.ic_town_cpu,
                                host?.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.more_section_connection),
                                { page = MorePage.CONNECTION }, subtitle = hostSubtitle)
                            if (!core.demoMode && isActuallyConnected && moreRouteBadge.tier != RouteTierKind.UNKNOWN) {
                                TransparentRouteBadge(route = moreRouteBadge, onDarkChrome = false, compact = true)
                            }
                        }
                        if (modes != null) {
                            SettingsCard(verticalPadding = 2.dp, horizontalPadding = 0.dp) {
                                if (onOpenHelpers != null) {
                                    TownSheetActionRow(
                                        iconRes = R.drawable.ic_town_sparkles,
                                        label = stringResource(R.string.helpers_title),
                                        onClick = onOpenHelpers,
                                    )
                                }
                                TownHairline()
                                if (modes.session.simple) {
                                    TownSheetActionRow(
                                        R.drawable.ic_town_live, stringResource(R.string.mode_live), { modes.tool(RootTab.LIVE) },
                                        trailingText = modes.pending.takeIf { it > 0 }?.let { stringResource(R.string.mode_pending, it) },
                                    )
                                }
                                TownSheetActionRow(
                                    R.drawable.ic_town_work, stringResource(R.string.mode_work), { modes.tool(RootTab.WORK) },
                                )
                                if (modes.session.simple) {
                                    TownSheetActionRow(
                                        R.drawable.ic_town_library, stringResource(R.string.tab_library), { modes.tool(RootTab.LIBRARY) },
                                    )
                                }
                                TownHairline()
                                TownSheetActionRow(R.drawable.ic_town_waveform, stringResource(R.string.companion_entry_quicktalk_title), onOpenQuickTalk)
                                TownHairline()
                                TownSheetActionRow(R.drawable.ic_town_settings, stringResource(R.string.graphite_settings), { page = MorePage.SETTINGS })
                                ExploreEntry()
                            }
                        }
                        // Desktop & Developer Tools (Workspaces + Terminals)
                        var desktopToolsOpen by rememberSaveable { mutableStateOf(false) }
                        if (core.blockedTerminalCount == 0) {
                            SettingsDisclosure(stringResource(R.string.workspace_more_section), desktopToolsOpen) {
                                desktopToolsOpen = !desktopToolsOpen
                            }
                        } else {
                            SectionEyebrow(stringResource(R.string.workspace_more_section))
                        }
                        if (desktopToolsOpen || core.blockedTerminalCount > 0) {
                            SettingsCard(verticalPadding = 4.dp, horizontalPadding = 4.dp) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 54.dp)
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(role = Role.Button) {
                                            haptics?.tick()
                                            onOpenWorkspace()
                                        }
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(
                                        modifier = Modifier.size(24.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        TownIcon(
                                            resId = R.drawable.ic_town_folder,
                                            contentDescription = null,
                                            size = 18.dp,
                                            tint = colors.ink,
                                        )
                                    }
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = stringResource(R.string.workspace_more_entry_title),
                                            style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                                            color = colors.ink,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = stringResource(R.string.workspace_more_entry_subtitle),
                                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkMuted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    TownIcon(
                                        resId = R.drawable.ic_town_chevron_right,
                                        contentDescription = null,
                                        size = 15.dp,
                                        tint = colors.inkSubtle,
                                    )
                                }
                                TownHairline(startInset = 44.dp)
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(min = 54.dp)
                                        .clip(RoundedCornerShape(8.dp))
                                        .clickable(role = Role.Button) {
                                            haptics?.tick()
                                            onOpenTerminals()
                                        }
                                        .padding(horizontal = 10.dp, vertical = 8.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(
                                        modifier = Modifier.size(24.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        TownIcon(
                                            resId = R.drawable.ic_town_terminal,
                                            contentDescription = null,
                                            size = 18.dp,
                                            tint = colors.ink,
                                        )
                                    }
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(
                                            text = stringResource(R.string.terminals_title),
                                            style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                                            color = colors.ink,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                        Text(
                                            text = stringResource(R.string.terminals_more_entry_subtitle),
                                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkMuted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    TownIcon(
                                        resId = R.drawable.ic_town_chevron_right,
                                        contentDescription = null,
                                        size = 15.dp,
                                        tint = colors.inkSubtle,
                                    )
                                }
                            }
                        }

                        // Companion Surfaces (QuickTalk + opt-in Briefing, World Radio & Pinned Cards)
                        val labs = LocalExperimentalFeatures.current
                        val simpleMode = modes?.session?.simple == true
                        val showBriefingEntry = labs?.isEffectiveEnabled(ExperimentalFeatureId.VOICE_COMPANION_BOT_FM, simpleMode) == true
                        val showPinnedCardsEntry = labs?.isEffectiveEnabled(ExperimentalFeatureId.TEAR_OFF_PINNED_CARDS, simpleMode) == true
                        if (showBriefingEntry || showPinnedCardsEntry) {
                        SectionEyebrow(stringResource(R.string.companion_more_section))
                        SettingsCard(verticalPadding = 4.dp) {
                            if (showBriefingEntry) {
                                CompanionEntryRow(
                                    iconRes = R.drawable.ic_town_waveform,
                                    title = stringResource(R.string.companion_entry_briefing_title),
                                    subtitle = stringResource(R.string.companion_entry_briefing_subtitle),
                                    onClick = {
                                        haptics?.tick()
                                        onOpenBriefing()
                                    },
                                )
                                TownHairline(startInset = 28.dp)
                                CompanionEntryRow(
                                    iconRes = R.drawable.ic_town_globe,
                                    title = stringResource(R.string.world_radio_more_entry_title),
                                    subtitle = stringResource(R.string.world_radio_more_entry_subtitle),
                                    onClick = {
                                        haptics?.tick()
                                        onOpenWorldRadio()
                                    },
                                )
                            }
                            if (showPinnedCardsEntry) {
                                if (showBriefingEntry) TownHairline(startInset = 28.dp)
                                CompanionEntryRow(
                                    iconRes = R.drawable.ic_town_pin,
                                    title = stringResource(R.string.companion_entry_pinned_title),
                                    subtitle = stringResource(R.string.companion_entry_pinned_subtitle),
                                    onClick = {
                                        haptics?.tick()
                                        onOpenPinnedCards()
                                    },
                                )
                            }
                        }

                        }
                    }
                    MorePage.CONNECTION -> {
                        // Connection
                        SectionEyebrow(stringResource(R.string.more_section_connection))
                        SettingsCard(verticalPadding = 12.dp, spacing = 8.dp) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                TownIcon(resId = R.drawable.ic_town_cpu, contentDescription = null, size = 19.dp, tint = colors.ink)
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = host?.name?.takeIf { it.isNotBlank() } ?: stringResource(R.string.connect_nearby_heading),
                                        style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = hostSubtitle,
                                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                        color = colors.inkMuted,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                TownBadge(
                                    label = statusBadgeLabel,
                                    dotColor = statusBadgeDot,
                                )
                            }
                            if (isActuallyConnected && moreRouteBadge.tier != RouteTierKind.UNKNOWN) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    TransparentRouteBadge(route = moreRouteBadge, onDarkChrome = false, compact = true)
                                    if (moreRouteBadge.tier == RouteTierKind.RELAY && moreRouteBadge.relayHost.isNotBlank()) {
                                        Text(
                                            text = stringResource(R.string.route_relay_host_label, moreRouteBadge.relayHost),
                                            style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkMuted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                }
                            }
                            TownHairline()
                            BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                                if (maxWidth < 236.dp) {
                                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                            TownCompactButton(
                                                label = stringResource(R.string.more_pair_action),
                                                fillWidth = true,
                                                onClick = { onOpenConnect() },
                                                modifier = Modifier.weight(1f),
                                            )
                                            TownCompactButton(
                                                label = refreshOrReconnectLabel,
                                                fillWidth = true,
                                                onClick = {
                                                    if (!isActuallyConnected) {
                                                        onReconnect()
                                                    } else {
                                                        onRefresh()
                                                        onShowToast(refreshedToast)
                                                    }
                                                },
                                                modifier = Modifier.weight(1f),
                                            )
                                        }
                                        TownCompactButton(
                                            label = stringResource(R.string.more_disconnect_action),
                                            destructive = true,
                                            fillWidth = true,
                                            onClick = { sheet = MoreSheet.ConfirmDisconnect },
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                } else {
                                    val compactRow = maxWidth < 280.dp
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(if (compactRow) 6.dp else 8.dp),
                                    ) {
                                        TownCompactButton(
                                            label = stringResource(R.string.more_pair_action),
                                            fillWidth = true,
                                            onClick = { onOpenConnect() },
                                            modifier = Modifier.weight(if (compactRow) 0.8f else 1f),
                                        )
                                        TownCompactButton(
                                            label = refreshOrReconnectLabel,
                                            fillWidth = true,
                                            onClick = {
                                                if (!isActuallyConnected) {
                                                    onReconnect()
                                                } else {
                                                    onRefresh()
                                                    onShowToast(refreshedToast)
                                                }
                                            },
                                            modifier = Modifier.weight(1f),
                                        )
                                        TownCompactButton(
                                            label = stringResource(R.string.more_disconnect_action),
                                            destructive = true,
                                            fillWidth = true,
                                            onClick = { sheet = MoreSheet.ConfirmDisconnect },
                                            modifier = Modifier.weight(if (compactRow) 1.25f else 1f),
                                        )
                                    }
                                }
                            }
                            if (host != null && host.routeOptions().isNotEmpty()) {
                                TownHairline()
                                SettingsValueRow(
                                    label = stringResource(R.string.settings_route_label),
                                    value = routeLabel(host.effectivePreferredRoute()),
                                    onClick = { sheet = MoreSheet.RoutePicker(host) },
                                )
                            }
                            val canRotate = host != null && host.canRotateToken() && core.isConnected && !core.demoMode
                            TownHairline()
                            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                if (canRotate) {
                                    TownCompactButton(
                                        label = stringResource(R.string.settings_rotate_token),
                                        enabled = busy == null,
                                        loading = busy == SettingsBusy.ROTATE_TOKEN,
                                        fillWidth = true,
                                        onClick = { sheet = MoreSheet.ConfirmRotate },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                                TownCompactButton(
                                    label = stringResource(R.string.settings_diag_export),
                                    enabled = busy == null,
                                    loading = busy == SettingsBusy.DIAGNOSTICS,
                                    fillWidth = true,
                                    onClick = {
                                        controller.exportDiagnostics { text -> shareText(context, text, shareTitle) }
                                    },
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }

                        // Saved computers
                        if (settings.hosts.isNotEmpty()) {
                            SectionEyebrow(stringResource(R.string.settings_section_hosts))
                            SettingsCard(verticalPadding = 4.dp) {
                                settings.hosts.forEachIndexed { index, saved ->
                                    if (index > 0) TownHairline()
                                    HostRow(
                                        host = saved,
                                        isActive = saved.id == host?.id,
                                        switching = busy == SettingsBusy.SWITCH_HOST,
                                        enabled = busy == null,
                                        onSwitch = { controller.switchHost(saved) },
                                        onOpenActions = { sheet = MoreSheet.HostActions(saved) },
                                    )
                                }
                            }
                        }

                        // Paired devices on the active Companion desktop
                        if (host?.mode == "companion" && settings.companionDevices.isNotEmpty()) {
                            SectionEyebrow(stringResource(R.string.settings_section_devices))
                            SettingsCard(verticalPadding = 4.dp) {
                                settings.companionDevices.forEachIndexed { index, device ->
                                    if (index > 0) TownHairline()
                                    DeviceRow(
                                        device = device,
                                        enabled = busy == null,
                                        onRevoke = { sheet = MoreSheet.ConfirmRevoke(device) },
                                    )
                                }
                            }
                        }
                    }
                    MorePage.SETTINGS -> {
                        fun matches(vararg labels: Int) = query.isBlank() ||
                            labels.any { context.getString(it).contains(query, ignoreCase = true) }
                        val showPreferences = matches(R.string.more_section_preferences, R.string.mode_title,
                            R.string.connect_theme_label, R.string.connect_language_label, R.string.more_haptics_label,
                            R.string.settings_return_sends_label, R.string.settings_biometric_label)
                        val showConnection = matches(R.string.more_section_connection, R.string.settings_section_hosts,
                            R.string.settings_section_devices, R.string.settings_diag_share_title)
                        val entries = listOf(
                            Triple(
                                SettingsDetailSection.COMPANION,
                                R.drawable.ic_town_shield,
                                R.string.sdepth_more_companion_title to R.string.sdepth_more_companion_sub,
                            ),
                            Triple(
                                SettingsDetailSection.RULES,
                                R.drawable.ic_town_work,
                                R.string.sdepth_more_rules_title to R.string.sdepth_more_rules_sub,
                            ),
                            Triple(
                                SettingsDetailSection.PROFILE,
                                R.drawable.ic_town_library,
                                R.string.sdepth_more_profile_title to R.string.sdepth_more_profile_sub,
                            ),
                            Triple(
                                SettingsDetailSection.INTEGRATIONS,
                                R.drawable.ic_town_globe,
                                R.string.sdepth_more_integ_title to R.string.sdepth_more_integ_sub,
                            ),
                            Triple(
                                SettingsDetailSection.EDGE_AI,
                                R.drawable.ic_town_sparkles,
                                R.string.sdepth_more_edge_title to R.string.sdepth_more_edge_sub,
                            ),
                            Triple(
                                SettingsDetailSection.PRIVACY_ROUTER,
                                R.drawable.ic_town_shield,
                                R.string.sdepth_more_privacy_title to R.string.sdepth_more_privacy_sub,
                            ),
                            Triple(
                                SettingsDetailSection.PUSH_NOTIFICATIONS,
                                R.drawable.ic_town_live,
                                R.string.sdepth_more_push_title to R.string.sdepth_more_push_sub,
                            ),
                            Triple(
                                SettingsDetailSection.LABS,
                                R.drawable.ic_town_sparkles,
                                R.string.sdepth_more_labs_title to R.string.sdepth_more_labs_sub,
                            ),
                        )
                        val filtered = entries.filter { matches(it.third.first, it.third.second, R.string.sdepth_more_section) }
                        val cacheVisible = matches(R.string.settings_section_cache)
                        val voiceVisible = matches(R.string.voice_pack_section_title)
                        val updatesVisible = matches(R.string.settings_section_updates)
                        val aboutVisible = matches(R.string.more_section_about)
                        if (showPreferences) {
                            // Preferences
                            SectionEyebrow(stringResource(R.string.more_section_preferences))
                            SettingsCard(verticalPadding = 6.dp) {
                                ModeMenuRow()
                                TownHairline()
                                SettingsPillRow(
                                    label = stringResource(R.string.connect_theme_label),
                                    options = listOf(
                                        "system" to stringResource(R.string.common_auto),
                                        "light" to stringResource(R.string.connect_theme_light),
                                        "dark" to stringResource(R.string.connect_theme_dark),
                                    ),
                                    selectedKey = core.prefs.theme.ifBlank { "system" },
                                    onSelect = onSelectTheme,
                                )
                                TownHairline()
                                SettingsPillRow(
                                    label = stringResource(R.string.connect_language_label),
                                    options = listOf(
                                        "system" to stringResource(R.string.common_auto),
                                        "en" to stringResource(R.string.lang_en),
                                        "zh-Hans" to stringResource(R.string.lang_zh),
                                    ),
                                    selectedKey = core.prefs.language.ifBlank { "system" },
                                    onSelect = onSelectLanguage,
                                )
                                TownHairline()
                                SettingsToggleRow(
                                    label = stringResource(R.string.more_haptics_label),
                                    checked = !core.prefs.hapticsDisabled,
                                    onCheckedChange = { enabled ->
                                        onToggleHaptics(enabled)
                                        if (enabled) haptics?.tick()
                                    },
                                )
                                TownHairline()
                                SettingsToggleRow(
                                    label = stringResource(R.string.settings_return_sends_label),
                                    subtitle = stringResource(R.string.settings_return_sends_hint),
                                    checked = core.composerReturnSends || core.prefs.composerReturnSends,
                                    onCheckedChange = { controller.setComposerReturnSends(it) },
                                )
                                TownHairline()
                                SettingsToggleRow(
                                    label = stringResource(R.string.settings_biometric_label),
                                    subtitle = stringResource(
                                        if (biometricAvailable) R.string.settings_biometric_hint else R.string.settings_biometric_unavailable,
                                    ),
                                    checked = core.prefs.biometricLock,
                                    enabled = biometricAvailable || core.prefs.biometricLock,
                                    onCheckedChange = { controller.setBiometricLock(it) },
                                )
                            }
                        }
                        if (showConnection) {
                            TownSheetActionRow(R.drawable.ic_town_link, stringResource(R.string.more_section_connection),
                                { page = MorePage.CONNECTION })
                        }
                        if (filtered.isNotEmpty()) {
                            // Workspace & AI Settings (Rules, Profile, Connectors & Keys, Edge AI, Privacy Router, Push)
                            SectionEyebrow(stringResource(R.string.sdepth_more_section))
                            SettingsCard(verticalPadding = 4.dp, horizontalPadding = 4.dp) {
                                var workspaceOpen by rememberSaveable { mutableStateOf(false) }
                                val direct = setOf(SettingsDetailSection.PRIVACY_ROUTER, SettingsDetailSection.PROFILE)
                                val activeDetail = selectedDetailSection != null && selectedDetailSection !in direct
                                if (!activeDetail && query.isBlank()) {
                                    SettingsDisclosure(stringResource(R.string.mode_workspace_options), workspaceOpen) {
                                        workspaceOpen = !workspaceOpen
                                    }
                                    TownHairline()
                                }
                                filtered.filter { query.isNotBlank() || workspaceOpen || activeDetail || it.first in direct }
                                    .forEachIndexed { idx, (section, iconRes, textPair) ->
                                    if (idx > 0) TownHairline(startInset = 44.dp)
                                    val isSelected = selectedDetailSection == section
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .heightIn(min = 54.dp)
                                            .clip(RoundedCornerShape(8.dp))
                                            .background(if (isSelected) colors.selectedRow else Color.Transparent)
                                            .clickable(role = Role.Button) {
                                                haptics?.tick()
                                                onOpenSettingsDetail(section)
                                            }
                                            .padding(horizontal = 10.dp, vertical = 8.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                    ) {
                                        Box(
                                            modifier = Modifier.size(24.dp),
                                            contentAlignment = Alignment.Center,
                                        ) {
                                            TownIcon(
                                                resId = iconRes,
                                                contentDescription = null,
                                                size = 18.dp,
                                                tint = colors.ink,
                                            )
                                        }
                                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                            Text(
                                                text = stringResource(textPair.first),
                                                style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                                                color = colors.ink,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                            Text(
                                                text = stringResource(textPair.second),
                                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                                color = colors.inkMuted,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                            )
                                        }
                                        TownIcon(
                                            resId = R.drawable.ic_town_chevron_right,
                                            contentDescription = null,
                                            size = 15.dp,
                                            tint = colors.inkSubtle,
                                        )
                                    }
                                }
                            }
                        }
                        if (cacheVisible) {
                            // Offline cache
                            SectionEyebrow(stringResource(R.string.settings_section_cache))
                            SettingsCard(verticalPadding = 12.dp, spacing = 8.dp) {
                                val stats = settings.cacheStats
                                Row(verticalAlignment = Alignment.CenterVertically) {
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(
                                            text = stringResource(R.string.settings_cache_items),
                                            style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                                            color = colors.ink,
                                        )
                                        Text(
                                            text = stringResource(R.string.settings_cache_breakdown, stats.rooms, stats.messages, stats.documents),
                                            style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                            color = colors.inkMuted,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                    Text(
                                        text = stats.totalRows.toString(),
                                        style = TownTheme.typography.meta.tabular(),
                                        color = colors.inkMuted,
                                    )
                                }
                                TownCompactButton(
                                    label = stringResource(R.string.settings_cache_clear),
                                    destructive = true,
                                    enabled = busy == null,
                                    loading = busy == SettingsBusy.CLEAR_CACHE,
                                    fillWidth = true,
                                    onClick = { sheet = MoreSheet.ConfirmClearCache },
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                        }
                        if (voiceVisible) {
                            // Live voice pack (on-demand LiveKit WebRTC native split)
                            SectionEyebrow(stringResource(R.string.voice_pack_section_title))
                            SettingsCard(verticalPadding = 12.dp, spacing = 8.dp) {
                                VoicePackSettingsSection(
                                    state = voicePackState,
                                    actions = voicePackActions,
                                    onRequestDownload = { sheet = MoreSheet.ConfirmDownloadVoicePack },
                                    onRequestRemove = { sheet = MoreSheet.ConfirmRemoveVoicePack },
                                )
                            }
                        }
                        if (updatesVisible) {
                            // Updates
                            SectionEyebrow(stringResource(R.string.settings_section_updates))
                            SettingsCard(verticalPadding = 12.dp, spacing = 8.dp) {
                                val downgradeRisk = settings.update.isOfflineFullFallbackToSlim(BuildConfig.VOICE_NATIVE_LIBS_BUNDLED)
                                UpdatesSection(
                                    update = settings.update,
                                    downgradeRisk = downgradeRisk,
                                    onCheck = controller::checkForUpdate,
                                    onDownload = {
                                        if (downgradeRisk) sheet = MoreSheet.ConfirmSlimDowngradeUpdate(false) else controller.downloadUpdate()
                                    },
                                    onCancelDownload = controller::cancelUpdateDownload,
                                    onInstall = {
                                        if (downgradeRisk) sheet = MoreSheet.ConfirmSlimDowngradeUpdate(true) else controller.installUpdate()
                                    },
                                    onOpenPermission = { ApkInstaller.openUnknownSourcesSettings(context.applicationContext) },
                                )
                            }
                        }
                        if (aboutVisible) {
                            // About
                            SectionEyebrow(stringResource(R.string.more_section_about))
                            SettingsCard(verticalPadding = 4.dp) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = stringResource(R.string.more_version_label),
                                        style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                                        color = colors.ink,
                                    )
                                    Text(
                                        text = settings.update.currentVersion.ifBlank { BuildConfig.VERSION_NAME },
                                        style = TownTheme.typography.meta.tabular(),
                                        color = colors.inkMuted,
                                    )
                                }
                                TownHairline()
                                Row(
                                    modifier = Modifier.fillMaxWidth().heightIn(min = 46.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(
                                        text = stringResource(R.string.more_engine_label),
                                        style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                                        color = colors.ink,
                                    )
                                    TownBadge(
                                        label = stringResource(if (nativeCoreActive) R.string.status_online else R.string.connect_demo_badge),
                                        dotColor = if (nativeCoreActive) colors.successDot else colors.warn,
                                    )
                                }
                            }
                        }
                        if (!showPreferences && !showConnection && filtered.isEmpty() && !cacheVisible &&
                            !voiceVisible && !updatesVisible && !aboutVisible) {
                            Text(stringResource(R.string.graphite_no_settings), color = colors.inkMuted)
                        }
                    }
                }
            }
        }
    }

    MoreSheets(
        sheet = sheet,
        activeHostId = host?.id,
        busy = busy,
        controller = controller,
        voicePackState = voicePackState,
        voicePackActions = voicePackActions,
        onDisconnect = onDisconnect,
        onChangeSheet = { sheet = it },
    )
}

@Composable
private fun MoreSheets(
    sheet: MoreSheet?,
    activeHostId: String?,
    busy: SettingsBusy?,
    controller: SettingsController,
    voicePackState: VoicePackUiState,
    voicePackActions: VoicePackActions,
    onDisconnect: () -> Unit,
    onChangeSheet: (MoreSheet?) -> Unit,
) {
    val dismiss = { onChangeSheet(null) }
    var submittedBusy by remember(sheet) { mutableStateOf<SettingsBusy?>(null) }
    var sawBusy by remember(sheet) { mutableStateOf(false) }

    LaunchedEffect(busy, submittedBusy) {
        val expected = submittedBusy ?: return@LaunchedEffect
        if (busy == expected) {
            sawBusy = true
        } else if (busy == null && (sawBusy || controller.ui.value.busy == null)) {
            submittedBusy = null
            sawBusy = false
            onChangeSheet(null)
        }
    }

    fun submitAsyncAction(expected: SettingsBusy, action: () -> Unit) {
        action()
        if (controller.ui.value.busy == expected) {
            submittedBusy = expected
        } else {
            dismiss()
        }
    }

    when (sheet) {
        null -> Unit
        is MoreSheet.HostActions -> {
            val host = sheet.host
            TownModalSheet(
                onDismissRequest = dismiss,
                title = host.name.ifBlank { stringResource(R.string.settings_host_actions_title) },
                subtitle = host.primaryUrl.ifBlank { null },
                contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 6.dp),
            ) {
                if (host.id != activeHostId) {
                    TownSheetActionRow(
                        iconRes = R.drawable.ic_town_refresh,
                        label = stringResource(R.string.settings_host_switch),
                        enabled = busy == null,
                        onClick = {
                            dismiss()
                            controller.switchHost(host)
                        },
                    )
                }
                if (host.routeOptions().isNotEmpty()) {
                    TownSheetActionRow(
                        iconRes = R.drawable.ic_town_globe,
                        label = stringResource(R.string.settings_route_label),
                        trailingText = routeLabel(host.effectivePreferredRoute()),
                        onClick = { onChangeSheet(MoreSheet.RoutePicker(host)) },
                    )
                }
                TownSheetActionRow(
                    iconRes = R.drawable.ic_town_trash,
                    label = stringResource(R.string.settings_unpair),
                    destructive = true,
                    showChevron = false,
                    enabled = busy == null,
                    onClick = { onChangeSheet(MoreSheet.ConfirmUnpair(host)) },
                )
            }
        }

        is MoreSheet.RoutePicker -> {
            val host = sheet.host
            val current = host.effectivePreferredRoute()
            TownModalSheet(
                onDismissRequest = dismiss,
                title = stringResource(R.string.settings_route_label),
                subtitle = stringResource(R.string.settings_route_hint),
                contentPadding = androidx.compose.foundation.layout.PaddingValues(vertical = 6.dp),
            ) {
                host.routeOptions().forEach { route ->
                    TownSheetActionRow(
                        iconRes = if (route == current) R.drawable.ic_town_check else R.drawable.ic_town_globe,
                        label = routeLabel(route),
                        showChevron = false,
                        onClick = {
                            dismiss()
                            if (route != current) controller.setPreferredRoute(host, route)
                        },
                    )
                }
            }
        }

        is MoreSheet.ConfirmUnpair -> TownConfirmSheet(
            title = stringResource(R.string.settings_unpair_title, sheet.host.name.ifBlank { sheet.host.id }),
            body = stringResource(R.string.settings_unpair_body),
            confirmLabel = stringResource(R.string.settings_unpair),
            destructive = true,
            loading = busy == SettingsBusy.UNPAIR || submittedBusy == SettingsBusy.UNPAIR,
            onDismiss = dismiss,
            onConfirm = { submitAsyncAction(SettingsBusy.UNPAIR) { controller.unpair(sheet.host) } },
        )

        MoreSheet.ConfirmRotate -> TownConfirmSheet(
            title = stringResource(R.string.settings_rotate_title),
            body = stringResource(R.string.settings_rotate_body),
            confirmLabel = stringResource(R.string.settings_rotate_token),
            destructive = false,
            loading = busy == SettingsBusy.ROTATE_TOKEN || submittedBusy == SettingsBusy.ROTATE_TOKEN,
            onDismiss = dismiss,
            onConfirm = { submitAsyncAction(SettingsBusy.ROTATE_TOKEN) { controller.rotateToken() } },
        )

        MoreSheet.ConfirmClearCache -> TownConfirmSheet(
            title = stringResource(R.string.settings_cache_clear_title),
            body = stringResource(R.string.settings_cache_clear_body),
            confirmLabel = stringResource(R.string.settings_cache_clear),
            destructive = true,
            loading = busy == SettingsBusy.CLEAR_CACHE || submittedBusy == SettingsBusy.CLEAR_CACHE,
            onDismiss = dismiss,
            onConfirm = { submitAsyncAction(SettingsBusy.CLEAR_CACHE) { controller.clearCache() } },
        )

        is MoreSheet.ConfirmRevoke -> TownConfirmSheet(
            title = stringResource(
                R.string.settings_device_revoke_title,
                sheet.device.deviceName.ifBlank { sheet.device.deviceId },
            ),
            body = stringResource(R.string.settings_device_revoke_body),
            confirmLabel = stringResource(R.string.settings_device_revoke),
            destructive = true,
            loading = busy == SettingsBusy.REVOKE_DEVICE || submittedBusy == SettingsBusy.REVOKE_DEVICE,
            onDismiss = dismiss,
            onConfirm = { submitAsyncAction(SettingsBusy.REVOKE_DEVICE) { controller.revokeDevice(sheet.device) } },
        )

        MoreSheet.ConfirmDisconnect -> TownConfirmSheet(
            title = stringResource(R.string.settings_disconnect_title),
            body = stringResource(R.string.settings_disconnect_body),
            confirmLabel = stringResource(R.string.more_disconnect_action),
            destructive = true,
            loading = false,
            onDismiss = dismiss,
            onConfirm = {
                dismiss()
                onDisconnect()
            },
        )

        MoreSheet.ConfirmDownloadVoicePack -> TownConfirmSheet(
            title = stringResource(R.string.voice_pack_settings_confirm_download_title),
            body = stringResource(
                R.string.voice_pack_settings_confirm_download_body,
                formatByteSize(voicePackState.estimatedBytes),
                voicePackState.sourceHost,
            ),
            confirmLabel = stringResource(R.string.voice_pack_action_download),
            destructive = false,
            loading = false,
            onDismiss = dismiss,
            onConfirm = {
                dismiss()
                voicePackActions.onDownload()
            },
        )

        MoreSheet.ConfirmRemoveVoicePack -> TownConfirmSheet(
            title = stringResource(R.string.voice_pack_settings_confirm_remove_title),
            body = stringResource(R.string.voice_pack_settings_confirm_remove_body),
            confirmLabel = stringResource(R.string.voice_pack_action_remove),
            destructive = true,
            loading = voicePackState.phase == VoicePackPhase.REMOVING,
            onDismiss = dismiss,
            onConfirm = {
                dismiss()
                voicePackActions.onRemove()
            },
        )

        is MoreSheet.ConfirmSlimDowngradeUpdate -> TownConfirmSheet(
            title = stringResource(R.string.settings_update_slim_fallback_confirm_title),
            body = stringResource(R.string.settings_update_slim_fallback_confirm_body),
            confirmLabel = stringResource(
                if (sheet.installImmediately) R.string.settings_update_slim_fallback_confirm_install
                else R.string.settings_update_slim_fallback_confirm_download,
            ),
            destructive = true,
            loading = false,
            onDismiss = dismiss,
            onConfirm = {
                dismiss()
                if (sheet.installImmediately) controller.installUpdate() else controller.downloadUpdate()
            },
        )
    }
}

@Composable
private fun UpdatesSection(
    update: UpdaterSnapshotDto,
    downgradeRisk: Boolean,
    onCheck: () -> Unit,
    onDownload: () -> Unit,
    onCancelDownload: () -> Unit,
    onInstall: () -> Unit,
    onOpenPermission: () -> Unit,
) {
    val colors = TownTheme.colors
    val phase = update.phase()
    val version = update.release?.version.orEmpty()
    val status = when (phase) {
        UpdatePhase.UNSUPPORTED -> stringResource(R.string.settings_update_unsupported)
        UpdatePhase.IDLE -> null
        UpdatePhase.CHECKING -> stringResource(R.string.settings_update_checking)
        UpdatePhase.UP_TO_DATE -> stringResource(R.string.settings_update_up_to_date)
        UpdatePhase.AVAILABLE -> stringResource(R.string.settings_update_available, version)
        UpdatePhase.DOWNLOADING -> stringResource(
            R.string.settings_update_downloading,
            formatByteSize(update.progress.downloadedBytes) +
                if (update.progress.totalBytes > 0L) " / " + formatByteSize(update.progress.totalBytes) else "",
        )
        UpdatePhase.VERIFYING -> stringResource(R.string.settings_update_verifying)
        UpdatePhase.PERMISSION_NEEDED -> stringResource(R.string.settings_update_permission)
        UpdatePhase.READY_TO_INSTALL, UpdatePhase.INSTALLING -> stringResource(R.string.settings_update_ready, version)
        UpdatePhase.ERROR -> stringResource(updateErrorRes(update.errorCode))
    }

    if (status != null) {
        Text(
            text = status,
            style = TownTheme.typography.meta,
            color = if (phase == UpdatePhase.ERROR) colors.danger else colors.inkMuted,
        )
    }
    if (downgradeRisk && (phase == UpdatePhase.AVAILABLE || phase == UpdatePhase.PERMISSION_NEEDED || phase == UpdatePhase.READY_TO_INSTALL)) {
        Text(
            text = stringResource(R.string.settings_update_slim_fallback_warning),
            style = TownTheme.typography.meta,
            color = colors.danger,
        )
    }
    if (phase == UpdatePhase.DOWNLOADING) {
        val fraction = update.progress.fraction()
        if (fraction != null) {
            LinearProgressIndicator(
                progress = { fraction },
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)),
                color = colors.ink,
                trackColor = colors.muted,
                drawStopIndicator = {},
            )
        } else {
            LinearProgressIndicator(
                modifier = Modifier.fillMaxWidth().height(4.dp).clip(RoundedCornerShape(2.dp)),
                color = colors.ink,
                trackColor = colors.muted,
            )
        }
    }
    when (phase) {
        UpdatePhase.UNSUPPORTED -> Unit
        UpdatePhase.DOWNLOADING -> TownSecondaryButton(
            label = stringResource(R.string.common_cancel),
            onClick = onCancelDownload,
            modifier = Modifier.fillMaxWidth(),
        )
        UpdatePhase.IDLE, UpdatePhase.UP_TO_DATE, UpdatePhase.ERROR, UpdatePhase.CHECKING -> TownSecondaryButton(
            label = stringResource(R.string.settings_update_check),
            loading = phase == UpdatePhase.CHECKING,
            onClick = onCheck,
            modifier = Modifier.fillMaxWidth(),
        )
        UpdatePhase.AVAILABLE -> TownPrimaryButton(
            label = stringResource(R.string.settings_update_download),
            onClick = onDownload,
            modifier = Modifier.fillMaxWidth(),
        )
        UpdatePhase.VERIFYING -> TownPrimaryButton(
            label = stringResource(R.string.settings_update_verifying),
            loading = true,
            onClick = {},
            modifier = Modifier.fillMaxWidth(),
        )
        UpdatePhase.PERMISSION_NEEDED -> TownPrimaryButton(
            label = stringResource(R.string.settings_update_open_settings),
            onClick = onOpenPermission,
            modifier = Modifier.fillMaxWidth(),
        )
        UpdatePhase.READY_TO_INSTALL, UpdatePhase.INSTALLING -> TownPrimaryButton(
            label = stringResource(R.string.settings_update_install),
            loading = phase == UpdatePhase.INSTALLING,
            onClick = onInstall,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

@Composable
private fun HostRow(
    host: HostProfileDto,
    isActive: Boolean,
    switching: Boolean,
    enabled: Boolean,
    onSwitch: () -> Unit,
    onOpenActions: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 56.dp)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onOpenActions()
            }
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = host.name.ifBlank { host.id },
                    style = TownTheme.typography.rowTitle.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (isActive) {
                    TownBadge(label = stringResource(R.string.settings_host_active), dotColor = colors.successDot)
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(hostModeRes(host.mode)),
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
                if (host.hasRelayConfig()) {
                    TownBadge(label = stringResource(R.string.settings_host_relay_ready))
                }
                if (host.lastRttMs > 0) {
                    Text(
                        text = "${host.lastRttMs} ms",
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkSubtle,
                    )
                }
            }
        }
        if (!isActive) {
            TownCompactButton(
                label = stringResource(R.string.settings_host_switch),
                enabled = enabled && !switching,
                loading = switching,
                fillWidth = false,
                onClick = onSwitch,
            )
        }
        TownIcon(resId = R.drawable.ic_town_chevron_right, contentDescription = null, size = 15.dp, tint = colors.inkSubtle)
    }
}

@Composable
private fun DeviceRow(
    device: CompanionDeviceDto,
    enabled: Boolean,
    onRevoke: () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth().heightIn(min = 54.dp).padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = device.deviceName.ifBlank { device.deviceId },
                    style = TownTheme.typography.rowTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (device.isCurrent) TownBadge(label = stringResource(R.string.settings_device_this))
            }
            Text(
                text = stringResource(
                    if (device.activeConnections == 1) R.string.settings_device_meta_singular else R.string.settings_device_meta,
                    device.platform,
                    device.activeConnections,
                ),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        if (!device.isCurrent) {
            TownCompactButton(
                label = stringResource(R.string.settings_device_revoke),
                destructive = true,
                enabled = enabled,
                fillWidth = false,
                onClick = onRevoke,
            )
        }
    }
}

@Composable
private fun SettingsPillRow(
    label: String,
    options: List<Pair<String, String>>,
    selectedKey: String,
    onSelect: (String) -> Unit,
) {
    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val availableWidth = maxWidth
        if (availableWidth < 290.dp || androidx.compose.ui.platform.LocalDensity.current.fontScale > 1.2f) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = label,
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = TownTheme.colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                TownSegmentedPill(
                    options = options,
                    selectedKey = selectedKey,
                    onSelect = onSelect,
                    width = availableWidth,
                )
            }
        } else {
            Row(
                modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = label,
                    style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                    color = TownTheme.colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f).padding(end = 8.dp),
                )
                TownSegmentedPill(options = options, selectedKey = selectedKey, onSelect = onSelect, width = 176.dp)
            }
        }
    }
}

@Composable
private fun SettingsToggleRow(
    label: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    subtitle: String? = null,
    enabled: Boolean = true,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = 48.dp)
            .clip(RoundedCornerShape(8.dp))
            .toggleable(
                value = checked,
                enabled = enabled,
                role = Role.Switch,
                onValueChange = { next ->
                    haptics?.tick()
                    onCheckedChange(next)
                },
            )
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Column(modifier = Modifier.weight(1f)) {
            Text(
                text = label,
                style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
                color = if (enabled) colors.ink else colors.inkSubtle,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(text = subtitle, style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal), color = colors.inkMuted)
            }
        }
        Switch(
            checked = checked,
            onCheckedChange = null,
            enabled = enabled,
            colors = SwitchDefaults.colors(
                checkedThumbColor = colors.onPrimary,
                checkedTrackColor = colors.ink,
                uncheckedThumbColor = colors.inkMuted,
                uncheckedTrackColor = colors.muted,
                uncheckedBorderColor = colors.borderHairline,
            ),
        )
    }
}

@Composable
private fun SettingsValueRow(
    label: String,
    value: String,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clickable(role = Role.Button) {
                haptics?.tick()
                onClick()
            },
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            text = label,
            style = TownTheme.typography.rowTitle.copy(fontSize = 14.5.sp),
            color = colors.ink,
            modifier = Modifier.weight(1f),
        )
        Text(text = value, style = TownTheme.typography.meta, color = colors.inkMuted)
        TownIcon(resId = R.drawable.ic_town_chevron_right, contentDescription = null, size = 15.dp, tint = colors.inkSubtle)
    }
}

@Composable
private fun routeLabel(route: String): String = stringResource(
    when (route) {
        RoutePreference.LAN -> R.string.settings_route_lan
        RoutePreference.TAILSCALE -> R.string.settings_route_tailscale
        RoutePreference.RELAY -> R.string.settings_route_relay
        else -> R.string.settings_route_auto
    },
)

private fun hostModeRes(mode: String): Int = when (mode) {
    "relay" -> R.string.settings_host_mode_relay
    "direct" -> R.string.settings_host_mode_direct
    else -> R.string.settings_host_mode_companion
}

private fun updateErrorRes(code: String): Int = when (code) {
    "network" -> R.string.settings_update_error_network
    "rate_limited" -> R.string.settings_update_error_rate_limited
    "checksum_mismatch", "checksum_fetch" -> R.string.settings_update_error_checksum
    "signature_conflict" -> R.string.settings_update_error_signature
    "no_compatible_apk" -> R.string.settings_update_error_no_apk
    else -> R.string.settings_update_error_generic
}

private fun shareText(context: Context, text: String, title: String) {
    val send = Intent(Intent.ACTION_SEND).apply {
        type = "text/plain"
        putExtra(Intent.EXTRA_TEXT, text)
    }
    context.startActivity(Intent.createChooser(send, title).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
}
