package dev.oldwinter.lingerx.core

/** Actionable workspace alert emitted from live room/approval snapshot arrivals. */
sealed interface WorkspaceAlertEvent {
    val slot: NotificationSlotKey
    val postId: String
    val notificationId: Int get() = slot.id
    val scope: NotificationTargetScope
    val category: NotificationPrivacyCategory
    val title: String
    val body: String
    val deepLinkUri: String

    data class ChatMessage(
        override val slot: NotificationSlotKey,
        override val scope: NotificationTargetScope,
        override val category: NotificationPrivacyCategory,
        override val title: String,
        override val body: String,
        override val deepLinkUri: String,
        val messageId: String,
        override val postId: String = NotificationActionPolicy.newPostId(),
    ) : WorkspaceAlertEvent

    data class ApprovalRequest(
        override val slot: NotificationSlotKey,
        override val scope: NotificationTargetScope,
        override val title: String,
        override val body: String,
        override val deepLinkUri: String,
        override val postId: String = NotificationActionPolicy.newPostId(),
    ) : WorkspaceAlertEvent {
        override val category: NotificationPrivacyCategory = NotificationPrivacyCategory.APPROVAL_REQUEST
    }

    /** Coalesced reconnect-burst summary replacing >3 simultaneous chat alerts (P2-F). */
    data class ChatSummary(
        override val slot: NotificationSlotKey,
        override val scope: NotificationTargetScope,
        val count: Int,
        override val title: String,
        override val body: String,
        override val deepLinkUri: String = "lingerx://rooms",
        override val postId: String = NotificationActionPolicy.newPostId(),
    ) : WorkspaceAlertEvent {
        override val category: NotificationPrivacyCategory = NotificationPrivacyCategory.CHAT_MESSAGE
    }

    /** Coalesced reconnect-burst summary replacing >3 simultaneous approval alerts (P2-F). */
    data class ApprovalSummary(
        override val slot: NotificationSlotKey,
        override val scope: NotificationTargetScope,
        val count: Int,
        override val title: String,
        override val body: String,
        override val deepLinkUri: String = PushBridgeHost.DEFAULT_APPROVAL_DEEP_LINK,
        override val postId: String = NotificationActionPolicy.newPostId(),
    ) : WorkspaceAlertEvent {
        override val category: NotificationPrivacyCategory = NotificationPrivacyCategory.APPROVAL_REQUEST
    }
}

/** Exact-post-bound slot cancellation preventing stale diffs from cancelling newer OS posts (P2-6 + R9 Fix #4). */
data class TrackedAlertCancellation(
    val slot: NotificationSlotKey,
    val expectedPostId: String,
    val expectedAuthGeneration: String = "",
)

/** Result of diffing a hydrated workspace snapshot against previously observed room/approval state. */
data class WorkspaceAlertDiff(
    val alertsToPost: List<WorkspaceAlertEvent> = emptyList(),
    val cancellations: List<TrackedAlertCancellation> = emptyList(),
    val publishStamp: NotificationPublishStamp? = null,
) {
    val slotsToCancel: List<NotificationSlotKey>
        get() = cancellations.map { it.slot }.distinct()

    val notificationIdsToCancel: List<Int>
        get() = slotsToCancel.map { it.id }.distinct()
}

/**
 * Pure, deterministic diff tracker turning live workspace snapshot arrivals into actionable
 * [WorkspaceAlertEvent]s (chat/mention Direct Reply and approval Approve/Reject) with:
 * - Separate post-sync baseline establishment for `rooms` and `live` so metadata-only reads
 *   never seed a false empty baseline and trigger a 0->20 approval flood (P2-F);
 * - Bounded LRU dedup by `(roomId, messageId/seq)` and `(roomId, decisionId, version)` so brief
 *   reconnect disappear/reappear emits zero duplicates while brand-new rooms and unread-neutral
 *   replacements still alert cleanly (P2-F);
 * - Reconnect burst coalescing when >3 rooms or >3 approvals arrive in one diff (P2-F);
 * - Foreground suppression ONLY when the exact room chat or the Approvals (`needs_you`) sub-tab
 *   is actually visible (never suppressing approvals when user is on Runs/Agents/Compute) (P2-G);
 * - Full canonical `(tag, id)` [NotificationSlotKey] slots (P2-L).
 */
