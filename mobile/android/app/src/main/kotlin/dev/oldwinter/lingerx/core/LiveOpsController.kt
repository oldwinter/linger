package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.temporal.ChronoUnit

/** Targeted navigation request switching Live directly to Needs You and focusing a specific approval card (P2-G, #11, P2-5). */
data class LiveApprovalFocusRequest(
    val decisionId: String? = null,
    val roomId: String? = null,
    val requestToken: Long = 0L,
    val requestedAtLiveRev: Long = 0L,
)

internal enum class LiveApprovalFocusAction {
    WAIT_FOR_HYDRATION,
    FOCUS_ITEM,
    CONSUME_NO_MATCH,
}

internal data class LiveApprovalFocusDecision(
    val action: LiveApprovalFocusAction,
    val targetIndex: Int = -1,
    val switchToNeedsYou: Boolean = true,
)

/**
 * Pure approval focus resolver (#11, P2-5):
 * - Never fires scroll/consume while `isRefreshing == true`;
 * - Never consumes a warm miss (`CONSUME_NO_MATCH`) until a fresh post-request live hydration
 *   completes (`liveHydrationRevision > request.requestedAtLiveRev && !isRefreshing`);
 * - Matches BOTH `roomId` (when specified) AND `decisionId` cleanly;
 * - Keyed by exact list item IDs (`roomId:decisionId`, never `.size`) so same-size replacements still focus!
 */
internal object LiveApprovalFocusResolver {
    fun resolve(
        request: LiveApprovalFocusRequest,
        visibleDecisions: List<PendingDecisionDto>,
        liveHydrated: Boolean,
        isRefreshing: Boolean,
        liveHydrationRevision: Long = Long.MAX_VALUE,
    ): LiveApprovalFocusDecision {
        val targetDecisionId = request.decisionId?.trim()?.takeIf { it.isNotEmpty() }
            ?: return LiveApprovalFocusDecision(
                action = LiveApprovalFocusAction.CONSUME_NO_MATCH,
                switchToNeedsYou = true,
            )
        val targetRoomId = request.roomId?.trim()?.takeIf { it.isNotEmpty() }
        val matchIdx = visibleDecisions.indexOfFirst { item ->
            item.card.decisionId == targetDecisionId &&
                (targetRoomId == null || item.roomId == targetRoomId)
        }
        if (matchIdx >= 0) {
            if (isRefreshing) {
                return LiveApprovalFocusDecision(
                    action = LiveApprovalFocusAction.WAIT_FOR_HYDRATION,
                    switchToNeedsYou = true,
                )
            }
            return LiveApprovalFocusDecision(
                action = LiveApprovalFocusAction.FOCUS_ITEM,
                targetIndex = matchIdx,
                switchToNeedsYou = true,
            )
        }
        if (!liveHydrated || isRefreshing || liveHydrationRevision <= request.requestedAtLiveRev) {
            return LiveApprovalFocusDecision(
                action = LiveApprovalFocusAction.WAIT_FOR_HYDRATION,
                switchToNeedsYou = true,
            )
        }
        return LiveApprovalFocusDecision(
            action = LiveApprovalFocusAction.CONSUME_NO_MATCH,
            switchToNeedsYou = true,
        )
    }
}

/** Needs You item kinds accepted by inbox.snooze / inbox.unsnooze (api.NeedsYouItemKind*). */
object NeedsYouItemKind {
    const val DECISION: String = "decision"
    const val HERDR_TERMINAL: String = "herdr_terminal"
}

/** One-tap snooze presets shared with Web/Desktop Action Center (api.ComputeSnoozeUntil). */
enum class SnoozePreset {
    ONE_HOUR,
    LATER_TODAY,
    TOMORROW,
    ;

    fun until(now: Instant, zone: ZoneId): Instant = when (this) {
        ONE_HOUR -> now.plus(1, ChronoUnit.HOURS)
        LATER_TODAY -> now.plus(3, ChronoUnit.HOURS)
        TOMORROW -> {
            val target = ZonedDateTime.ofInstant(now, zone)
                .plusDays(1)
                .withHour(9)
                .truncatedTo(ChronoUnit.HOURS)
                .toInstant()
            if (target.isAfter(now)) target else now.plus(24, ChronoUnit.HOURS)
        }
    }
}

/** Live tab "Runs" filter ordering: active runs first, newest first within each group. */
object LiveRunsOrdering {
    fun sorted(runs: List<RoomRunStatusDto>): List<RoomRunStatusDto> =
        runs.sortedWith(compareByDescending<RoomRunStatusDto> { it.isActive }.thenByDescending { it.createdAt })

    fun runningCount(scope: LiveScopeDto): Int = scope.activeRuns.count { it.isActive } + scope.runningTasks.size
}

/**
 * Live tab mutations (snooze, unsnooze, stop run, stop background task). The core
 * marks `live` dirty after each one, so the regular snapshot.changed refresh
 * updates the screen; callers only surface the outcome.
 */
class LiveOpsController(
    private val scope: CoroutineScope,
    private val gateway: RunCoreGateway,
) {
    fun snooze(
        itemKind: String,
        itemId: String,
        preset: SnoozePreset,
        onResult: (ActionResponseDto) -> Unit,
    ) {
        val until = preset.until(Instant.now(), ZoneId.systemDefault()).truncatedTo(ChronoUnit.SECONDS)
        run("inbox.snooze", onResult) {
            put("item_kind", itemKind)
            put("item_id", itemId)
            put("snoozed_until", until.toString())
        }
    }

    fun unsnooze(itemKind: String, itemId: String, onResult: (ActionResponseDto) -> Unit) =
        run("inbox.unsnooze", onResult) {
            put("item_kind", itemKind)
            put("item_id", itemId)
        }

    fun cancelRun(roomId: String, runId: String, onResult: (ActionResponseDto) -> Unit) =
        run("runs.cancel", onResult) {
            put("room_id", roomId)
            put("run_id", runId)
        }

    fun cancelTask(roomId: String, taskId: String, onResult: (ActionResponseDto) -> Unit) =
        run("runs.cancelTask", onResult) {
            put("room_id", roomId)
            put("task_id", taskId)
        }

    fun resumeRun(roomId: String, runId: String, onResult: (ActionResponseDto) -> Unit) {
        if (!gateway.isActive) return
        val requestId = java.util.UUID.randomUUID().toString()
        scope.captureWorkspaceOnLaunch().launch(Dispatchers.IO) {
            val resp = dispatchManualResumeRun(gateway, roomId, runId, requestId)
            withContext(Dispatchers.Main) { onResult(resp) }
        }
    }

    private fun run(
        type: String,
        onResult: (ActionResponseDto) -> Unit,
        build: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit,
    ) {
        if (!gateway.isActive) return
        val payload = buildJsonObject(build)
        scope.captureWorkspaceOnLaunch().launch(Dispatchers.IO) {
            val resp = gateway.dispatch(type, payload)
            withContext(Dispatchers.Main) { onResult(resp) }
        }
    }
}
