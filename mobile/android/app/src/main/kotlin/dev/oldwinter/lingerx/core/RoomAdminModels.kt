package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Locale

/** Mirrors api.CurrentIdentity (subset needed for actor ownership checks). */
@Serializable
data class CurrentIdentityDto(
    val actors: List<ActorDto> = emptyList(),
)

/** Mirrors api.SkillManifest emitted in LibraryScopeDTO.skill_manifests. */
@Serializable
data class SkillManifestDto(
    @SerialName("skill_id") val skillId: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val name: String = "",
    @SerialName("package_name") val packageName: String = "",
    val description: String = "",
    @SerialName("manifest_version") val manifestVersion: String = "",
    @SerialName("access_scope") val accessScope: String = "",
    val availability: String = "",
)

/** Mirrors config.RoomSidebarSortMode. */
object RoomSortMode {
    const val DEFAULT: String = "default"
    const val RUNNING_FIRST: String = "running-first"
    const val MANUAL: String = "manual"

    fun normalize(raw: String?): String = when (raw?.trim()?.lowercase(Locale.ROOT)) {
        RUNNING_FIRST -> RUNNING_FIRST
        MANUAL -> MANUAL
        else -> DEFAULT
    }
}

/** Mirrors state.SectionID* and config.MaxRoomCustomSection* constants. */
object RoomSectionIds {
    const val RUNNING: String = "running"
    const val PINNED: String = "pinned"
    const val ALL: String = "all"
    const val MAX_CUSTOM_SECTIONS: Int = 50
    const val MAX_SECTION_NAME_CHARS: Int = 48

    fun custom(sectionId: String): String {
        val trimmed = sectionId.trim()
        return if (trimmed.isEmpty()) "" else "custom:$trimmed"
    }
}

/** Structured section validation error codes emitted by corebridge/room_admin.go. */
object RoomSectionErrorCode {
    const val NAME_EMPTY: String = "SECTION_NAME_EMPTY"
    const val NAME_DUPLICATE: String = "SECTION_NAME_DUPLICATE"
    const val LIMIT_REACHED: String = "SECTION_LIMIT_REACHED"
    const val NOT_FOUND: String = "SECTION_NOT_FOUND"
}

/** Mirrors config.RoomCustomSection. */
@Serializable
data class RoomCustomSectionDto(
    val id: String = "",
    val name: String = "",
    @SerialName("room_ids") val roomIds: List<String> = emptyList(),
)

/** Mirrors config.RoomSidebarOrganization emitted in RoomsScopeDTO.organization. */
@Serializable
data class RoomSidebarOrganizationDto(
    @SerialName("sort_mode") val sortMode: String = RoomSortMode.DEFAULT,
    @SerialName("pinned_order") val pinnedOrder: List<String> = emptyList(),
    @SerialName("manual_order") val manualOrder: List<String> = emptyList(),
    @SerialName("custom_sections") val customSections: List<RoomCustomSectionDto> = emptyList(),
    @SerialName("collapsed_sections") val collapsedSections: Map<String, Boolean> = emptyMap(),
)

/** Mirrors api.RoomMember. */
@Serializable
data class RoomMemberDto(
    @SerialName("room_id") val roomId: String = "",
    val actor: ActorRefDto = ActorRefDto(),
    @SerialName("added_by") val addedBy: ActorRefDto = ActorRefDto(),
    val role: String = "member",
    @SerialName("joined_at") val joinedAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isOwner: Boolean get() = role.equals("owner", ignoreCase = true)
}

/** Mirrors api.TeamMdParticipant. */
@Serializable
data class TeamMdParticipantDto(
    @SerialName("actor_id") val actorId: String = "",
    val name: String = "",
    val role: String? = null,
    @SerialName("receive_from") val receiveFrom: List<String> = emptyList(),
    @SerialName("report_to") val reportTo: List<String> = emptyList(),
)

/** Mirrors api.TeamMdDocument. */
@Serializable
data class TeamMdDocumentDto(
    @SerialName("collaborate_pattern") val collaboratePattern: String = "",
    @SerialName("task_goal") val taskGoal: String = "",
    val orchestrator: TeamMdParticipantDto = TeamMdParticipantDto(),
    val members: List<TeamMdParticipantDto> = emptyList(),
    @SerialName("raw_markdown") val rawMarkdown: String = "",
    val revision: Long = 0L,
    @SerialName("updated_at") val updatedAt: String = "",
)