class WorkspaceAlertTracker(
    private val maxSeenKeys: Int = MAX_SEEN_KEYS,
    private val burstCoalesceThreshold: Int = MAX_INDIVIDUAL_ALERTS_PER_DIFF,
) {
    private data class RoomHeadSnapshot(
        val latestSeq: Long,
        val latestMsgId: String,
        val unreadMentionCount: Long,
    )

    private data class TrackedPostedSlot(
        val slot: NotificationSlotKey,
        val postId: String,
        val authGeneration: String = "",
    )

    private val lock = Any()
    private var activeScopeTag: String? = null
    private var lastProcessedSnapshotSeq: Long = 0L
    private var roomsBaselineSeeded: Boolean = false
    private var liveBaselineSeeded: Boolean = false

    // P2-4: Compare incoming snapshots against the FULL current live active set (no 512 rolling
    // eviction flood when >512 approvals/rooms remain unchanged!), pruned every tick to live items.
    private val activeRoomHeads = HashMap<String, RoomHeadSnapshot>()
    private val activeDecisionVersions = HashMap<String, Long>()

    // P2-4: Bounded LRU (cap=maxSeenKeys) ONLY for recently departed items to suppress brief reconnect flicker!
    private val recentlyDepartedMessages = LinkedHashSet<String>()
    private val recentlyDepartedDecisionVersions = LinkedHashMap<String, Long>(32, 0.75f, true)

    private val postedRoomSlots = HashMap<String, TrackedPostedSlot>()
    private val postedDecisionSlots = HashMap<String, TrackedPostedSlot>()
    private var postedChatSummarySlot: TrackedPostedSlot? = null
    private var postedApprovalSummarySlot: TrackedPostedSlot? = null

    fun evaluate(
        state: LingerUiState,
        appInForeground: Boolean,
        roomsSynced: Boolean = true,
        liveSynced: Boolean = true,
        activeLiveFilter: String? = null,
        snapshotSeq: Long = 0L,
        fallbackRoomLabel: String = "Room",
        fallbackApprovalLabel: String = "Approval needed",
        chatBurstTitleFormat: String = "%d new messages",
        chatBurstBody: String = "Open LingerX to read new messages",
        approvalBurstTitleFormat: String = "%d approvals needed",
        approvalBurstBody: String = "Open Approvals to review pending requests",
    ): WorkspaceAlertDiff = synchronized(lock) {
        // R9 Fix #9: Enforce monotonic snapshotSeq guard FIRST (before reset or scope-change)
        // so older out-of-order snapshots (e.g. seq5 for scope A arriving after seq6 for scope B)
        // NEVER reset active state or emit stale cancellations!
        if (snapshotSeq > 0L && snapshotSeq < lastProcessedSnapshotSeq) {
            return WorkspaceAlertDiff()
        }
        if (snapshotSeq > lastProcessedSnapshotSeq) {
            lastProcessedSnapshotSeq = snapshotSeq
        }

        val hostKey = state.core.activeHost?.id?.trim()?.takeIf(NotificationActionPolicy::isValidEntityId)
        val workspaceKey = NotificationActionPolicy.buildAuthoritativeWorkspaceKey(
            nativeWorkspaceScope = state.core.workspaceScope,
            tenantId = state.core.tenantId ?: state.core.activeHost?.tenantId,
            accountId = state.core.identity?.account?.id ?: state.core.activeHost?.accountId,
        )
        val liveEligible = state.nativeCoreActive &&
            !state.core.demoMode &&
            !state.restricted &&
            !state.core.biometricLocked &&
            !state.core.offlineViewingCache &&
            state.core.isConnected &&
            state.core.hasWorkspaceOwner() &&
            state.core.identity != null &&
            hostKey != null &&
            workspaceKey != null

        if (!liveEligible) {
            // Keep baseline during transient biometric lock/disconnect, cancel stale alerts on host loss.
            if (hostKey == null || workspaceKey == null || state.restricted) {
                return resetLocked(preserveSnapshotSeq = true)
            }
            return WorkspaceAlertDiff()
        }

        val scopeTag = "$hostKey|$workspaceKey"
        val cancels = mutableListOf<TrackedAlertCancellation>()
        if (activeScopeTag != scopeTag) {
            cancels += resetLocked(preserveSnapshotSeq = true).cancellations
            activeScopeTag = scopeTag
            if (roomsSynced) {
                seedRoomsBaselineLocked(state)
                roomsBaselineSeeded = true
            }
            if (liveSynced) {
                seedLiveBaselineLocked(state)
                liveBaselineSeeded = true
            }
            return WorkspaceAlertDiff(cancellations = cancels.distinct())
        }

        // Seed rooms/live baselines lazily ONLY once each respective non-metadata scope actually synced.
        var justSeededRooms = false
        var justSeededLive = false
        if (!roomsBaselineSeeded && roomsSynced) {
            seedRoomsBaselineLocked(state)
            roomsBaselineSeeded = true
            justSeededRooms = true
        }
        if (!liveBaselineSeeded && liveSynced) {
            seedLiveBaselineLocked(state)
            liveBaselineSeeded = true
            justSeededLive = true
        }

        val currentActorId = state.core.currentActorId()
        val activeChatRoomId = if (appInForeground) (state.route as? AppRoute.RoomChat)?.roomId else null
        // P2-G: Suppress approval alerts ONLY when the Approvals list (`needs_you`) is actually visible.
        val viewingApprovals = appInForeground &&
            state.route == AppRoute.Main(RootTab.LIVE) &&
            activeLiveFilter == "needs_you"

        val approvalAlerts = mutableListOf<WorkspaceAlertEvent.ApprovalRequest>()
        val chatAlerts = mutableListOf<WorkspaceAlertEvent.ChatMessage>()

        // 1. Live pending approvals -> actionable ApprovalRequest notifications (bound to exact version)
        if (liveBaselineSeeded && liveSynced && !justSeededLive) {
            val nextActiveDecisions = HashMap<String, Long>()
            val pendingDecisions = state.liveScope.pendingDecisions
            for (pending in pendingDecisions) {
                val card = pending.card
                if (!card.isPending ||
                    !NotificationActionPolicy.isValidEntityId(pending.roomId) ||
                    !NotificationActionPolicy.isValidEntityId(card.decisionId) ||
                    card.version < 1L
                ) {
                    continue
                }
                val key = "${pending.roomId}:${card.decisionId}"
                val prevActiveVersion = activeDecisionVersions[key]
                val departedVersion = recentlyDepartedDecisionVersions[key]
                nextActiveDecisions[key] = if (prevActiveVersion != null && card.version < prevActiveVersion) {
                    prevActiveVersion
                } else {
                    card.version
                }

                // Unchanged active decision -> NEVER re-alert (even with >512 live approvals, P2-4!).
                val unchangedActive = prevActiveVersion != null && card.version <= prevActiveVersion
                // Brief reconnect reappear of same departed version -> suppress duplicate!
                val unchangedDeparted = prevActiveVersion == null && departedVersion != null && card.version <= departedVersion
                val isNewOrUpdated = !unchangedActive && !unchangedDeparted
                val suppressedByUi = viewingApprovals || activeChatRoomId == pending.roomId
                if (isNewOrUpdated && !suppressedByUi) {
                    val slot = NotificationActionPolicy.allocateNotificationSlot(
                        NotificationTargetKey(
                            category = NotificationPrivacyCategory.APPROVAL_REQUEST,
                            hostKey = hostKey,
                            workspaceKey = workspaceKey,
                            targetId = key,
                        ),
                    )
                    val title = card.title.trim().ifBlank { fallbackApprovalLabel }
                    val body = card.intent.trim().ifBlank { pending.roomName.trim().ifBlank { fallbackApprovalLabel } }
                    approvalAlerts += WorkspaceAlertEvent.ApprovalRequest(
                        slot = slot,
                        scope = NotificationTargetScope(
                            hostKey = hostKey,
                            workspaceKey = workspaceKey,
                            roomId = pending.roomId,
                            approvalId = card.decisionId,
                            expectedVersion = card.version,
                        ),
                        title = title,
                        body = body,
                        deepLinkUri = "lingerx://approval/${card.decisionId}",
                    )
                }
            }
            // Move departed decisions into bounded recentlyDeparted LRU before replacing active snapshot.
            for ((oldKey, oldVersion) in activeDecisionVersions) {
                if (oldKey !in nextActiveDecisions) {
                    putBoundedLocked(recentlyDepartedDecisionVersions, oldKey, oldVersion)
                }
            }
            activeDecisionVersions.clear()
            activeDecisionVersions.putAll(nextActiveDecisions)

            val decisionIter = postedDecisionSlots.entries.iterator()
            while (decisionIter.hasNext()) {
                val (key, tracked) = decisionIter.next()
                if (key !in nextActiveDecisions) {
                    cancels += TrackedAlertCancellation(tracked.slot, tracked.postId, tracked.authGeneration)
                    decisionIter.remove()
                }
            }
            if (nextActiveDecisions.isEmpty() || viewingApprovals) {
                postedApprovalSummarySlot?.let { cancels += TrackedAlertCancellation(it.slot, it.postId, it.authGeneration) }
                postedApprovalSummarySlot = null
            }
        }

        // 2. Live room message / mention arrivals -> actionable Direct Reply notifications
        if (roomsBaselineSeeded && roomsSynced && !justSeededRooms) {
            val nextActiveRooms = HashMap<String, RoomHeadSnapshot>()
            for (room in state.roomsScope.rooms) {
                if (!NotificationActionPolicy.isValidEntityId(room.id)) continue
                val prevHead = activeRoomHeads[room.id]
                val latest = room.latestMessage
                val msgId = latest?.id?.trim().orEmpty()
                val nextHead = if (prevHead != null && room.latestRoomSeq < prevHead.latestSeq) {
                    prevHead
                } else {
                    RoomHeadSnapshot(
                        latestSeq = room.latestRoomSeq,
                        latestMsgId = msgId,
                        unreadMentionCount = room.unreadMentionCount,
                    )
                }
                nextActiveRooms[room.id] = nextHead

                if (room.isArchived || room.isLeft || room.unreadMessageCount <= 0L) {
                    postedRoomSlots.remove(room.id)?.let {
                        cancels += TrackedAlertCancellation(it.slot, it.postId, it.authGeneration)
                    }
                    continue
                }
                if (latest == null) continue

                val msgToken = msgId.ifBlank { room.latestRoomSeq.toString() }
                val messageKey = "${room.id}:$msgToken"
                val isOwnMessage = currentActorId.isNotBlank() && latest.author.id == currentActorId
                val isBrandNewRoom = prevHead == null
                val messageChanged = isBrandNewRoom ||
                    room.latestRoomSeq > prevHead.latestSeq ||
                    (room.latestRoomSeq == prevHead.latestSeq && msgId.isNotBlank() && msgId != prevHead.latestMsgId)
                val alreadyDepartedSeen = isBrandNewRoom && messageKey in recentlyDepartedMessages
                val suppressedByUi = activeChatRoomId == room.id

                if (messageChanged && !alreadyDepartedSeen && !isOwnMessage && !suppressedByUi) {
                    val prevMention = prevHead?.unreadMentionCount ?: 0L
                    val category = if (room.unreadMentionCount > prevMention) {
                        NotificationPrivacyCategory.ROOM_MENTION
                    } else {
                        NotificationPrivacyCategory.CHAT_MESSAGE
                    }
                    val slot = NotificationActionPolicy.allocateNotificationSlot(
                        NotificationTargetKey(
                            category = NotificationPrivacyCategory.CHAT_MESSAGE,
                            hostKey = hostKey,
                            workspaceKey = workspaceKey,
                            targetId = room.id,
                        ),
                    )
                    val roomTitle = room.name.trim()
                        .ifBlank { room.directPeer?.displayName?.trim().orEmpty() }
                        .ifBlank { fallbackRoomLabel }
                    val authorPrefix = latest.author.displayName.trim().takeIf { it.isNotEmpty() }
                    val messageText = latest.rawMessage.trim().ifBlank { fallbackRoomLabel }
                    val body = if (authorPrefix != null && !room.isDirect) {
                        "$authorPrefix: $messageText"
                    } else {
                        messageText
                    }
                    chatAlerts += WorkspaceAlertEvent.ChatMessage(
                        slot = slot,
                        scope = NotificationTargetScope(
                            hostKey = hostKey,
                            workspaceKey = workspaceKey,
                            roomId = room.id,
                        ),
                        category = category,
                        title = roomTitle,
                        body = body,
                        deepLinkUri = "lingerx://room/${room.id}",
                        messageId = latest.id,
                    )
                }
            }
            // Move departed rooms' latest head into bounded recentlyDepartedMessages LRU.
            for ((oldRoomId, oldHead) in activeRoomHeads) {
                if (oldRoomId !in nextActiveRooms) {
                    val token = oldHead.latestMsgId.ifBlank { oldHead.latestSeq.toString() }
                    recordSeenLocked(recentlyDepartedMessages, "$oldRoomId:$token")
                }
            }
            activeRoomHeads.clear()
            activeRoomHeads.putAll(nextActiveRooms)

            val roomIter = postedRoomSlots.entries.iterator()
            while (roomIter.hasNext()) {
                val (roomId, tracked) = roomIter.next()
                if (roomId !in nextActiveRooms) {
                    cancels += TrackedAlertCancellation(tracked.slot, tracked.postId)
                    roomIter.remove()
                }
            }
            if (state.roomsScope.rooms.none { it.unreadMessageCount > 0L }) {
                postedChatSummarySlot?.let { cancels += TrackedAlertCancellation(it.slot, it.postId, it.authGeneration) }
                postedChatSummarySlot = null
            }
        }

        val alertsToPost = mutableListOf<WorkspaceAlertEvent>()
        // Coalesce approval bursts (>3 in one snapshot diff) into 1 summary notification (P2-F).
        // R9 Fix #9: Two-phase proof commit — do NOT overwrite posted*Slots here; callers invoke
        // confirmAlertPostResult(event, authGeneration, posted) after PushBridgeHost confirms delivery
        // so a failed replacement P7 retains the previous confirmed P6 proof intact!
        if (approvalAlerts.size > burstCoalesceThreshold) {
            val summarySlot = NotificationSlotKey(
                tag = NotificationActionPolicy.buildNotificationTag(
                    NotificationTargetKey(
                        category = NotificationPrivacyCategory.APPROVAL_REQUEST,
                        hostKey = hostKey,
                        workspaceKey = workspaceKey,
                        targetId = "burst_summary",
                    ),
                ),
                id = NotificationActionPolicy.NOTIFICATION_ID_SUMMARY,
            )
            alertsToPost += WorkspaceAlertEvent.ApprovalSummary(
                slot = summarySlot,
                scope = NotificationTargetScope(hostKey = hostKey, workspaceKey = workspaceKey),
                count = approvalAlerts.size,
                title = formatCountTitle(approvalBurstTitleFormat, approvalAlerts.size),
                body = approvalBurstBody,
            )
        } else {
            alertsToPost += approvalAlerts
        }

        // Coalesce chat bursts (>3 in one snapshot diff) into 1 summary notification (P2-F).
        if (chatAlerts.size > burstCoalesceThreshold) {
            val summarySlot = NotificationSlotKey(
                tag = NotificationActionPolicy.buildNotificationTag(
                    NotificationTargetKey(
                        category = NotificationPrivacyCategory.CHAT_MESSAGE,
                        hostKey = hostKey,
                        workspaceKey = workspaceKey,
                        targetId = "burst_summary",
                    ),
                ),
                id = NotificationActionPolicy.NOTIFICATION_ID_SUMMARY,
            )
            alertsToPost += WorkspaceAlertEvent.ChatSummary(
                slot = summarySlot,
                scope = NotificationTargetScope(hostKey = hostKey, workspaceKey = workspaceKey),
                count = chatAlerts.size,
                title = formatCountTitle(chatBurstTitleFormat, chatAlerts.size),
                body = chatBurstBody,
            )
        } else {
            alertsToPost += chatAlerts
        }

        WorkspaceAlertDiff(
            alertsToPost = alertsToPost,
            cancellations = cancels.distinct(),
        )
    }

    /**
     * R9 Fix #9: Commits the active `(slot, postId, authGeneration)` cancellation proof ONLY after
     * `PushBridgeHost` confirms the replacement notification actually posted. If `posted == false`,
     * the previous confirmed proof (e.g. `P6`) is retained intact!
     */
    fun confirmAlertPostResult(
        event: WorkspaceAlertEvent,
        authGeneration: String = "",
        posted: Boolean,
    ) = synchronized(lock) {
        if (!posted) return@synchronized
        val scopeTag = "${event.scope.hostKey}|${event.scope.workspaceKey}"
        if (activeScopeTag != scopeTag) return@synchronized
        val tracked = TrackedPostedSlot(
            slot = event.slot,
            postId = event.postId,
            authGeneration = authGeneration.trim(),
        )
        when (event) {
            is WorkspaceAlertEvent.ChatMessage -> {
                val roomId = event.scope.roomId ?: return@synchronized
                postedRoomSlots[roomId] = tracked
            }
            is WorkspaceAlertEvent.ApprovalRequest -> {
                val roomId = event.scope.roomId ?: return@synchronized
                val approvalId = event.scope.approvalId ?: return@synchronized
                postedDecisionSlots["$roomId:$approvalId"] = tracked
            }
            is WorkspaceAlertEvent.ChatSummary -> {
                postedChatSummarySlot = tracked
            }
            is WorkspaceAlertEvent.ApprovalSummary -> {
                postedApprovalSummarySlot = tracked
            }
        }
    }

    fun reset(): List<NotificationSlotKey> = synchronized(lock) {
        resetLocked(preserveSnapshotSeq = false).slotsToCancel
    }

    private fun seedRoomsBaselineLocked(state: LingerUiState) {
        activeRoomHeads.clear()
        for (room in state.roomsScope.rooms) {
            if (!NotificationActionPolicy.isValidEntityId(room.id)) continue
            activeRoomHeads[room.id] = RoomHeadSnapshot(
                latestSeq = room.latestRoomSeq,
                latestMsgId = room.latestMessage?.id?.trim().orEmpty(),
                unreadMentionCount = room.unreadMentionCount,
            )
        }
    }

    private fun seedLiveBaselineLocked(state: LingerUiState) {
        activeDecisionVersions.clear()
        for (pending in state.liveScope.pendingDecisions) {
            if (!pending.card.isPending ||
                !NotificationActionPolicy.isValidEntityId(pending.roomId) ||
                !NotificationActionPolicy.isValidEntityId(pending.card.decisionId) ||
                pending.card.version < 1L
            ) {
                continue
            }
            val key = "${pending.roomId}:${pending.card.decisionId}"
            activeDecisionVersions[key] = pending.card.version
        }
    }

    private fun <V> putBoundedLocked(map: LinkedHashMap<String, V>, key: String, value: V) {
        map.remove(key)
        while (map.size >= maxSeenKeys.coerceAtLeast(1)) {
            val eldest = map.keys.firstOrNull() ?: break
            map.remove(eldest)
        }
        map[key] = value
    }

    internal fun trackedMapSizesForTests(): Map<String, Int> = synchronized(lock) {
        mapOf(
            "recentlyDepartedMessages" to recentlyDepartedMessages.size,
            "recentlyDepartedDecisionVersions" to recentlyDepartedDecisionVersions.size,
        )
    }

    internal fun activeSnapshotSizesForTests(): Map<String, Int> = synchronized(lock) {
        mapOf(
            "activeRoomHeads" to activeRoomHeads.size,
            "activeDecisionVersions" to activeDecisionVersions.size,
        )
    }

    private fun recordSeenLocked(set: LinkedHashSet<String>, key: String) {
        set.remove(key)
        while (set.size >= maxSeenKeys.coerceAtLeast(1)) {
            val eldest = set.firstOrNull() ?: break
            set.remove(eldest)
        }
        set.add(key)
    }

    private fun formatCountTitle(format: String, count: Int): String =
        runCatching { String.format(format, count) }.getOrDefault("$count updates")

    private fun resetLocked(preserveSnapshotSeq: Boolean = false): WorkspaceAlertDiff {
        val cancels = buildList {
            postedRoomSlots.values.forEach { add(TrackedAlertCancellation(it.slot, it.postId, it.authGeneration)) }
            postedDecisionSlots.values.forEach { add(TrackedAlertCancellation(it.slot, it.postId, it.authGeneration)) }
            postedChatSummarySlot?.let { add(TrackedAlertCancellation(it.slot, it.postId, it.authGeneration)) }
            postedApprovalSummarySlot?.let { add(TrackedAlertCancellation(it.slot, it.postId, it.authGeneration)) }
        }.distinct()
        activeScopeTag = null
        if (!preserveSnapshotSeq) {
            lastProcessedSnapshotSeq = 0L
        }
        roomsBaselineSeeded = false
        liveBaselineSeeded = false
        activeRoomHeads.clear()
        activeDecisionVersions.clear()
        recentlyDepartedMessages.clear()
        recentlyDepartedDecisionVersions.clear()
        postedRoomSlots.clear()
        postedDecisionSlots.clear()
        postedChatSummarySlot = null
        postedApprovalSummarySlot = null
        return WorkspaceAlertDiff(cancellations = cancels)
    }

    companion object {
        const val MAX_INDIVIDUAL_ALERTS_PER_DIFF: Int = 3
        const val MAX_SEEN_KEYS: Int = 512
    }
}
