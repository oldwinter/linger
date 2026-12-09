package dev.oldwinter.lingerx.core

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class OpsModelsTest {

    @Test
    fun `decodes agents list, compute snapshot, conflict, permissions, browser, and BYOK DTOs`() {
        val agentsJson = """
            {
              "agents": [
                {
                  "actor": {"id": "act_scout", "tenant_id": "ten_1", "kind": "agent", "display_name": "Scout"},
                  "agent_management_id": "mgmt_scout",
                  "agent_type": "specialist",
                  "configuration_revision": 4,
                  "description": "Triage coordinator",
                  "instructions": "Be concise.",
                  "runtime": {"model": "localmodels/qwen3-4b:Q4_K_M"},
                  "skill_bindings": [
                    {"skill_id": "skill.git-review", "manifest_version": "1.2.0", "enabled": true},
                    {"skill_id": "skill.disabled", "manifest_version": "1.0.0", "enabled": false}
                  ]
                }
              ],
              "agent_availability": {
                "act_scout": {
                  "actor_id": "act_scout",
                  "availability": {"status": "working", "label": "Running tests", "active_task_count": 2}
                }
              },
              "skill_manifests": [
                {"skill_id": "skill.git-review", "name": "git-review", "description": "Review diffs", "manifest_version": "1.2.0"}
              ],
              "demo": true
            }
        """.trimIndent()

        val agentsList = CoreBridgeJson.decodeFromString<OpsAgentsListDto>(agentsJson)
        assertTrue(agentsList.demo)
        assertEquals(1, agentsList.agents.size)
        val scout = agentsList.agents.first()
        assertEquals("act_scout", scout.id)
        assertEquals("Scout", scout.displayName)
        assertEquals(4L, scout.configurationRevision)
        assertEquals(1, scout.enabledSkillCount)
        assertEquals("working", agentsList.agentAvailability["act_scout"]?.availability?.status)

        val computeJson = """
            {
              "computers": [
                {
                  "computer_id": "comp_mac",
                  "display_name": "Studio Mac",
                  "status": "online",
                  "active_operations": 2,
                  "runtimes": [{"type": "claude", "status": "ready"}]
                }
              ],
              "selected_computer_id": "comp_mac",
              "companion_status": {
                "host_id": "h_1",
                "host_name": "Studio Mac",
                "desktop_version": "0.4.2",
                "daemon_connection": "connected",
                "runtime_state": "running",
                "active_operations": 2,
                "prevent_sleep": true,
                "local_server_phase": "ready",
                "server_url_mode": "local",
                "paired_devices_count": 3
              },
              "local_models": {
                "available": true,
                "computer": {"computer_id": "comp_mac", "display_name": "Studio Mac", "status": "online"},
                "pools": [{"id": "unified", "label": "Apple Unified Memory", "total_bytes": 25769803776, "used_bytes": 15032385536}],
                "models": [
                  {
                    "model": {
                      "id": "qwen3-14b:Q4_K_M",
                      "name": "Qwen3 14B",
                      "quant": "Q4_K_M",
                      "state": "idle",
                      "download_bytes": 9100000000,
                      "memory_bytes": 12884901888,
                      "error": {"code": "LOCAL_MODEL_NO_ROOM", "shortfall_bytes": 2147483648, "can_force": true}
                    }
                  }
                ]
              },
              "model_source": {
                "computer_id": "comp_mac",
                "online": true,
                "status": {
                  "mode": "byok",
                  "runtime": "pi",
                  "runtime_model": "gpt-4o-mini",
                  "byok": {"configured": true, "key_saved": true, "base_url": "https://api.openai.com", "protocol": "openai-chat", "model_id": "gpt-4o-mini"}
                }
              },
              "rtt_ms": 14
            }
        """.trimIndent()

        val compute = CoreBridgeJson.decodeFromString<OpsComputeSnapshotDto>(computeJson)
        assertEquals("comp_mac", compute.selectedComputerId)
        assertEquals(14, compute.rttMs)
        assertTrue(compute.companionStatus?.isDaemonConnected == true)
        val model = compute.localModels?.models?.first()?.model
        assertNotNull(model)
        assertTrue(model!!.canForceLoad)
        assertEquals(2_147_483_648L, model.errorShortfallBytes)
        assertEquals("byok", compute.modelSource?.status?.mode)
        assertTrue(compute.modelSource?.status?.byok?.keySaved == true)

        val conflictJson = """
            {
              "accepted": false,
              "computer_id": "comp_mac",
              "model_id": "qwen3-14b:Q4_K_M",
              "action": "load",
              "conflict": {
                "code": "LOCAL_MODEL_NO_ROOM",
                "pool": "unified",
                "need_bytes": 12884901888,
                "free_bytes": 10737418240,
                "shortfall_bytes": 2147483648,
                "can_force": true,
                "loaded_model_ids": ["qwen3-4b:Q4_K_M"],
                "loaded_model_names": ["Qwen3 4B"]
              }
            }
        """.trimIndent()
        val actResult = CoreBridgeJson.decodeFromString<OpsLocalModelActionResultDto>(conflictJson)
        assertFalse(actResult.accepted)
        assertEquals("LOCAL_MODEL_NO_ROOM", actResult.conflict?.code)
        assertEquals(listOf("qwen3-4b:Q4_K_M"), actResult.conflict?.loadedModelIds)
        assertTrue(actResult.conflict?.canForce == true)

        // Empty JSON decodes cleanly with defaults.
        val emptyBrowser = CoreBridgeJson.decodeFromString<OpsBrowserDto>("{}")
        assertFalse(emptyBrowser.status.isConnected)
        assertFalse(emptyBrowser.status.isPairingActive)
    }

    @Test
    fun `calculates memory pool utilization, Make Room shortfall, and friendly model names`() {
        val gib = 1024L * 1024L * 1024L
        val pool = LocalModelPoolDto(
            id = "unified",
            label = "Unified",
            totalBytes = 24L * gib,
            usedBytes = 14L * gib,
        )
        assertEquals(14f / 24f, OpsMemoryMath.poolUtilization(pool), 0.001f)
        assertEquals(10L * gib, OpsMemoryMath.poolFreeBytes(pool))
        assertEquals("24.0 GB", OpsMemoryMath.formatBytes(24L * gib))
        assertEquals("512 MB", OpsMemoryMath.formatBytes(512L * 1024L * 1024L))
        assertEquals("0 B", OpsMemoryMath.formatBytes(0L))

        val loaded4b = LocalModelDto(id = "qwen3-4b:Q4_K_M", name = "Qwen3 4B", state = "loaded", pool = "unified", memoryBytes = 4L * gib)
        val idle14b = LocalModelDto(id = "qwen3-14b:Q4_K_M", name = "Qwen3 14B", state = "idle", pool = "unified", memoryBytes = 12L * gib)
        val idle32b = LocalModelDto(id = "qwen3-32b:Q4_K_M", name = "Qwen3 32B", state = "idle", pool = "unified", memoryBytes = 22L * gib)

        // 14B needs 12 GiB, only 10 GiB free -> shortfall 2 GiB, fits after unloading 4B (10+4=14 >= 12).
        val fit14b = OpsMemoryMath.assessMemoryFit(idle14b, listOf(pool), listOf(loaded4b))
        assertFalse(fit14b.fitsDirectly)
        assertEquals(2L * gib, fit14b.shortfallBytes)
        assertTrue(fit14b.fitsAfterMakeRoom)
        assertEquals(listOf("qwen3-4b:Q4_K_M"), fit14b.makeRoomUnloadIds)
        assertEquals(listOf("Qwen3 4B"), fit14b.makeRoomUnloadNames)

        // 32B needs 22 GiB -> shortfall 12 GiB, even unloading 4B leaves only 14 GiB -> does not fit after Make Room.
        val fit32b = OpsMemoryMath.assessMemoryFit(idle32b, listOf(pool), listOf(loaded4b))
        assertFalse(fit32b.fitsDirectly)
        assertEquals(12L * gib, fit32b.shortfallBytes)
        assertFalse(fit32b.fitsAfterMakeRoom)

        val view = LocalModelsViewDto(
            available = true,
            models = listOf(LocalModelViewDto(model = loaded4b), LocalModelViewDto(model = idle14b)),
            pools = listOf(pool),
        )
        assertEquals("Qwen3 4B", OpsMemoryMath.resolveFriendlyModelName("localmodels/qwen3-4b:Q4_K_M", view, "none"))
        assertEquals("gpt-4o-mini", OpsMemoryMath.resolveFriendlyModelName("gpt-4o-mini", view, "none"))
        assertEquals("none", OpsMemoryMath.resolveFriendlyModelName("", view, "none"))
        assertEquals(50, OpsMemoryMath.downloadPercent(LocalModelDownloadProgressDto(doneBytes = 500, totalBytes = 1000)))
    }

    @Test
    fun `applies agent starter templates and diffs skill bindings cleanly`() {
        val tpl = AgentTemplateCatalog.byId(AgentTemplateCatalog.RELEASE_REVIEWER_ID)
        assertNotNull(tpl)
        val draft = AgentTemplateCatalog.applyTemplate(tpl!!)
        assertTrue(draft.canCreate)
        assertEquals("Release Reviewer", draft.name)
        assertEquals(AgentTemplateCatalog.RELEASE_REVIEWER_ID, draft.templateId)

        val blankDraft = AgentTemplateCatalog.applyTemplate(AgentTemplateCatalog.byId(AgentTemplateCatalog.BLANK_ID)!!)
        assertFalse(blankDraft.canCreate)

        val manifests = listOf(
            SkillManifestDto(skillId = "skill.git", name = "git", manifestVersion = "1.2.0"),
            SkillManifestDto(skillId = "skill.web", name = "web", manifestVersion = "2.0.0"),
        )
        val bindings = listOf(
            AgentSkillBindingDto(
                id = "b_1",
                bindingVersion = 3L,
                enabled = true,
                skill = AgentSkillRefDto(skillId = "skill.git", name = "git", manifestVersion = "1.2.0"),
            ),
        )
        val agent = OpsAgentDto(
            actor = ActorDto(id = "act_1", displayName = "Scout"),
            skillBindings = listOf(OpsAgentSkillRegistrationDto(skillId = "skill.git", enabled = true)),
        )
        assertEquals(setOf("skill.git"), OpsAgentSkillsHelper.effectiveEnabledSkillIds(agent, null))
        assertEquals(setOf("skill.git"), OpsAgentSkillsHelper.effectiveEnabledSkillIds(agent, bindings))
        assertEquals(3L, OpsAgentSkillsHelper.bindingVersionFor("skill.git", bindings))
        assertEquals(1L, OpsAgentSkillsHelper.bindingVersionFor("skill.web", bindings))

        val diff = OpsAgentSkillsHelper.diffSkillBindings(
            currentEnabled = setOf("skill.git"),
            desiredEnabled = setOf("skill.web"),
            manifests = manifests,
            bindings = bindings,
        )
        assertEquals(2, diff.size)
        assertEquals("skill.web", diff[0].skillId)
        assertTrue(diff[0].enabled)
        assertEquals("2.0.0", diff[0].manifestVersion)
        assertEquals(1L, diff[0].expectedBindingVersion)
        assertEquals("skill.git", diff[1].skillId)
        assertFalse(diff[1].enabled)
        assertEquals(3L, diff[1].expectedBindingVersion)

        assertEquals(OpsStatusTone.INFO, OpsAgentSkillsHelper.availabilityTone("working"))
        assertEquals(OpsStatusTone.WARN, OpsAgentSkillsHelper.availabilityTone("offline"))
        assertEquals(OpsStatusTone.SUCCESS, OpsAgentSkillsHelper.availabilityTone("ready"))
    }

    @Test
    fun `resolves BYOK form draft and subscription runtime fallbacks`() {
        val status = ModelSourceStatusDto(
            mode = "byok",
            runtime = "codex",
            byok = ByokSummaryDto(
                configured = true,
                keySaved = true,
                baseUrl = "https://gateway.example.com",
                path = "/v1",
                endpoint = "/responses",
                protocol = "openai-responses",
                modelId = "gpt-5-mini",
            ),
        )
        val draft = OpsModelSourceHelper.draftFromStatus(status)
        assertEquals("codex", draft.runtime)
        assertEquals("openai-responses", draft.protocol)
        assertEquals("", draft.apiKey)
        assertTrue(draft.keySaved)

        val inputReuse = draft.toByokInput()
        assertNull(inputReuse.apiKey)
        assertEquals(true, inputReuse.reuseSavedKey)

        val inputOverride = draft.copy(apiKey = "sk-fresh").toByokInput()
        assertEquals("sk-fresh", inputOverride.apiKey)
        assertNull(inputOverride.reuseSavedKey)

        val comp = LocalComputerDto(
            computerId = "c1",
            runtimes = listOf(LocalComputerRuntimeDto(type = "codex", status = "ready")),
        )
        assertEquals("codex", OpsModelSourceHelper.effectiveSubscriptionRuntime(null, listOf(comp), "c1", null))
        assertEquals("claude", OpsModelSourceHelper.effectiveSubscriptionRuntime(null, emptyList(), "", null))
    }

    @Test
    fun `OpsController handles Agents CRUD, skill bindings, Compute sheets, Make Room, Force Load, and BYOK flows`() = runBlocking {
        val calls = mutableListOf<Pair<String, JsonElement?>>()
        val toasts = mutableListOf<String>()

        val agent1 = OpsAgentDto(
            actor = ActorDto(id = "act_1", displayName = "Scout"),
            configurationRevision = 1L,
            description = "Coordinator",
            instructions = "Coordinate tasks.",
            runtime = OpsAgentRuntimeConfigDto(model = "localmodels/qwen3-4b:Q4_K_M"),
        )
        val skill1 = SkillManifestDto(skillId = "skill.git", name = "git", manifestVersion = "1.0.0")
        val comp1 = LocalComputerDto(computerId = "comp_1", displayName = "Studio Mac", status = "online")
        val modelLoaded = LocalModelDto(id = "m_4b", name = "Qwen 4B", state = "loaded", memoryBytes = 4_000_000_000L)
        val modelIdle = LocalModelDto(id = "m_14b", name = "Qwen 14B", state = "idle", memoryBytes = 12_000_000_000L)
        val lmView = LocalModelsViewDto(
            available = true,
            computer = LocalModelsComputerDto(computerId = "comp_1", displayName = "Studio Mac", status = "online"),
            models = listOf(LocalModelViewDto(model = modelLoaded), LocalModelViewDto(model = modelIdle)),
        )

        var forceConflictNext = false
        val fakeGateway = object : OpsCoreGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                calls += type to payload
                val obj = payload as? JsonObject
                return when (type) {
                    "ops.agents.list" -> okDto(
                        OpsAgentsListDto(
                            agents = listOf(agent1),
                            skillManifests = listOf(skill1),
                        ),
                    )
                    "ops.agents.create" -> okDto(
                        OpsAgentMutationDto(
                            agent = OpsAgentDto(
                                actor = ActorDto(id = "act_new", displayName = obj?.get("name")?.jsonPrimitive?.content.orEmpty()),
                                instructions = obj?.get("instructions")?.jsonPrimitive?.content.orEmpty(),
                            ),
                        ),
                    )
                    "ops.agents.skills.list" -> okDto(
                        OpsAgentSkillBindingsDto(agentId = "act_1", bindings = emptyList()),
                    )
                    "ops.agents.skills.set" -> okDto(
                        OpsAgentSkillSetDto(
                            agentId = "act_1",
                            skillId = "skill.git",
                            enabled = true,
                            bindings = listOf(
                                AgentSkillBindingDto(
                                    id = "b_1",
                                    bindingVersion = 2L,
                                    enabled = true,
                                    skill = AgentSkillRefDto(skillId = "skill.git", name = "git", manifestVersion = "1.0.0"),
                                ),
                            ),
                        ),
                    )
                    "ops.agents.delete" -> okDto(OpsAgentDeleteDto(deleted = true, agentId = "act_1"))
                    "ops.compute.refresh" -> okDto(
                        OpsComputeSnapshotDto(
                            computers = listOf(comp1),
                            selectedComputerId = "comp_1",
                            localModels = lmView,
                            modelSource = ModelSourceViewDto(
                                computerId = "comp_1",
                                online = true,
                                status = ModelSourceStatusDto(mode = "local", runtime = "pi", runtimeModel = "m_4b"),
                            ),
                        ),
                    )
                    "ops.computer.permissions.get", "ops.computer.permissions.act" -> okDto(
                        OpsPermissionsDto(
                            computerId = "comp_1",
                            status = ComputerPermissionStatusDto(
                                host = "Studio Mac",
                                platform = "darwin",
                                subjects = listOf(
                                    ComputerPermissionSubjectDto(
                                        subject = "Linger",
                                        permissions = listOf(ComputerPermissionEntryDto(id = "accessibility", state = "granted")),
                                    ),
                                ),
                            ),
                        ),
                    )
                    "ops.computer.grants.list" -> okDto(
                        OpsAppGrantsDto(
                            computerId = "comp_1",
                            grants = listOf(LocalComputerAppGrantDto(id = "g_1", appName = "Terminal", bundleId = "com.apple.Terminal")),
                        ),
                    )
                    "ops.computer.grants.revoke" -> okDto(
                        OpsAppGrantsDto(computerId = "comp_1", grants = emptyList(), revokedGrantId = "g_1"),
                    )
                    "ops.computer.browser.get" -> okDto(
                        OpsBrowserDto(computerId = "comp_1", status = BrowserConnectionStatusDto(mode = "extension", state = "not_connected")),
                    )
                    "ops.computer.browser.startPairing" -> okDto(
                        OpsBrowserDto(
                            computerId = "comp_1",
                            status = BrowserConnectionStatusDto(
                                mode = "extension",
                                state = "not_connected",
                                pairing = BrowserPairingStateDto(state = "pending", code = "4829"),
                            ),
                        ),
                    )
                    "ops.models.act" -> {
                        val force = obj?.get("force")?.jsonPrimitive?.booleanOrNull == true
                        val unloadFirst = obj?.get("unload_first")?.jsonArray?.map { it.jsonPrimitive.content }.orEmpty()
                        if (!force && unloadFirst.isEmpty()) {
                            if (forceConflictNext) {
                                okDto(
                                    OpsLocalModelActionResultDto(
                                        accepted = false,
                                        computerId = "comp_1",
                                        modelId = "m_14b",
                                        action = "load",
                                        localModels = lmView,
                                        conflict = OpsLocalModelConflictDto(
                                            code = "LOCAL_MODEL_NO_ROOM",
                                            shortfallBytes = 1_073_741_824L,
                                            canForce = true,
                                            loadedModelIds = emptyList(),
                                        ),
                                    ),
                                )
                            } else {
                                okDto(
                                    OpsLocalModelActionResultDto(
                                        accepted = false,
                                        computerId = "comp_1",
                                        modelId = "m_14b",
                                        action = "load",
                                        localModels = lmView,
                                        conflict = OpsLocalModelConflictDto(
                                            code = "LOCAL_MODEL_NO_ROOM",
                                            shortfallBytes = 2_147_483_648L,
                                            canForce = true,
                                            loadedModelIds = listOf("m_4b"),
                                            loadedModelNames = listOf("Qwen 4B"),
                                        ),
                                    ),
                                )
                            }
                        } else {
                            okDto(
                                OpsLocalModelActionResultDto(
                                    accepted = true,
                                    computerId = "comp_1",
                                    modelId = "m_14b",
                                    action = "load",
                                    localModels = lmView,
                                ),
                            )
                        }
                    }
                    "ops.models.recheck" -> okDto(OpsLocalModelsRecheckDto(computerId = "comp_1", localModels = lmView))
                    "ops.modelSource.test" -> okDto(
                        OpsByokTestDto(
                            computerId = "comp_1",
                            result = ByokTestResultDto(ok = true, modelId = "gpt-4o-mini", contextWindow = 128000),
                        ),
                    )
                    "ops.modelSource.byokModels" -> okDto(
                        OpsByokModelsDto(
                            computerId = "comp_1",
                            models = listOf(ByokModelDto(id = "gpt-4o-mini", name = "GPT-4o Mini")),
                        ),
                    )
                    "ops.modelSource.switch" -> okDto(
                        OpsModelSourceDto(
                            computerId = "comp_1",
                            modelSource = ModelSourceViewDto(
                                computerId = "comp_1",
                                online = true,
                                status = ModelSourceStatusDto(mode = "byok", runtime = "pi", runtimeModel = "gpt-4o-mini"),
                            ),
                        ),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            }
        }

        val controller = OpsController(
            scope = this,
            gateway = fakeGateway,
            onToast = { toasts += it },
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // Agents lifecycle
        controller.refreshAgents()
        assertEquals(1, controller.state.value.agents.size)

        controller.openAgentDetail(agent1)
        assertEquals("act_1", controller.state.value.selectedAgent?.id)
        controller.toggleAgentSkill(agent1, skill1, true)
        assertEquals(1, controller.state.value.selectedAgentBindings?.size)

        val tplDraft = AgentTemplateCatalog.applyTemplate(AgentTemplateCatalog.byId(AgentTemplateCatalog.NOTES_CLERK_ID)!!)
        controller.createAgent(tplDraft) { "Created $it" }
        assertTrue(toasts.any { it.contains("Notes Clerk") })

        controller.deleteSelectedAgent { "Deleted $it" }
        assertNull(controller.state.value.selectedAgent)

        // Compute + Permissions + Grants + Browser
        controller.refreshCompute()
        assertEquals("comp_1", controller.state.value.activeComputerId)

        controller.openPermissionsSheet("comp_1")
        assertEquals(1, controller.state.value.appGrants.size)
        controller.revokeAppGrant("comp_1", "g_1", "Revoked")
        assertTrue(controller.state.value.appGrants.isEmpty())

        controller.openBrowserSheet("comp_1")
        controller.startBrowserPairing("comp_1", "Default", "Pairing started")
        assertEquals("4829", controller.state.value.browserStatus?.pairing?.code)

        // Local Models: conflict with loaded models opens Make Room dialog.
        controller.actOnLocalModel("comp_1", "m_14b", "Qwen 14B", "load")
        assertNotNull(controller.state.value.makeRoomDialog)
        assertEquals(listOf("m_4b"), controller.state.value.makeRoomDialog?.unloadIds)

        // Confirming Make Room dispatches unload_first and clears dialog.
        controller.actOnLocalModel("comp_1", "m_14b", "Qwen 14B", "load", unloadFirst = listOf("m_4b"))
        assertNull(controller.state.value.makeRoomDialog)

        // Conflict with no loaded models & can_force opens Force Load dialog.
        forceConflictNext = true
        controller.actOnLocalModel("comp_1", "m_14b", "Qwen 14B", "load")
        assertNotNull(controller.state.value.forceLoadDialog)
        assertEquals(1_073_741_824L, controller.state.value.forceLoadDialog?.shortfallBytes)

        // Confirming Force Load dispatches force=true and clears dialog.
        controller.actOnLocalModel("comp_1", "m_14b", "Qwen 14B", "load", force = true)
        assertNull(controller.state.value.forceLoadDialog)

        // Recheck + BYOK Test + Provider Models + Switch
        controller.recheckLocalModels("comp_1", "Rechecked")
        controller.openByokSheet()
        val byokDraft = ByokFormDraft(modelId = "gpt-4o-mini", apiKey = "sk-test")
        controller.testByokConnection("comp_1", byokDraft)
        assertTrue(controller.state.value.byokTestResult?.ok == true)
        controller.fetchByokProviderModels("comp_1", byokDraft)
        assertTrue(controller.state.value.byokBrowserSheetOpen)
        assertEquals(1, controller.state.value.byokProviderModels.size)
        controller.switchModelSource("comp_1", "byok", "pi", byokDraft.toByokInput(), closeByokOnSuccess = true)
        assertFalse(controller.state.value.byokSheetOpen)
        assertEquals("byok", controller.state.value.modelSource?.status?.mode)

        // Verify preview mode never crashes.
        val previewController = OpsController(
            scope = this,
            gateway = PreviewOpsCoreGateway,
            ioDispatcher = Dispatchers.Unconfined,
            mainDispatcher = Dispatchers.Unconfined,
        )
        previewController.refreshAgents()
        previewController.refreshCompute()
        assertTrue(previewController.state.value.agentsLoaded)
        assertTrue(previewController.state.value.computeLoaded)
    }

    private inline fun <reified T> okDto(value: T): ActionResponseDto =
        ActionResponseDto(ok = true, data = CoreBridgeJson.encodeToJsonElement(value))
}
