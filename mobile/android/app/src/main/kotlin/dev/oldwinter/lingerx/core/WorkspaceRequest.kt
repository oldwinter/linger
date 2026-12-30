package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.asContextElement
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.decodeFromJsonElement
import kotlin.coroutines.CoroutineContext

// Presence, including false, signals support. Never downgrade a partial stamp
// to a legacy request. Generations are in-memory only and local to one runtime.
internal val CoreScopeDto.usesWorkspaceContract get() =
    workspaceVerified != null || workspaceScope != null || workspaceGeneration != null

internal fun JsonElement.decodeCoreScope(): CoreScopeDto {
    val core = CoreBridgeJson.decodeFromJsonElement<CoreScopeDto>(this)
    if (this is JsonObject && core.workspaceVerified == null &&
        ("workspace_verified" in this || "workspace_scope" in this || "workspace_generation" in this)) {
        return core.copy(workspaceVerified = false, workspaceScope = null)
    }
    // On reachability loss Go keeps the previous Me until revalidation.
    // Project a matching account as cache-only, just like an offline restart.
    val host = core.activeHost
    if (!core.demoMode && core.workspaceVerified == false && host != null && host.identified() &&
        core.identity?.account?.id == host.accountId && core.tenantId == host.tenantId) {
        return core.copy(identity = null)
    }
    return core
}

// Keep this boundary aligned with corebridge.workspaceAction. The explicit
// push/token actions are scoped even though most push actions are lifecycle
// notifications and remain unscoped.
internal fun workspaceAction(type: String): Boolean {
    when (type) {
        "push.configure", "push.syncGrant", "push.syncLiveActivityGrant",
        "push.clearLiveActivityGrant", "push.register", "host.rotateToken" -> return true
    }
    return when (type.substringBefore('.')) {
        "host", "lifecycle", "pair", "auth", "prefs", "discovery", "qr", "demo", "updater",
        "push", "diagnostics" -> false
        else -> true
    }
}

// Voice media cleanup must reach native teardown even after Android has
// suspended or scrubbed the visible workspace owner.
internal fun isNativeTeardownAction(type: String): Boolean = type == "voice.endSession"

internal fun isLockedVoiceRefreshAction(type: String): Boolean = type == "voice.refreshToken"

internal fun LingerUiState.canAccessContent(type: String): Boolean {
    if (!nativeCoreActive || restricted || busy || core.biometricLocked || core.suspended) return false
    if (core.demoMode) return true
    if (!core.hasWorkspaceOwner()) return false
    if (core.workspaceVerified != false) return true
    // In an authenticated offline partition the core exposes its cache, never
    // a client. SendMessage can enqueue locally only for this exact generation.
    return when (type) {
        "snapshot", "rooms.loadMessages", "rooms.setDraft", "rooms.setDraftMeta",
        "rooms.getDraftMeta", "rooms.sendMessage", "rooms.retractMessage",
        "computers.list", "computers.revalidateOutbox", "search.query", "media.fetch",
        "decisions.screenshot",
        "edge.streamOfflineEmergency", "edge.cancelOfflineEmergencyStream" -> true
        else -> false
    }
}

/**
 * Non-UI draft persistence settlement predicate (P1-1):
 * permits plain background suspension (`core.suspended == true` with biometric lock OFF and
 * unchanged owner), while strictly failing closed on host/account/tenant/workspace change,
 * sign-out, expiry, unpair, biometric lock, restriction, workspace block, or host switch (`busy`).
 */
internal fun LingerUiState.canSettleContentVisit(origin: WorkIdentityScopeKey): Boolean {
    if (!nativeCoreActive || workspaceBlocked || restricted || busy || core.biometricLocked) return false
    if (core.pairingEnded || core.phase == "expired") return false
    if (identityKey() != origin) return false
    if (core.demoMode) return true
    return core.hasWorkspaceOwner()
}

internal fun WorkIdentityScopeKey.usesWorkspaceContract(): Boolean =
    !demoMode && (workspaceVerified != null || workspaceScope != null || workspaceGeneration != null)