/** Mirrors corebridge.RoomHistoryShareDTO. */
@Serializable
data class RoomHistoryShareDto(
    val id: String = "",
    @SerialName("room_name") val roomName: String = "",
    @SerialName("message_count") val messageCount: Int = 0,
    @SerialName("snapshot_room_seq") val snapshotRoomSeq: Long = 0L,
    val revoked: Boolean = false,
    val token: String? = null,
    @SerialName("share_url") val shareUrl: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

/** Mirrors corebridge.RoomInspectErrorsDTO (partial per-section errors). */
@Serializable
data class RoomInspectErrorsDto(
    val room: String = "",
    val members: String = "",
    val pins: String = "",
    val documents: String = "",
    @SerialName("team_md") val teamMd: String = "",
    val shares: String = "",
)

/** Mirrors corebridge.RoomInspectDTO returned by rooms.inspect. */
@Serializable
data class RoomInspectDto(
    @SerialName("room_id") val roomId: String = "",
    val room: RoomListItemDto? = null,
    val members: List<RoomMemberDto> = emptyList(),
    val pins: List<MessageDto> = emptyList(),
    val documents: List<RemoteDocumentDto> = emptyList(),
    @SerialName("team_md") val teamMd: TeamMdDocumentDto? = null,
    val shares: List<RoomHistoryShareDto> = emptyList(),
    @SerialName("actor_avatars") val actorAvatars: Map<String, ResolvedAvatarDto> = emptyMap(),
    val errors: RoomInspectErrorsDto = RoomInspectErrorsDto(),
)

/** Mirrors state.RoomSectionKind. */
enum class RoomSectionKind(val wireValue: String) {
    RUNNING("running"),
    PINNED("pinned"),
    CUSTOM("custom"),
    ALL("all"),
}

/** Mirrors state.RoomSectionSummary for collapsed header badges. */
data class RoomSectionSummary(
    val unreadCount: Long = 0L,
    val runningTaskCount: Int = 0,
    val activeWorkCount: Int = 0,
    val hasMentions: Boolean = false,
    val hasWaitingApproval: Boolean = false,
)

/** One ordered, optionally collapsible section of Rooms rendered in RoomsScreen. */
data class RoomSectionUi(
    val id: String,
    val kind: RoomSectionKind,
    val customSectionId: String = "",
    val name: String = "",
    val rooms: List<RoomListItemDto> = emptyList(),
    val collapsed: Boolean = false,
    val showHeader: Boolean = false,
    val summary: RoomSectionSummary = RoomSectionSummary(),
)

/**
 * Pure room organization, grouping, sorting, and archive permission logic
 * mirroring mobile/internal/state/room_organization.go and rooms.go.
 */
object RoomOrganizationEngine {

    /**
     * Splits non-thread rooms into active and archived lists, sorting archived rooms
     * newest archived_at first (falling back to updated_at, then id).
     */
    fun partitionArchivedRooms(rooms: List<RoomListItemDto>): Pair<List<RoomListItemDto>, List<RoomListItemDto>> {
        val active = mutableListOf<RoomListItemDto>()
        val archived = mutableListOf<RoomListItemDto>()
        for (rm in rooms) {
            if (rm.kind == "thread") continue
            if (rm.isArchived) {
                archived += rm
            } else {
                active += rm
            }
        }
        archived.sortWith { a, b ->
            val ta = parseTimestampEpochMillis(a.archivedAt) ?: parseTimestampEpochMillis(a.updatedAt)
            val tb = parseTimestampEpochMillis(b.archivedAt) ?: parseTimestampEpochMillis(b.updatedAt)
            val cmp = compareEpochDesc(ta, tb, a.archivedAt ?: a.updatedAt, b.archivedAt ?: b.updatedAt)
            if (cmp != 0) cmp else a.id.compareTo(b.id)
        }
        return active to archived
    }

    /**
     * Organizes visible active rooms into ordered, collapsible sections according to
     * sort_mode, pinned_order, manual_order, custom_sections, and active filters.
     */
    fun buildRoomSections(
        rooms: List<RoomListItemDto>,
        organization: RoomSidebarOrganizationDto,
        workingRoomIds: Map<String, Boolean> = emptyMap(),
        runningTasksByRoom: Map<String, List<TenantRunningTaskDto>> = emptyMap(),
        pendingRoomIds: Set<String> = emptySet(),
        isFiltered: Boolean = false,
        filterRunningOnly: Boolean = false,
    ): List<RoomSectionUi> {
        val sortMode = RoomSortMode.normalize(organization.sortMode)

        val activeSet = HashSet<String>(workingRoomIds.size + runningTasksByRoom.size + pendingRoomIds.size)
        workingRoomIds.forEach { (rid, working) -> if (working) activeSet += rid }
        runningTasksByRoom.forEach { (rid, tasks) -> if (tasks.isNotEmpty()) activeSet += rid }
        activeSet.addAll(pendingRoomIds)

        val pinnedIndex = HashMap<String, Int>(organization.pinnedOrder.size)
        organization.pinnedOrder.forEachIndexed { idx, id -> pinnedIndex.putIfAbsent(id, idx) }

        val manualIndex = HashMap<String, Int>(organization.manualOrder.size)
        organization.manualOrder.forEachIndexed { idx, id -> manualIndex.putIfAbsent(id, idx) }

        val customSectionByRoom = HashMap<String, String>()
        val customBuckets = LinkedHashMap<String, MutableList<RoomListItemDto>>(organization.customSections.size)
        for (sec in organization.customSections) {
            val sid = sec.id.trim()
            if (sid.isEmpty() || sec.name.trim().isEmpty()) continue
            if (customBuckets.containsKey(sid)) continue
            customBuckets[sid] = mutableListOf()
            for (rid in sec.roomIds) {
                val trimmed = rid.trim()
                if (trimmed.isNotEmpty() && !customSectionByRoom.containsKey(trimmed)) {
                    customSectionByRoom[trimmed] = sid
                }
            }
        }

        val runningPromoted = mutableListOf<RoomListItemDto>()
        val pinnedRooms = mutableListOf<RoomListItemDto>()
        val defaultRooms = mutableListOf<RoomListItemDto>()
        val promoteRunningTop = sortMode == RoomSortMode.RUNNING_FIRST && !filterRunningOnly

        for (rm in rooms) {
            if (rm.kind == "thread" || rm.isArchived) continue
            if (promoteRunningTop && activeSet.contains(rm.id)) {
                runningPromoted += rm
                continue
            }
            if (rm.isPinned) {
                pinnedRooms += rm
                continue
            }
            val secId = customSectionByRoom[rm.id]
            if (secId != null) {
                customBuckets[secId]?.add(rm)
                continue
            }
            defaultRooms += rm
        }

        val activityComparator = Comparator<RoomListItemDto> { a, b -> compareByActivityDesc(a, b) }
        val pinnedComparator = Comparator<RoomListItemDto> { a, b -> compareByPinnedOrder(a, b, pinnedIndex) }
        val manualComparator = Comparator<RoomListItemDto> { a, b -> compareByManualOrder(a, b, manualIndex) }

        runningPromoted.sortWith { a, b ->
            compareByRunningPriority(a, b, activeSet, runningTasksByRoom, pendingRoomIds) { x, y ->
                if (x.isPinned != y.isPinned) {
                    if (x.isPinned) -1 else 1
                } else {
                    compareByActivityDesc(x, y)
                }
            }
        }

        pinnedRooms.sortWith { a, b ->
            if (sortMode == RoomSortMode.RUNNING_FIRST) {
                compareByRunningPriority(a, b, activeSet, runningTasksByRoom, pendingRoomIds) { x, y ->
                    pinnedComparator.compare(x, y)
                }
            } else {
                pinnedComparator.compare(a, b)
            }
        }

        defaultRooms.sortWith { a, b ->
            when (sortMode) {
                RoomSortMode.MANUAL -> manualComparator.compare(a, b)
                RoomSortMode.RUNNING_FIRST -> compareByRunningPriority(
                    a,
                    b,
                    activeSet,
                    runningTasksByRoom,
                    pendingRoomIds,
                ) { x, y -> activityComparator.compare(x, y) }
                else -> activityComparator.compare(a, b)
            }
        }

        fun makeSection(
            id: String,
            kind: RoomSectionKind,
            customId: String,
            name: String,
            sectionRooms: List<RoomListItemDto>,
            showHeader: Boolean,
        ): RoomSectionUi {
            val collapsed = if (isFiltered) false else (organization.collapsedSections[id] == true)
            return RoomSectionUi(
                id = id,
                kind = kind,
                customSectionId = customId,
                name = name,
                rooms = sectionRooms,
                collapsed = collapsed,
                showHeader = showHeader,
                summary = summarizeRoomSection(sectionRooms, workingRoomIds, runningTasksByRoom, pendingRoomIds),
            )
        }

        val sections = mutableListOf<RoomSectionUi>()
        if (runningPromoted.isNotEmpty()) {
            sections += makeSection(
                id = RoomSectionIds.RUNNING,
                kind = RoomSectionKind.RUNNING,
                customId = "",
                name = "",
                sectionRooms = runningPromoted,
                showHeader = true,
            )
        }
        if (pinnedRooms.isNotEmpty()) {
            sections += makeSection(
                id = RoomSectionIds.PINNED,
                kind = RoomSectionKind.PINNED,
                customId = "",
                name = "",
                sectionRooms = pinnedRooms,
                showHeader = true,
            )
        }

        for (sec in organization.customSections) {
            val sid = sec.id.trim()
            val bucket = customBuckets[sid] ?: continue
            if (isFiltered && bucket.isEmpty()) continue
            val roomIdx = HashMap<String, Int>(sec.roomIds.size)
            sec.roomIds.forEachIndexed { idx, rid -> roomIdx.putIfAbsent(rid.trim(), idx) }
            val customCmp = Comparator<RoomListItemDto> { a, b ->
                val ia = roomIdx[a.id]
                val ib = roomIdx[b.id]
                when {
                    ia != null && ib != null && ia != ib -> ia.compareTo(ib)
                    ia != null && ib == null -> -1
                    ia == null && ib != null -> 1
                    else -> compareByActivityDesc(a, b)
                }
            }
            bucket.sortWith { a, b ->
                if (sortMode == RoomSortMode.RUNNING_FIRST) {
                    compareByRunningPriority(a, b, activeSet, runningTasksByRoom, pendingRoomIds) { x, y ->
                        customCmp.compare(x, y)
                    }
                } else {
                    customCmp.compare(a, b)
                }
            }
            sections += makeSection(
                id = RoomSectionIds.custom(sid),
                kind = RoomSectionKind.CUSTOM,
                customId = sid,
                name = sec.name.trim(),
                sectionRooms = bucket,
                showHeader = true,
            )
        }

        val hasOtherSectionsAbove = sections.isNotEmpty()
        if (defaultRooms.isNotEmpty()) {
            sections += makeSection(
                id = RoomSectionIds.ALL,
                kind = RoomSectionKind.ALL,
                customId = "",
                name = "",
                sectionRooms = defaultRooms,
                showHeader = hasOtherSectionsAbove,
            )
        }
        return sections
    }

    fun summarizeRoomSection(
        rooms: List<RoomListItemDto>,
        workingRoomIds: Map<String, Boolean> = emptyMap(),
        runningTasksByRoom: Map<String, List<TenantRunningTaskDto>> = emptyMap(),
        pendingRoomIds: Set<String> = emptySet(),
    ): RoomSectionSummary {
        var unreadCount = 0L
        var hasMentions = false
        var hasWaitingApproval = false
        val seenTaskIds = HashSet<String>()
        var activeWithoutTasks = 0

        for (rm in rooms) {
            if (rm.unreadMentionCount > 0L) hasMentions = true
            val unread = maxOf(rm.unreadMessageCount, rm.unreadMentionCount)
            if (unread > 0L) unreadCount += unread

            val tasks = runningTasksByRoom[rm.id].orEmpty()
            for (task in tasks) {
                val tid = task.taskId.trim()
                if (tid.isNotEmpty()) seenTaskIds += tid
                if (task.isWaitingForApproval) hasWaitingApproval = true
            }
            if (pendingRoomIds.contains(rm.id)) hasWaitingApproval = true
            if (tasks.isEmpty() && workingRoomIds[rm.id] == true) {
                activeWithoutTasks++
            }
        }
        return RoomSectionSummary(
            unreadCount = unreadCount,
            runningTaskCount = seenTaskIds.size,
            activeWorkCount = seenTaskIds.size + activeWithoutTasks,
            hasMentions = hasMentions,
            hasWaitingApproval = hasWaitingApproval,
        )
    }

    fun findRoomCustomSectionId(org: RoomSidebarOrganizationDto, roomId: String): String? {
        val rid = roomId.trim()
        if (rid.isEmpty()) return null
        return org.customSections.firstOrNull { sec -> sec.roomIds.any { it == rid } }?.id
    }

    fun visibleUnpinnedRoomIds(sections: List<RoomSectionUi>): List<String> =
        sections.filter { it.kind == RoomSectionKind.ALL }.flatMap { sec -> sec.rooms.map { it.id } }

    fun canMoveRoomInSection(
        roomId: String,
        section: RoomSectionUi?,
        sortMode: String,
    ): Pair<Boolean, Boolean> {
        if (section == null || section.rooms.size <= 1) return false to false
        val allowReorder = RoomSortMode.normalize(sortMode) == RoomSortMode.MANUAL ||
            section.kind == RoomSectionKind.PINNED ||
            section.kind == RoomSectionKind.CUSTOM
        if (!allowReorder) return false to false
        val idx = section.rooms.indexOfFirst { it.id == roomId }
        if (idx < 0) return false to false
        return (idx > 0) to (idx < section.rooms.lastIndex)
    }

    fun currentActorIdForTenant(core: CoreScopeDto): String? {
        val actors = core.identity?.actors.orEmpty()
        if (actors.isEmpty()) return null
        val tenantId = core.tenantId.orEmpty()
        if (tenantId.isNotBlank()) {
            return actors.firstOrNull { it.tenantId == tenantId }?.id
        }
        return actors.first().id.takeIf { it.isNotBlank() }
    }

    /** Matches api.IsArchivableRoom in mobile/internal/api/types_rooms.go. */
    fun isArchivableRoom(room: RoomListItemDto): Boolean = when (room.kind) {
        "room", "group" -> true
        "direct" -> room.directPeerActive == false
        else -> false
    }

    /** Matches canManageRoomArchive in mobile/internal/screens/rooms/rooms.go. */
    fun canManageRoomArchive(
        currentActorId: String?,
        demoMode: Boolean,
        room: RoomListItemDto?,
        members: List<RoomMemberDto> = emptyList(),
    ): Boolean {
        if (room == null) return false
        val isActiveSideChat = !room.sideChatOfRoomId.isNullOrBlank() && (room.directPeerActive != false)
        if (isActiveSideChat || !isArchivableRoom(room)) return false
        if (demoMode && currentActorId.isNullOrBlank()) return true
        val myId = currentActorId?.trim().orEmpty()
        if (myId.isNotEmpty() && members.isNotEmpty()) {
            val member = members.firstOrNull { it.actor.id == myId }
            if (member != null) return member.isOwner
        }
        if (room.kind == "direct" && room.directPeerActive == false) return true
        return myId.isNotEmpty() && room.createdBy.id == myId
    }

    /** Offline-preview local organization helpers so preview mode stays interactive. */
    fun applyLocalSortMode(
        org: RoomSidebarOrganizationDto,
        mode: String,
        currentUnpinnedOrder: List<String>,
    ): RoomSidebarOrganizationDto {
        val normalized = RoomSortMode.normalize(mode)
        val nextManual = if (normalized == RoomSortMode.MANUAL && org.manualOrder.isEmpty()) {
            currentUnpinnedOrder.distinct()
        } else {
            org.manualOrder
        }
        return org.copy(sortMode = normalized, manualOrder = nextManual)
    }

    fun applyLocalToggleCollapse(org: RoomSidebarOrganizationDto, sectionId: String): RoomSidebarOrganizationDto {
        val id = sectionId.trim()
        if (id.isEmpty()) return org
        val nextMap = org.collapsedSections.toMutableMap()
        if (nextMap[id] == true) nextMap.remove(id) else nextMap[id] = true
        return org.copy(collapsedSections = nextMap)
    }

    fun applyLocalCreateSection(
        org: RoomSidebarOrganizationDto,
        rawName: String,
        initialRoomId: String = "",
    ): Pair<RoomSidebarOrganizationDto?, String?> {
        val name = rawName.trim().take(RoomSectionIds.MAX_SECTION_NAME_CHARS).trim()
        if (name.isEmpty()) return null to RoomSectionErrorCode.NAME_EMPTY
        if (org.customSections.size >= RoomSectionIds.MAX_CUSTOM_SECTIONS) {
            return null to RoomSectionErrorCode.LIMIT_REACHED
        }
        if (org.customSections.any { it.name.trim().equals(name, ignoreCase = true) }) {
            return null to RoomSectionErrorCode.NAME_DUPLICATE
        }
        val initRoom = initialRoomId.trim()
        val cleaned = if (initRoom.isNotEmpty()) {
            org.customSections.map { it.copy(roomIds = it.roomIds.filterNot { id -> id == initRoom }) }
        } else {
            org.customSections
        }
        val created = RoomCustomSectionDto(
            id = "sec_local_${System.currentTimeMillis()}_${cleaned.size}",
            name = name,
            roomIds = if (initRoom.isNotEmpty()) listOf(initRoom) else emptyList(),
        )
        return org.copy(customSections = cleaned + created) to null
    }

    fun applyLocalRenameSection(
        org: RoomSidebarOrganizationDto,
        sectionId: String,
        rawName: String,
    ): Pair<RoomSidebarOrganizationDto?, String?> {
        val name = rawName.trim().take(RoomSectionIds.MAX_SECTION_NAME_CHARS).trim()
        if (name.isEmpty()) return null to RoomSectionErrorCode.NAME_EMPTY
        if (org.customSections.none { it.id == sectionId }) return null to RoomSectionErrorCode.NOT_FOUND
        if (org.customSections.any { it.id != sectionId && it.name.trim().equals(name, ignoreCase = true) }) {
            return null to RoomSectionErrorCode.NAME_DUPLICATE
        }
        return org.copy(
            customSections = org.customSections.map { if (it.id == sectionId) it.copy(name = name) else it },
        ) to null
    }

    fun applyLocalDeleteSection(org: RoomSidebarOrganizationDto, sectionId: String): RoomSidebarOrganizationDto {
        val nextCollapsed = org.collapsedSections - RoomSectionIds.custom(sectionId)
        return org.copy(
            customSections = org.customSections.filterNot { it.id == sectionId },
            collapsedSections = nextCollapsed,
        )
    }

    fun applyLocalAssignRoom(
        org: RoomSidebarOrganizationDto,
        roomId: String,
        targetSectionId: String,
    ): RoomSidebarOrganizationDto {
        val rid = roomId.trim()
        val tid = targetSectionId.trim()
        if (rid.isEmpty()) return org
        if (tid.isNotEmpty() && org.customSections.none { it.id == tid }) return org
        val nextSections = org.customSections.map { sec ->
            val without = sec.roomIds.filterNot { it == rid }
            if (tid.isNotEmpty() && sec.id == tid) sec.copy(roomIds = without + rid) else sec.copy(roomIds = without)
        }
        val nextCollapsed = if (tid.isNotEmpty()) {
            org.collapsedSections - RoomSectionIds.custom(tid)
        } else {
            org.collapsedSections
        }
        return org.copy(customSections = nextSections, collapsedSections = nextCollapsed)
    }

    fun applyLocalMoveCustomSection(
        org: RoomSidebarOrganizationDto,
        sectionId: String,
        direction: String,
    ): RoomSidebarOrganizationDto {
        val list = org.customSections.toMutableList()
        val idx = list.indexOfFirst { it.id == sectionId }
        if (idx < 0) return org
        val target = if (direction == "down") idx + 1 else idx - 1
        if (target !in list.indices) return org
        val item = list.removeAt(idx)
        list.add(target, item)
        return org.copy(customSections = list)
    }

    fun applyLocalMoveRoom(
        org: RoomSidebarOrganizationDto,
        roomId: String,
        section: RoomSectionUi,
        allVisibleUnpinnedIds: List<String>,
        direction: String,
    ): Pair<RoomSidebarOrganizationDto, Boolean> {
        val sectionIds = section.rooms.map { it.id }
        val idx = sectionIds.indexOf(roomId)
        if (idx < 0) return org to false
        val targetIdx = if (direction == "down") idx + 1 else idx - 1
        if (targetIdx !in sectionIds.indices) return org to false
        val targetId = sectionIds[targetIdx]
        val after = direction == "down"

        fun mergeAndMove(stored: List<String>, visible: List<String>): List<String> {
            val base = (visible + stored).distinct()
            val without = base.filterNot { it == roomId }.toMutableList()
            val pos = without.indexOf(targetId)
            if (pos < 0) return base
            without.add(if (after) pos + 1 else pos, roomId)
            return without
        }

        return when (section.kind) {
            RoomSectionKind.PINNED -> {
                val switched = org.sortMode == RoomSortMode.RUNNING_FIRST
                val nextManual = if (switched && org.manualOrder.isEmpty()) allVisibleUnpinnedIds else org.manualOrder
                org.copy(
                    pinnedOrder = mergeAndMove(org.pinnedOrder, sectionIds),
                    sortMode = if (switched) RoomSortMode.MANUAL else org.sortMode,
                    manualOrder = nextManual,
                ) to switched
            }
            RoomSectionKind.CUSTOM -> {
                val switched = org.sortMode == RoomSortMode.RUNNING_FIRST
                val nextManual = if (switched && org.manualOrder.isEmpty()) allVisibleUnpinnedIds else org.manualOrder
                val nextSections = org.customSections.map { sec ->
                    if (sec.id == section.customSectionId) {
                        sec.copy(roomIds = mergeAndMove(sec.roomIds, sectionIds))
                    } else {
                        sec
                    }
                }
                org.copy(
                    customSections = nextSections,
                    collapsedSections = org.collapsedSections - RoomSectionIds.custom(section.customSectionId),
                    sortMode = if (switched) RoomSortMode.MANUAL else org.sortMode,
                    manualOrder = nextManual,
                ) to switched
            }
            else -> {
                val detached = applyLocalAssignRoom(org, roomId, "")
                val visible = allVisibleUnpinnedIds.ifEmpty { sectionIds }
                val switched = detached.sortMode != RoomSortMode.MANUAL
                detached.copy(
                    sortMode = RoomSortMode.MANUAL,
                    manualOrder = mergeAndMove(detached.manualOrder, visible),
                ) to switched
            }
        }
    }

    private fun compareByActivityDesc(a: RoomListItemDto, b: RoomListItemDto): Int {
        val rawA = bestActivityRaw(a)
        val rawB = bestActivityRaw(b)
        return compareEpochDesc(parseTimestampEpochMillis(rawA), parseTimestampEpochMillis(rawB), rawA, rawB)
    }

    private fun bestActivityRaw(rm: RoomListItemDto): String {
        val updated = rm.updatedAt.trim()
        val msgTime = rm.latestMessage?.createdAt?.trim().orEmpty()
        val uMs = parseTimestampEpochMillis(updated)
        val mMs = parseTimestampEpochMillis(msgTime)
        return when {
            mMs != null && (uMs == null || mMs > uMs) -> msgTime
            updated.isNotEmpty() -> updated
            msgTime.isNotEmpty() -> msgTime
            else -> rm.createdAt.trim()
        }
    }

    private fun compareByPinnedOrder(
        a: RoomListItemDto,
        b: RoomListItemDto,
        pinnedIndex: Map<String, Int>,
    ): Int {
        val ia = pinnedIndex[a.id]
        val ib = pinnedIndex[b.id]
        if (ia != null && ib != null) {
            return if (ia != ib) ia.compareTo(ib) else compareByActivityDesc(a, b)
        }
        // Newly pinned rooms not yet recorded in pinned_order surface at the top.
        if (ia == null && ib != null) return -1
        if (ia != null && ib == null) return 1
        val pa = a.pinnedAt.orEmpty()
        val pb = b.pinnedAt.orEmpty()
        val pinCmp = compareEpochDesc(parseTimestampEpochMillis(pa), parseTimestampEpochMillis(pb), pa, pb)
        return if (pinCmp != 0) pinCmp else compareByActivityDesc(a, b)
    }

    private fun compareByManualOrder(
        a: RoomListItemDto,
        b: RoomListItemDto,
        manualIndex: Map<String, Int>,
    ): Int {
        val ia = manualIndex[a.id]
        val ib = manualIndex[b.id]
        if (ia != null && ib != null) {
            return if (ia != ib) ia.compareTo(ib) else compareByActivityDesc(a, b)
        }
        if (ia != null) return -1
        if (ib != null) return 1
        return compareByActivityDesc(a, b)
    }

    private fun compareByRunningPriority(
        a: RoomListItemDto,
        b: RoomListItemDto,
        activeSet: Set<String>,
        tasksByRoom: Map<String, List<TenantRunningTaskDto>>,
        pendingRoomIds: Set<String>,
        fallback: (RoomListItemDto, RoomListItemDto) -> Int,
    ): Int {
        val aRun = activeSet.contains(a.id)
        val bRun = activeSet.contains(b.id)
        if (aRun != bRun) return if (aRun) -1 else 1
        if (aRun) {
            val aTasks = tasksByRoom[a.id].orEmpty()
            val bTasks = tasksByRoom[b.id].orEmpty()
            val aWait = pendingRoomIds.contains(a.id) || aTasks.any { it.isWaitingForApproval }
            val bWait = pendingRoomIds.contains(b.id) || bTasks.any { it.isWaitingForApproval }
            if (aWait != bWait) return if (aWait) -1 else 1
            if (aTasks.size != bTasks.size) return bTasks.size.compareTo(aTasks.size)
        }
        return fallback(a, b)
    }

    private fun parseTimestampEpochMillis(raw: String?): Long? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty() || !trimmed.contains('T')) return null
        return runCatching { OffsetDateTime.parse(trimmed).toInstant().toEpochMilli() }
            .getOrElse { runCatching { Instant.parse(trimmed).toEpochMilli() }.getOrNull() }
    }

    private fun compareEpochDesc(aMs: Long?, bMs: Long?, aRaw: String, bRaw: String): Int = when {
        aMs != null && bMs != null -> bMs.compareTo(aMs)
        aMs != null -> -1
        bMs != null -> 1
        else -> bRaw.compareTo(aRaw)
    }
}

