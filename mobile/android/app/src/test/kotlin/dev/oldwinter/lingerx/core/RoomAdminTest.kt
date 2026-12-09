package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RoomAdminTest {

    // --- DTO Decoding ---

    @Test
    fun `rooms scope decodes organization, running tasks, and archive metadata`() {
        val raw = """
            {
              "rooms": [
                {
                  "id": "room_1",
                  "tenant_id": "ten_1",
                  "kind": "group",
                  "name": "Launch",
                  "updated_at": "2026-12-08T10:00:00Z",
                  "archived_at": null
                },
                {
                  "id": "room_2",
                  "tenant_id": "ten_1",
                  "kind": "direct",
                  "name": "Archived Peer",
                  "direct_peer_active": false,
                  "side_chat_of_room_id": "room_1",
                  "archived_at": "2026-12-07T09:00:00Z",
                  "updated_at": "2026-12-07T09:00:00Z"
                }
              ],
              "organization": {
                "sort_mode": "running-first",
                "pinned_order": ["room_1"],
                "manual_order": ["room_1", "room_2"],
                "custom_sections": [
                  {"id": "sec_ops", "name": "Ops", "room_ids": ["room_1"]}
                ],
                "collapsed_sections": {"custom:sec_ops": true}
              },
              "running_tasks_by_room": {
                "room_1": [
                  {"task_id": "t1", "origin_room_id": "room_1", "status": "waiting_for_approval"}
                ]
              }
            }
        """.trimIndent()

        val scope = CoreBridgeJson.decodeFromString<RoomsScopeDto>(raw)
        assertEquals(2, scope.rooms.size)
        assertFalse(scope.rooms[0].isArchived)
        assertTrue(scope.rooms[1].isArchived)
        assertEquals(false, scope.rooms[1].directPeerActive)
        assertEquals("room_1", scope.rooms[1].sideChatOfRoomId)
        assertEquals(RoomSortMode.RUNNING_FIRST, scope.organization.sortMode)
        assertEquals(listOf("room_1"), scope.organization.pinnedOrder)
        assertEquals(1, scope.organization.customSections.size)
        assertEquals("Ops", scope.organization.customSections.single().name)
        assertEquals(true, scope.organization.collapsedSections["custom:sec_ops"])
        assertEquals(1, scope.runningTasksByRoom["room_1"]?.size)
        assertTrue(scope.runningTasksByRoom["room_1"]!!.single().isWaitingForApproval)
    }

    @Test
    fun `room inspect DTO decodes partial section errors and share urls`() {
        val raw = """
            {
              "room_id": "room_acme",
              "room": {
                "id": "room_acme",
                "tenant_id": "ten_1",
                "kind": "room",
                "name": "Acme Launch",
                "description": "Coordination",
                "created_by": {"id": "act_owner", "display_name": "Alex"}
              },
              "members": [
                {"room_id": "room_acme", "actor": {"id": "act_owner", "kind": "human", "display_name": "Alex"}, "role": "owner"},
                {"room_id": "room_acme", "actor": {"id": "act_scout", "kind": "agent", "display_name": "Scout"}, "role": "member"}
              ],
              "pins": [
                {"id": "msg_pin_1", "room_id": "room_acme", "room_seq": 4, "raw_message": "Release checklist", "created_at": "2026-12-08T10:00:00Z"}
              ],
              "documents": [
                {"id": "doc_1", "title": "Spec.md", "updated_at": "2026-12-08T11:00:00Z"}
              ],
              "team_md": {
                "collaborate_pattern": "coordinator",
                "task_goal": "Ship v2",
                "raw_markdown": "# Team Charter\nShip fast.",
                "revision": 3,
                "updated_at": "2026-12-08T12:00:00Z"
              },
              "shares": [
                {
                  "id": "sh_1",
                  "room_name": "Acme Launch",
                  "message_count": 12,
                  "snapshot_room_seq": 42,
                  "revoked": false,
                  "token": "tok_abc",
                  "share_url": "https://linger.example/share/room/tok_abc",
                  "created_at": "2026-12-08T12:30:00Z"
                }
              ],
              "errors": {
                "documents": "permission denied"
              }
            }
        """.trimIndent()

        val inspect = CoreBridgeJson.decodeFromString<RoomInspectDto>(raw)
        assertEquals("room_acme", inspect.roomId)
        assertEquals("Acme Launch", inspect.room?.name)
        assertTrue(inspect.room?.isGroup == true)
        assertEquals(2, inspect.members.size)
        assertTrue(inspect.members[0].isOwner)
        assertFalse(inspect.members[1].isOwner)
        assertEquals("msg_pin_1", inspect.pins.single().id)
        assertEquals("Spec.md", inspect.documents.single().title)
        assertEquals("# Team Charter\nShip fast.", inspect.teamMd?.rawMarkdown)
        assertEquals(3L, inspect.teamMd?.revision)
        assertEquals("https://linger.example/share/room/tok_abc", inspect.shares.single().shareUrl)
        assertEquals("permission denied", inspect.errors.documents)
        assertEquals("", inspect.errors.pins)
    }

    @Test
    fun `library scope decodes skill manifests and core scope decodes identity`() {
        val lib = CoreBridgeJson.decodeFromString<LibraryScopeDto>(
            """
            {
              "skill_manifests": [
                {
                  "skill_id": "sk_1",
                  "name": "summarize",
                  "package_name": "core-skills",
                  "description": "Summarize thread",
                  "manifest_version": "1.0.0",
                  "availability": "available"
                }
              ]
            }
            """.trimIndent(),
        )
        assertEquals(1, lib.skillManifests.size)
        assertEquals("summarize", lib.skillManifests.single().name)
        assertEquals("core-skills", lib.skillManifests.single().packageName)

        val core = CoreBridgeJson.decodeFromString<CoreScopeDto>(
            """
            {
              "tenant_id": "ten_b",
              "identity": {
                "actors": [
                  {"id": "act_a", "tenant_id": "ten_a", "kind": "human", "display_name": "A"},
                  {"id": "act_b", "tenant_id": "ten_b", "kind": "human", "display_name": "B"}
                ]
              }
            }
            """.trimIndent(),
        )
        assertEquals("act_b", RoomOrganizationEngine.currentActorIdForTenant(core))
    }

    // --- Organization, Grouping, Sorting, Archive ---

    @Test
    fun `partitionArchivedRooms excludes threads and sorts archived newest first`() {
        val active = sampleRoom("r_active", updatedAt = "2026-12-08T12:00:00Z")
        val thread = sampleRoom("r_thread", kind = "thread", archivedAt = "2026-12-08T13:00:00Z")
        val archOld = sampleRoom("r_old", archivedAt = "2026-12-06T08:00:00Z")
        val archNew = sampleRoom("r_new", archivedAt = "2026-12-08T09:00:00Z")

        val (act, arch) = RoomOrganizationEngine.partitionArchivedRooms(listOf(archOld, thread, active, archNew))
        assertEquals(listOf("r_active"), act.map { it.id })
        assertEquals(listOf("r_new", "r_old"), arch.map { it.id })
    }

    @Test
    fun `buildRoomSections handles pinned order, custom sections, collapse, and filter overrides`() {
        val pinOld = sampleRoom("r_pin_old", pinnedAt = "2026-12-07T08:00:00Z", updatedAt = "2026-12-07T08:00:00Z")
        val pinNew = sampleRoom("r_pin_new", pinnedAt = "2026-12-08T08:00:00Z", updatedAt = "2026-12-08T08:00:00Z")
        val opsB = sampleRoom("r_ops_b", updatedAt = "2026-12-08T10:00:00Z")
        val opsA = sampleRoom("r_ops_a", updatedAt = "2026-12-08T09:00:00Z")
        val general = sampleRoom("r_general", updatedAt = "2026-12-08T11:00:00Z")

        val org = RoomSidebarOrganizationDto(
            sortMode = RoomSortMode.DEFAULT,
            pinnedOrder = listOf("r_pin_old"), // r_pin_new is newly pinned -> surfaces on top
            customSections = listOf(
                RoomCustomSectionDto(id = "sec_ops", name = "Ops", roomIds = listOf("r_ops_a", "r_ops_b")),
                RoomCustomSectionDto(id = "sec_empty", name = "Empty", roomIds = emptyList()),
            ),
            collapsedSections = mapOf("custom:sec_ops" to true),
        )

        val unfiltered = RoomOrganizationEngine.buildRoomSections(
            rooms = listOf(pinOld, pinNew, opsB, opsA, general),
            organization = org,
            isFiltered = false,
        )
        assertEquals(
            listOf(RoomSectionKind.PINNED, RoomSectionKind.CUSTOM, RoomSectionKind.CUSTOM, RoomSectionKind.ALL),
            unfiltered.map { it.kind },
        )
        assertEquals(listOf("r_pin_new", "r_pin_old"), unfiltered[0].rooms.map { it.id })
        assertEquals(listOf("r_ops_a", "r_ops_b"), unfiltered[1].rooms.map { it.id })
        assertTrue(unfiltered[1].collapsed)
        assertEquals("Empty", unfiltered[2].name)
        assertTrue(unfiltered[2].rooms.isEmpty())
        assertTrue(unfiltered[3].showHeader)

        // When filtered, collapsed sections auto-expand and empty custom sections hide.
        val filtered = RoomOrganizationEngine.buildRoomSections(
            rooms = listOf(pinOld, opsA, general),
            organization = org,
            isFiltered = true,
        )
        assertEquals(
            listOf(RoomSectionKind.PINNED, RoomSectionKind.CUSTOM, RoomSectionKind.ALL),
            filtered.map { it.kind },
        )
        assertFalse(filtered[1].collapsed)
    }

    @Test
    fun `buildRoomSections promotes running rooms with waiting approval priority in running-first mode`() {
        val idle = sampleRoom("r_idle", updatedAt = "2026-12-08T12:00:00Z")
        val running = sampleRoom("r_run", updatedAt = "2026-12-08T11:00:00Z")
        val waiting = sampleRoom("r_wait", updatedAt = "2026-12-08T10:00:00Z")

        val tasks = mapOf(
            "r_run" to listOf(TenantRunningTaskDto(taskId = "t1", originRoomId = "r_run", status = "running")),
            "r_wait" to listOf(TenantRunningTaskDto(taskId = "t2", originRoomId = "r_wait", status = "waiting_for_approval")),
        )
        val sections = RoomOrganizationEngine.buildRoomSections(
            rooms = listOf(idle, running, waiting),
            organization = RoomSidebarOrganizationDto(sortMode = RoomSortMode.RUNNING_FIRST),
            runningTasksByRoom = tasks,
        )
        assertEquals(listOf(RoomSectionKind.RUNNING, RoomSectionKind.ALL), sections.map { it.kind })
        assertEquals(listOf("r_wait", "r_run"), sections[0].rooms.map { it.id })
        assertEquals(listOf("r_idle"), sections[1].rooms.map { it.id })
        assertTrue(sections[0].summary.hasWaitingApproval)
        assertEquals(2, sections[0].summary.runningTaskCount)
    }

    @Test
    fun `buildRoomSections respects manual order and reorder bounds`() {
        val a = sampleRoom("r_a", updatedAt = "2026-12-08T12:00:00Z")
        val b = sampleRoom("r_b", updatedAt = "2026-12-08T11:00:00Z")
        val c = sampleRoom("r_c", updatedAt = "2026-12-08T10:00:00Z")
        val org = RoomSidebarOrganizationDto(
            sortMode = RoomSortMode.MANUAL,
            manualOrder = listOf("r_c", "r_a", "r_b"),
        )
        val sections = RoomOrganizationEngine.buildRoomSections(listOf(a, b, c), org)
        val all = sections.single()
        assertEquals(listOf("r_c", "r_a", "r_b"), all.rooms.map { it.id })
        assertEquals(false to true, RoomOrganizationEngine.canMoveRoomInSection("r_c", all, RoomSortMode.MANUAL))
        assertEquals(true to true, RoomOrganizationEngine.canMoveRoomInSection("r_a", all, RoomSortMode.MANUAL))
        assertEquals(true to false, RoomOrganizationEngine.canMoveRoomInSection("r_b", all, RoomSortMode.MANUAL))
        // Default sort disallows reordering in ALL section.
        assertEquals(false to false, RoomOrganizationEngine.canMoveRoomInSection("r_a", all, RoomSortMode.DEFAULT))
    }

    @Test
    fun `archive permission matches legacy owner and direct peer rules`() {
        val group = sampleRoom("r_g", kind = "group", createdById = "act_owner")
        val activeDirect = sampleRoom("r_d_active", kind = "direct", directPeerActive = true)
        val inactiveDirect = sampleRoom("r_d_gone", kind = "direct", directPeerActive = false)
        val activeSideChat = sampleRoom("r_side", kind = "group", sideChatOfRoomId = "r_g", directPeerActive = true)

        assertTrue(RoomOrganizationEngine.canManageRoomArchive("act_owner", demoMode = false, room = group))
        assertFalse(RoomOrganizationEngine.canManageRoomArchive("act_other", demoMode = false, room = group))
        // Member role override: owner member can archive even if not creator.
        val members = listOf(
            RoomMemberDto(roomId = "r_g", actor = ActorRefDto(id = "act_coowner"), role = "owner"),
            RoomMemberDto(roomId = "r_g", actor = ActorRefDto(id = "act_owner"), role = "member"),
        )
        assertTrue(RoomOrganizationEngine.canManageRoomArchive("act_coowner", demoMode = false, room = group, members = members))
        assertFalse(RoomOrganizationEngine.canManageRoomArchive("act_owner", demoMode = false, room = group, members = members))

        assertFalse(RoomOrganizationEngine.canManageRoomArchive("act_owner", demoMode = false, room = activeDirect))
        assertTrue(RoomOrganizationEngine.canManageRoomArchive("act_owner", demoMode = false, room = inactiveDirect))
        assertFalse(RoomOrganizationEngine.canManageRoomArchive("act_owner", demoMode = false, room = activeSideChat))
        // Demo mode without identity allows managing archivable rooms.
        assertTrue(RoomOrganizationEngine.canManageRoomArchive(null, demoMode = true, room = group))
    }

    @Test
    fun `local preview section creation validates empty and duplicate names`() {
        val initial = RoomSidebarOrganizationDto()
        val (emptyOrg, emptyErr) = RoomOrganizationEngine.applyLocalCreateSection(initial, "   ")
        assertNull(emptyOrg)
        assertEquals(RoomSectionErrorCode.NAME_EMPTY, emptyErr)

        val (created, createErr) = RoomOrganizationEngine.applyLocalCreateSection(initial, "Ops", initialRoomId = "r_1")
        assertNull(createErr)
        assertNotNull(created)
        assertEquals(listOf("r_1"), created!!.customSections.single().roomIds)

        val (dupOrg, dupErr) = RoomOrganizationEngine.applyLocalCreateSection(created, "ops")
        assertNull(dupOrg)
        assertEquals(RoomSectionErrorCode.NAME_DUPLICATE, dupErr)
    }

    // --- /Skill Picker Logic ---

    @Test
    fun `skill picker detects trailing slash queries and ignores URLs`() {
        assertEquals(SlashSkillQuery(0, ""), SkillPickerLogic.findActiveSlashQuery("/"))
        assertEquals(SlashSkillQuery(0, "sum"), SkillPickerLogic.findActiveSlashQuery("/sum"))
        assertEquals(SlashSkillQuery(7, "tri"), SkillPickerLogic.findActiveSlashQuery("@Scout /tri"))
        assertEquals(SlashSkillQuery(6, ""), SkillPickerLogic.findActiveSlashQuery("hello\n/"))
        assertNull(SkillPickerLogic.findActiveSlashQuery("check https://example.com/docs"))
        assertNull(SkillPickerLogic.findActiveSlashQuery("path/to/file"))
        assertNull(SkillPickerLogic.findActiveSlashQuery("/summarize "))
        assertNull(SkillPickerLogic.findActiveSlashQuery(""))
    }

    @Test
    fun `skill picker filters with prefix priority and inserts legacy syntax`() {
        val skills = listOf(
            SkillManifestDto(skillId = "sk_1", name = "room-summary", packageName = "ops", description = "Summary"),
            SkillManifestDto(skillId = "sk_2", name = "summarize", packageName = "core", description = "Distill"),
            SkillManifestDto(skillId = "sk_3", name = "triage", packageName = "core", description = "Classify issues"),
        )
        val matched = SkillPickerLogic.filterSkills(skills, "sum")
        assertEquals(listOf("summarize", "room-summary"), matched.map { it.name })

        val byDesc = SkillPickerLogic.filterSkills(skills, "classify")
        assertEquals(listOf("triage"), byDesc.map { it.name })

        // Replace active `/sum` query in place.
        val draft = "@Scout /sum"
        val active = SkillPickerLogic.findActiveSlashQuery(draft)
        assertEquals("@Scout /summarize ", SkillPickerLogic.insertSkillIntoDraft(draft, skills[1], active))

        // Append cleanly from attach sheet / picker button.
        assertEquals("/triage ", SkillPickerLogic.insertSkillIntoDraft("", skills[2], null))
        assertEquals("Please check /triage ", SkillPickerLogic.insertSkillIntoDraft("Please check", skills[2], null))
        assertEquals("Please check /triage ", SkillPickerLogic.insertSkillIntoDraft("Please check ", skills[2], null))
    }

    // --- Controller Dispatch Behavior ---

    @Test
    fun `controller dispatches rooms inspect and surfaces structured section errors`() = runBlocking {
        var state = LingerUiState(
            nativeCoreActive = true,
            roomsScope = RoomsScopeDto(rooms = listOf(sampleRoom("room_1", name = "General"))),
        )
        val toasts = mutableListOf<Triple<String, String?, Boolean>>()
        val refreshed = mutableListOf<List<String>>()
        val dispatched = mutableListOf<Pair<String, JsonObject?>>()

        val controller = RoomAdminController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            currentState = { state },
            updateState = { transform -> state = transform(state) },
            refresh = { scopes -> refreshed += scopes },
            showToast = { msg, action, isError, _ -> toasts += Triple(msg, action, isError) },
            strings = { resId ->
                when (resId) {
                    R.string.room_admin_toast_archived -> "Archived %s"
                    R.string.common_undo -> "Undo"
                    else -> "str_$resId"
                }
            },
            dispatch = { type, payload ->
                dispatched += type to (payload as? JsonObject)
                when (type) {
                    "rooms.inspect" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            RoomInspectDto(
                                roomId = "room_1",
                                room = sampleRoom("room_1", name = "General"),
                                pins = listOf(MessageDto(id = "m1", roomId = "room_1", rawMessage = "Pinned")),
                                errors = RoomInspectErrorsDto(shares = "unavailable"),
                            ),
                        ),
                    )
                    "rooms.section.create" -> ActionResponseDto(
                        ok = false,
                        code = RoomSectionErrorCode.NAME_DUPLICATE,
                        message = "duplicate section",
                    )
                    "rooms.archive" -> ActionResponseDto(
                        ok = true,
                        data = buildJsonObject { put("room_id", JsonPrimitive("room_1")) },
                    )
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
            callbackDispatcher = Dispatchers.Unconfined,
        )

        controller.loadInspector("room_1")
        val inspected = controller.inspector.value
        assertFalse(inspected.loading)
        assertEquals("General", inspected.inspect?.room?.name)
        assertEquals("m1", inspected.inspect?.pins?.single()?.id)
        assertEquals("unavailable", inspected.inspect?.errors?.shares)

        controller.createSection("Ops")
        assertEquals(RoomSectionErrorCode.NAME_DUPLICATE, controller.organize.value.editorErrorCode)

        controller.setRoomArchive("room_1", "General", archived = true)
        assertTrue(toasts.any { it.first == "Archived General" && it.second == "Undo" && !it.third })
        assertTrue(refreshed.any { it.contains("rooms") })
        assertEquals(
            listOf("rooms.inspect", "rooms.section.create", "rooms.archive", "rooms.inspect"),
            dispatched.map { it.first },
        )
    }

    private fun sampleRoom(
        id: String,
        kind: String = "group",
        name: String = id,
        pinnedAt: String? = null,
        archivedAt: String? = null,
        updatedAt: String = "2026-12-08T10:00:00Z",
        directPeerActive: Boolean? = null,
        sideChatOfRoomId: String? = null,
        createdById: String = "",
    ): RoomListItemDto = RoomListItemDto(
        id = id,
        tenantId = "ten_1",
        kind = kind,
        name = name,
        pinnedAt = pinnedAt,
        archivedAt = archivedAt,
        updatedAt = updatedAt,
        directPeerActive = directPeerActive,
        sideChatOfRoomId = sideChatOfRoomId,
        createdBy = ActorRefDto(id = createdById),
    )
}
