package dev.oldwinter.lingerx.ui.components

import dev.oldwinter.lingerx.core.RootTab
import java.util.Locale

enum class BottomTabBadgeTone {
    NONE,
    ATTENTION,
    NEUTRAL,
}

data class BottomTabPresentation(
    val count: Int,
    val displayCount: String,
    val tone: BottomTabBadgeTone,
)

internal fun formatCompactBadgeCount(count: Int): String = when {
    count <= 0 -> ""
    count > 99 -> "99+"
    else -> count.toString()
}

internal fun resolveBottomTabPresentation(
    tab: RootTab,
    waitingBots: Int,
    unreadRooms: Int,
): BottomTabPresentation {
    val botsCount = waitingBots.coerceAtLeast(0)
    val unreadCount = unreadRooms.coerceAtLeast(0)
    return when (tab) {
        RootTab.BOTS -> if (botsCount > 0) {
            BottomTabPresentation(
                count = botsCount,
                displayCount = formatCompactBadgeCount(botsCount),
                tone = BottomTabBadgeTone.ATTENTION,
            )
        } else {
            BottomTabPresentation(0, "", BottomTabBadgeTone.NONE)
        }
        RootTab.ACTIVITY -> if (unreadCount > 0) {
            BottomTabPresentation(
                count = unreadCount,
                displayCount = formatCompactBadgeCount(unreadCount),
                tone = BottomTabBadgeTone.NEUTRAL,
            )
        } else {
            BottomTabPresentation(0, "", BottomTabBadgeTone.NONE)
        }
        else -> BottomTabPresentation(0, "", BottomTabBadgeTone.NONE)
    }
}

enum class SingleStepDecisionActionState {
    READY,
    SUBMITTING,
    RESOLVED,
}

internal fun resolveSingleStepDecisionActionState(
    isPending: Boolean,
    isRenderable: Boolean,
    isSubmitting: Boolean,
): SingleStepDecisionActionState = when {
    !isPending || !isRenderable -> SingleStepDecisionActionState.RESOLVED
    isSubmitting -> SingleStepDecisionActionState.SUBMITTING
    else -> SingleStepDecisionActionState.READY
}

enum class DecisionActionState {
    READY,
    ARMED_CONFIRMATION,
    SUBMITTING_ARMED_CONFIRMATION,
    SUBMITTING,
    RESOLVED,
}

internal fun resolveDecisionActionState(
    isPending: Boolean,
    isRenderable: Boolean,
    isSubmitting: Boolean,
    isArmedTwoStep: Boolean,
): DecisionActionState = when {
    !isPending || !isRenderable -> DecisionActionState.RESOLVED
    isSubmitting && isArmedTwoStep -> DecisionActionState.SUBMITTING_ARMED_CONFIRMATION
    isSubmitting -> DecisionActionState.SUBMITTING
    isArmedTwoStep -> DecisionActionState.ARMED_CONFIRMATION
    else -> DecisionActionState.READY
}

enum class ApprovalSheetActionState {
    CONFIRM_PRIMARY,
    CONFIRM_DESTRUCTIVE,
    SUBMITTING,
}

internal fun resolveApprovalSheetActionState(
    destructive: Boolean,
    loading: Boolean,
): ApprovalSheetActionState = when {
    loading -> ApprovalSheetActionState.SUBMITTING
    destructive -> ApprovalSheetActionState.CONFIRM_DESTRUCTIVE
    else -> ApprovalSheetActionState.CONFIRM_PRIMARY
}

enum class LiveQueueVisualState {
    ACTIVE,
    WAITING,
    BLOCKED,
    COMPLETED,
}

enum class LiveQueuePrimaryAction {
    STOP,
    RESUME,
    WATCH,
    OPEN_SOURCE,
}

data class LiveQueuePresentation(
    val state: LiveQueueVisualState,
    val primaryAction: LiveQueuePrimaryAction,
)

internal fun resolveLiveRunQueuePresentation(
    status: String,
    isActive: Boolean,
    canManualResume: Boolean,
): LiveQueuePresentation {
    val norm = status.trim().lowercase(Locale.ROOT)
    val state = when {
        isActive || norm in setOf("running", "working", "active") -> LiveQueueVisualState.ACTIVE
        norm in setOf("waiting", "pending", "needs_approval") -> LiveQueueVisualState.WAITING
        norm in setOf("completed", "succeeded", "done") -> LiveQueueVisualState.COMPLETED
        else -> LiveQueueVisualState.BLOCKED
    }
    val action = when {
        isActive -> LiveQueuePrimaryAction.STOP
        canManualResume -> LiveQueuePrimaryAction.RESUME
        else -> LiveQueuePrimaryAction.WATCH
    }
    return LiveQueuePresentation(state = state, primaryAction = action)
}

internal fun resolveLiveTaskQueuePresentation(
    isWaitingForApproval: Boolean,
    hasSourceAnchor: Boolean,
    canStop: Boolean,
): LiveQueuePresentation {
    val state = if (isWaitingForApproval) LiveQueueVisualState.WAITING else LiveQueueVisualState.ACTIVE
    val action = when {
        isWaitingForApproval && hasSourceAnchor -> LiveQueuePrimaryAction.OPEN_SOURCE
        canStop -> LiveQueuePrimaryAction.STOP
        hasSourceAnchor -> LiveQueuePrimaryAction.OPEN_SOURCE
        else -> LiveQueuePrimaryAction.WATCH
    }
    return LiveQueuePresentation(state = state, primaryAction = action)
}