/** Active trailing `/query` token detected in a composer draft. */
data class SlashSkillQuery(
    val startIndex: Int,
    val query: String,
)

/**
 * Pure `/Skill` query detection, filtering, and draft insertion helpers matching
 * legacy mobile/internal/screens/rooms/chat.go (`/` + skill.name + trailing space).
 */
object SkillPickerLogic {

    /**
     * Detects a trailing `/...` skill trigger token when `/` is at the start of [draft]
     * or preceded by whitespace, and contains no whitespace after `/`.
     * URLs like `https://example.com/path` return null because `/` is not preceded by whitespace.
     */
    fun findActiveSlashQuery(draft: String): SlashSkillQuery? {
        if (draft.isEmpty()) return null
        var i = draft.lastIndex
        while (i >= 0 && !draft[i].isWhitespace()) {
            i--
        }
        val tokenStart = i + 1
        if (tokenStart >= draft.length || draft[tokenStart] != '/') return null
        val query = draft.substring(tokenStart + 1)
        if (query.contains('/')) return null
        return SlashSkillQuery(startIndex = tokenStart, query = query)
    }

    /** Formats the structured slash token legacy chat.go inserts into the draft (`/<name>`). */
    fun formatSkillToken(skill: SkillManifestDto): String {
        val label = skill.name.trim().ifEmpty { skill.skillId.trim() }
        return if (label.startsWith("/")) label else "/$label"
    }