internal fun WorkIdentityScopeKey.hasWorkspaceStamp(): Boolean =
    !demoMode && !workspaceScope.isNullOrBlank() && workspaceGeneration != null && workspaceGeneration > 0uL

internal fun CoreScopeDto.scrubbedForBiometricLock(): CoreScopeDto {
    val lockedCore = copy(biometricLocked = true)
    if (!lockedCore.usesWorkspaceContract || lockedCore.demoMode) return lockedCore
    return lockedCore.copy(
        workspaceVerified = false,
        workspaceScope = null,
        workspaceGeneration = null,
        identity = null,
        offlineViewingCache = false,
    )
}

internal fun LingerUiState.withBiometricWorkspaceLock(): LingerUiState {
    val lockedCore = core.scrubbedForBiometricLock()
    if (!lockedCore.usesWorkspaceContract || lockedCore.demoMode) return copy(core = lockedCore)
    return withWorkspaceCore(lockedCore)
}

internal fun LingerUiState.suspendForBackground(suspended: Boolean): LingerUiState {
    val next = copy(core = core.copy(suspended = suspended))
    return if (suspended && next.core.prefs.biometricLock && (!core.biometricLocked || core.hasWorkspaceOwner())) {
        next.withBiometricWorkspaceLock()
    } else {
        next
    }
}

internal fun LingerUiState.canTeardownVisit(visit: WorkspaceVisit, activeRuntime: Long): Boolean {
    if (!nativeCoreActive || restricted || activeRuntime != visit.runtime ||
        !allowsNativeAction("voice.endSession")) return false
    val current = identityKey()
    val origin = visit.owner
    if (origin.demoMode || current.demoMode) return origin.demoMode && current.demoMode
    if (origin.usesWorkspaceContract() || current.usesWorkspaceContract()) {
        if (!origin.hasWorkspaceStamp() || origin.hostId == null || current.hostId != origin.hostId) return false
        if (current.tenantId != null && origin.tenantId != null && current.tenantId != origin.tenantId) return false
        if (current.accountId != null && origin.accountId != null && current.accountId != origin.accountId) return false
        if (current.actorId != null && origin.actorId != null && current.actorId != origin.actorId) return false
        if (current.workspaceScope == origin.workspaceScope &&
            current.workspaceGeneration == origin.workspaceGeneration) {
            return true
        }
        return core.biometricLocked &&
            current.workspaceScope == null && current.workspaceGeneration == null
    }
    return origin.hostId != null && current.hostId == origin.hostId &&
        (origin.accountId == null || current.accountId == null || current.accountId == origin.accountId) &&
        (origin.actorId == null || current.actorId == null || current.actorId == origin.actorId)
}

internal data class WorkspaceVisit(val owner: WorkIdentityScopeKey, val runtime: Long) {
    fun request(type: String, payload: JsonElement?, id: String?) =
        ActionRequestDto(id = id, type = type, payload = payload, workspaceScope = owner.workspaceScope,
            workspaceGeneration = owner.workspaceGeneration)

    fun snapshot(scopes: List<String>, roomId: String? = null, runId: String? = null, sinceRev: Long = 0L) =
        SnapshotRequestDto(
            scopes = if ("core" in scopes) scopes else scopes + "core",
            roomId = roomId, runId = runId, sinceRev = sinceRev,
            workspaceScope = owner.workspaceScope, workspaceGeneration = owner.workspaceGeneration,
        )
}

// Capture on the caller's thread before a controller queues IO. Nested jobs
// must inherit the original visit even if the visible workspace has changed.
internal val queuedVisit = ThreadLocal<WorkspaceVisit?>()

// A job submitted before native startup must not inherit the first owner
// just because the dispatcher happened to start running it after startup.
private val noVisit = WorkspaceVisit(WorkIdentityScopeKey.from(false, null), Long.MIN_VALUE)

internal fun workspaceContext(visit: WorkspaceVisit? = queuedVisit.get() ?: CoreBridge.visit()): CoroutineContext =
    queuedVisit.asContextElement(visit ?: noVisit)

