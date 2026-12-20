package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AdvancedAction
import dev.oldwinter.lingerx.core.LingerAppViewModel
import dev.oldwinter.lingerx.core.LingerUiState
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.core.RoutineCadenceCodec
import dev.oldwinter.lingerx.core.RoutineFormDraft
import dev.oldwinter.lingerx.core.RoutineRecordDto
import dev.oldwinter.lingerx.core.WorkController
import dev.oldwinter.lingerx.core.canStartRoutine
import dev.oldwinter.lingerx.core.identityKey
import dev.oldwinter.lingerx.core.workCoreGateway
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun ChatRoutineEditor(
    state: LingerUiState,
    room: RoomListItemDto,
    viewModel: LingerAppViewModel,
    messageId: String,
    dismiss: () -> Unit,
) {
    val identity = state.identityKey()
    val modes = LocalModes.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val routineScope = rememberCoroutineScope()
    val controller = remember {
        WorkController(
            beginRoutine = { modes?.begin?.invoke(AdvancedAction.ROUTINE) },
            scope = scope,
            routineScope = routineScope,
            gateway = workCoreGateway(state.nativeCoreActive),
            onToast = { text, error -> viewModel.showToast(text, isError = error) },
            strings = { context.getString(it) },
            boundScopeKey = identity,
            currentScopeKeyProvider = { viewModel.uiState.value.identityKey() },
        )
    }
    DisposableEffect(controller) { onDispose { controller.dispose() } }
    val ui by controller.state.collectAsState()
    val initial = remember { RoutineCadenceCodec.defaultDraft(room.id) }
    val agents = (state.libraryScope.actors + state.libraryScope.agents.map { it.actor })
        .filter { it.kind == "agent" && it.tenantId == room.tenantId }.distinctBy { it.id }
    var review by remember { mutableStateOf<RoutineFormDraft?>(null) }
    WorkRoutineFormSheet(
        initialDraft = initial,
        availableRooms = listOf(room),
        availableAgents = agents,
        availableWorkItems = emptyList(),
        fromChat = true,
        saving = ui.routineSaveBusy,
        serverError = ui.routineSaveError,
        onDismiss = dismiss,
        onSave = { review = it },
    )
    val draft = review ?: return
    val payload = RoutineCadenceCodec.buildCreatePayload(draft) ?: return
    val summary = RoutineCadenceCodec.formatSummary(RoutineRecordDto(cadence = payload["cadence"]), rememberRoutineSummaryLabels())
    val saved = stringResource(R.string.work_routines_toast_saved)
    val canSave = !state.core.demoMode && state.core.online && state.core.isConnected &&
        !draft.resultsToMode.isExternal && !state.core.biometricLocked && identity.accountId != null &&
        identity.hostId != null && identity.tenantId == room.tenantId && draft.roomId == room.id
    AlertDialog(
        containerColor = TownTheme.colors.surface,
        titleContentColor = TownTheme.colors.ink,
        textContentColor = TownTheme.colors.ink,
        onDismissRequest = { review = null },
        title = { Text(stringResource(R.string.graphite_routine_review)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(draft.name, style = TownTheme.typography.rowTitle)
                Text(draft.instruction)
                Text(stringResource(R.string.graphite_routine_when, summary))
                Text(stringResource(R.string.graphite_routine_room, room.name))
                Text(stringResource(R.string.work_routines_runs_in_label) + " · " + runsInModeLabel(draft.runsInMode))
                Text(stringResource(R.string.work_routines_results_to_label) + " · " + resultsToModeLabel(draft.resultsToMode))
                agents.firstOrNull { it.id == draft.mentionActorId }?.let { Text(it.displayName) }
                if (draft.precheckCommand.isNotBlank()) Text(draft.precheckCommand)
                if (!canSave) Text(stringResource(if (state.core.demoMode) R.string.graphite_routine_demo else R.string.graphite_access))
            }
        },
        dismissButton = { TownCompactButton(stringResource(R.string.graphite_routine_back), { review = null }) },
        confirmButton = {
            if (canSave) TownCompactButton(stringResource(R.string.graphite_routine_confirm), {
                val live = viewModel.uiState.value
                val currentRoom = live.roomsScope.rooms.singleOrNull { it.id == room.id }
                val source = live.activeRoomDetail?.messages?.singleOrNull { it.id == messageId }
                review = null
                if (live.identityKey() == identity && live.core.isConnected && live.core.online && !live.core.biometricLocked &&
                    source?.canStartRoutine(currentRoom, live.core.currentActorId()) == true
                ) {
                    controller.saveRoutine(draft, saved, dismiss)
                } else {
                    viewModel.showToast(context.getString(R.string.graphite_access))
                }
            }, primary = true)
        },
    )
}