    /**
     * Filters [skills] against [query] (matching name, packageName, description, or skillId),
     * ranking name prefix matches first and sorting deterministically by name.
     */
    fun filterSkills(skills: List<SkillManifestDto>, query: String): List<SkillManifestDto> {
        val needle = query.trim().lowercase(Locale.ROOT)
        val nonBlank = skills.filter { it.name.isNotBlank() || it.skillId.isNotBlank() }
        if (needle.isEmpty()) {
            return nonBlank.sortedBy { it.name.lowercase(Locale.ROOT) }
        }
        return nonBlank
            .filter { sk ->
                sk.name.lowercase(Locale.ROOT).contains(needle) ||
                    sk.packageName.lowercase(Locale.ROOT).contains(needle) ||
                    sk.description.lowercase(Locale.ROOT).contains(needle) ||
                    sk.skillId.lowercase(Locale.ROOT).contains(needle)
            }
            .sortedWith(
                compareByDescending<SkillManifestDto> {
                    it.name.trim().lowercase(Locale.ROOT).startsWith(needle)
                }.thenBy { it.name.lowercase(Locale.ROOT) },
            )
    }

    /**
     * Inserts [skill] into [draft] using legacy `chat.go` syntax (`/<name> `).
     * When [activeQuery] is supplied, replaces the trailing `/query` fragment in place;
     * otherwise appends with a single space separator when needed.
     */
    fun insertSkillIntoDraft(
        draft: String,
        skill: SkillManifestDto,
        activeQuery: SlashSkillQuery? = null,
    ): String {
        val token = formatSkillToken(skill)
        if (activeQuery != null && activeQuery.startIndex in 0..draft.length) {
            val prefix = draft.substring(0, activeQuery.startIndex)
            return "$prefix$token "
        }
        val sep = if (draft.isNotEmpty() && !draft.endsWith(" ") && !draft.endsWith("\n")) " " else ""
        return "$draft$sep$token "
    }
}