// Controllers outlive a single visit. Read the owner when launch builds the
// child context, not when the controller is constructed. Keep the parent Job.
internal fun CoroutineScope.captureWorkspaceOnLaunch(): CoroutineScope = object : CoroutineScope {
    override val coroutineContext: CoroutineContext
        get() = this@captureWorkspaceOnLaunch.coroutineContext + workspaceContext()
}

internal fun staleAction(id: String?) = ActionResponseDto(id = id, code = "STALE_SCOPE")

/**
 * Splits a content dispatch result into:
 * - [uiResponse]: strictly filtered by `canAccessContent` (so ordinary UI/content delivery stays
 *   fail-closed during suspension or revocation);
 * - [settlementResponse] + [settlementAllowed]: preserves the raw native JNI disposition for
 *   non-UI draft persistence settlement during plain background suspension (`biometricLocked == false`,
 *   same runtime & owner, and `raw.code != "WORKSPACE_CHANGED"`, P1-1).
 */
internal data class ContentDispatchOutcome(
    val uiResponse: ActionResponseDto,
    val settlementResponse: ActionResponseDto,
    val settlementAllowed: Boolean,
    val dispatchedToNative: Boolean,
)

internal inline fun dispatchContent(
    visit: WorkspaceVisit,
    type: String,
    payload: JsonElement?,
    id: String?,
    current: (WorkspaceVisit, String) -> Boolean,
    send: (ActionRequestDto) -> ActionResponseDto,
): ActionResponseDto {
    if (!current(visit, type)) return staleAction(id)
    val result = send(visit.request(type, payload, id))
    return if (current(visit, type) && result.code != "WORKSPACE_CHANGED") result else staleAction(id)
}

/**
 * Dispatches `voice.prepareSession` with post-IO orphan cleanup: if the local Kotlin visit
 * becomes stale, suspended, or biometric-locked while Go creates a server voice session,
 * withholds the LiveKit grant from the caller AND immediately invokes [onOrphanPreparedSession]
 * with the exact created `session_id` so Go closes the server session and clears its lease.
 */
internal inline fun dispatchVoicePrepare(
    visit: WorkspaceVisit?,
    payload: JsonElement?,
    id: String?,
    canCommit: (WorkspaceVisit, String) -> Boolean,
    send: (ActionRequestDto) -> ActionResponseDto,
    onOrphanPreparedSession: (WorkspaceVisit, String) -> Unit,
): ActionResponseDto {
    if (visit == null || !canCommit(visit, "voice.prepareSession")) return staleAction(id)
    val result = send(visit.request("voice.prepareSession", payload, id))
    if (canCommit(visit, "voice.prepareSession") && result.code != "WORKSPACE_CHANGED") {
        return result
    }
    val prepared = result.data?.takeIf { result.ok }?.let { data ->
        runCatching { CoreBridgeJson.decodeFromJsonElement<VoicePreparedSessionDto>(data) }.getOrNull()
    }
    val orphanSessionId = prepared?.takeIf { !it.demo }?.sessionId?.takeIf { it.isNotBlank() }
    if (orphanSessionId != null) {
        onOrphanPreparedSession(visit, orphanSessionId)
    }
    return staleAction(id)
}

internal fun LingerUiState.canRefreshVoiceVisit(visit: WorkspaceVisit, activeRuntime: Long): Boolean {
    if (!nativeCoreActive || restricted || workspaceBlocked || core.pairingEnded || activeRuntime != visit.runtime) {
        return false
    }
    val current = identityKey()
    val origin = visit.owner
    if (origin.demoMode || current.demoMode) return false
    if (origin.usesWorkspaceContract() || current.usesWorkspaceContract()) {
        if (!origin.hasWorkspaceStamp() || origin.hostId == null || current.hostId != origin.hostId) return false
        if (current.tenantId != null && origin.tenantId != null && current.tenantId != origin.tenantId) return false
        if (current.accountId != null && origin.accountId != null && current.accountId != origin.accountId) return false
        if (current.actorId != null && origin.actorId != null && current.actorId != origin.actorId) return false
        if (!core.biometricLocked &&
            current.workspaceScope == origin.workspaceScope &&
            current.workspaceGeneration == origin.workspaceGeneration
        ) {
            return true
        }
        return core.biometricLocked &&
            current.workspaceScope == null && current.workspaceGeneration == null
    }
    return origin.hostId != null && current.hostId == origin.hostId &&
        (origin.accountId == null || current.accountId == null || current.accountId == origin.accountId) &&
        (origin.actorId == null || current.actorId == null || current.actorId == origin.actorId)
}

internal inline fun dispatchVoiceRefresh(
    visit: WorkspaceVisit?,
    type: String,
    payload: JsonElement?,
    id: String?,
    canRefresh: (WorkspaceVisit) -> Boolean,
    send: (ActionRequestDto) -> ActionResponseDto,
): ActionResponseDto {
    if (visit == null || !isLockedVoiceRefreshAction(type) || !canRefresh(visit)) return staleAction(id)
    val result = send(visit.request(type, payload, id))
    return if (canRefresh(visit) && result.code != "WORKSPACE_CHANGED") result else staleAction(id)
}

internal inline fun dispatchContentWithSettlement(
    visit: WorkspaceVisit,
    type: String,
    payload: JsonElement?,
    id: String?,
    current: (WorkspaceVisit, String) -> Boolean,
    canSettleAfterReturn: (WorkspaceVisit) -> Boolean,
    send: (ActionRequestDto) -> ActionResponseDto,
): ContentDispatchOutcome {
    if (!current(visit, type)) {
        val stale = staleAction(id)
        return ContentDispatchOutcome(
            uiResponse = stale,
            settlementResponse = stale,
            settlementAllowed = canSettleAfterReturn(visit),
            dispatchedToNative = false,
        )
    }
    val raw = send(visit.request(type, payload, id))
    val uiOk = current(visit, type) && raw.code != "WORKSPACE_CHANGED"
    val uiResp = if (uiOk) raw else staleAction(id)
    val settleAllowed = raw.code != "WORKSPACE_CHANGED" && canSettleAfterReturn(visit)
    return ContentDispatchOutcome(
        uiResponse = uiResp,
        settlementResponse = raw,
        settlementAllowed = settleAllowed,
        dispatchedToNative = true,
    )
}

internal inline fun dispatchTeardown(
    visit: WorkspaceVisit?,
    type: String,
    payload: JsonElement?,
    id: String?,
    canTeardown: (WorkspaceVisit) -> Boolean,
    send: (ActionRequestDto) -> ActionResponseDto,
): ActionResponseDto {
    if (visit == null || !isNativeTeardownAction(type) || !canTeardown(visit)) return staleAction(id)
    val result = send(visit.request(type, payload, id))
    return if (result.code != "WORKSPACE_CHANGED") result else staleAction(id)
}

internal fun List<String>.hasWorkspaceContent() =
    any { it !in setOf("core", "settings", "discovered", "diagnostics") }

internal fun staleSnapshot() = SnapshotResponseDto(code = "STALE_SCOPE")

internal inline fun dispatchSnapshotContent(
    visit: WorkspaceVisit,
    request: SnapshotRequestDto,
    current: (WorkspaceVisit, String) -> Boolean,
    send: (SnapshotRequestDto) -> SnapshotResponseDto,
): SnapshotResponseDto {
    if (!current(visit, "snapshot")) return staleSnapshot()
    if (request.workspaceScope != visit.owner.workspaceScope ||
        request.workspaceGeneration != visit.owner.workspaceGeneration) return staleSnapshot()
    val response = send(request)
    // Even unchanged responses belong to the visit that supplied since_rev.
    if (!current(visit, "snapshot") || response.code == "WORKSPACE_CHANGED") return staleSnapshot()
    if (response.ok && !response.unchanged) {
        val core = runCatching { response.data["core"]?.decodeCoreScope() }.getOrNull()
        if (core == null || !core.hasWorkspaceOwner() || WorkIdentityScopeKey.from(true, core) != visit.owner)
            return staleSnapshot()
    }
    return response
}
