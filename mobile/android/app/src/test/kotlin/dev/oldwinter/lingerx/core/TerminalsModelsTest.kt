package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TerminalsModelsTest {

    // --- DTO Decoding ---

    @Test
    fun `decodes full terminals list and read responses with defaults for unknown or omitted fields`() {
        val listJson = """
            {
              "available": true,
              "selected_computer_id": "comp_studio_mac",
              "unknown_future_field": 123,
              "computers": [
                {"computer_id": "comp_studio_mac", "display_name": "Studio Mac", "status": "online", "online": true, "platform": "darwin-arm64"}
              ],
              "core_status": {
                "available": true,
                "version": "0.2.4",
                "live_count": 3,
                "blocked_count": 1,
                "working_count": 1
              },
              "machines": [
                {"name": "prod-gpu-1", "id": "mach-gpu-1", "host": "10.0.0.10", "state": "connected", "online": true, "version": "0.1.21", "live_count": 2, "blocked_count": 1}
              ],
              "templates": [
                {"name": "claude-review", "description": "Code review", "agent": "claude", "cwd": "/repo"}
              ],
              "terminals": [
                {
                  "address": "local/codex-mobile",
                  "name": "android-bridge",
                  "app": "codex",
                  "cwd": "~/repo/mobile",
                  "state": "live",
                  "effective_state": "blocked",
                  "status": {"state": "blocked", "kind": "permission", "msg": "Confirm keystore? [y/N]", "progress": 42.6},
                  "turn": 3,
                  "command": "codex --sandbox workspace-write",
                  "room_label": "Acme Launch",
                  "work_item_label": "WI-104",
                  "is_blocked": true
                }
              ]
            }
        """.trimIndent()

        val decoded = CoreBridgeJson.decodeFromString<TerminalsListResultDto>(listJson)
        assertTrue(decoded.available)
        assertEquals("comp_studio_mac", decoded.selectedComputerId)
        assertEquals(1, decoded.computers.size)
        assertEquals("Studio Mac", decoded.computers[0].label)
        assertEquals("0.2.4", decoded.coreStatus?.version)
        assertEquals(1, decoded.machines.size)
        assertEquals("mach-gpu-1", decoded.machines[0].id)
        assertEquals("10.0.0.10", decoded.machines[0].host)
        assertEquals(2, decoded.machines[0].liveCount)
        assertEquals(1, decoded.machines[0].blockedCount)
        assertEquals(1, decoded.templates.size)
        assertEquals(1, decoded.terminals.size)

        val term = decoded.terminals[0]
        assertEquals("android-bridge", term.resolvedDisplayName)
        assertEquals("", term.resolvedMachine)
        assertTrue(term.isStatusBlocked)
        assertFalse(term.isStatusRunning)
        assertFalse(term.isStatusIdle)
        assertEquals(43, term.status?.progressPercent())
        assertEquals("Confirm keystore? [y/N]", term.resolvedPreview)

        // Minimal partial JSON should decode cleanly with safe defaults.
        val emptyRead = CoreBridgeJson.decodeFromString<TerminalReadResultDto>("{}")
        assertEquals("", emptyRead.address)
        assertEquals(TerminalsLogic.DEFAULT_SCROLLBACK_LINES, emptyRead.lines)
        assertEquals("disconnected", emptyRead.attachMode)
        assertTrue(emptyRead.complete)
    }

    @Test
    fun `decodes attach event payloads across output status mode and exit kinds`() {
        val outputEv = CoreBridgeJson.decodeFromString<TerminalAttachEventDto>(
            """{"kind":"output","address":"vps/t1","computer_id":"comp_1","text":"hello\n","replace":false,"mode":"websocket"}""",
        )
        assertEquals("output", outputEv.kind)
        assertEquals("vps/t1", outputEv.address)
        assertEquals("hello\n", outputEv.text)
        assertFalse(outputEv.replace)

        val exitEv = CoreBridgeJson.decodeFromString<TerminalAttachEventDto>(
            """{"kind":"exit","address":"vps/t1","exit_code":137,"reason":"killed"}""",
        )
        assertEquals("exit", exitEv.kind)
        assertEquals(137, exitEv.exitCode)
        assertEquals("killed", exitEv.reason)
    }

    // --- Filtering, Search & Sorting ---

    @Test
    fun `filters terminals by status machine and search query and orders blocked first`() {
        val blocked = TerminalItemDto(
            address = "local/t1",
            name = "android-bridge",
            app = "codex",
            cwd = "/repo/mobile",
            state = "live",
            effectiveState = "blocked",
            isBlocked = true,
            preview = "Confirm APK signing?",
            roomLabel = "Acme Launch",
        )
        val runningRemote = TerminalItemDto(
            address = "prod-gpu-1/t2",
            name = "eval-worker",
            machine = "prod-gpu-1",
            app = "python3",
            cwd = "/srv/ml",
            state = "live",
            effectiveState = "working",
            isWorking = true,
            preview = "Epoch 4/6",
        )
        val idleLocal = TerminalItemDto(
            address = "local/t3",
            name = "dev-shell",
            app = "zsh",
            cwd = "/repo",
            state = "live",
            effectiveState = "idle",
            isIdle = true,
        )
        val finishedLocal = TerminalItemDto(
            address = "local/t4",
            name = "release-cut",
            app = "bash",
            cwd = "/repo",
            state = "finished",
            effectiveState = "done",
            exitCode = 0,
            isFinished = true,
        )
        val all = listOf(finishedLocal, idleLocal, runningRemote, blocked)

        // All sorted by priority: blocked -> running -> idle -> finished.
        val sortedAll = TerminalsLogic.filterTerminals(all, TerminalsLogic.MACHINE_ALL, TerminalStatusFilter.ALL, "")
        assertEquals(listOf("local/t1", "prod-gpu-1/t2", "local/t3", "local/t4"), sortedAll.map { it.address })

        // Status filters.
        assertEquals(listOf("local/t1"), TerminalsLogic.filterTerminals(all, statusFilter = TerminalStatusFilter.BLOCKED).map { it.address })
        assertEquals(listOf("prod-gpu-1/t2"), TerminalsLogic.filterTerminals(all, statusFilter = TerminalStatusFilter.RUNNING).map { it.address })
        assertEquals(listOf("local/t3"), TerminalsLogic.filterTerminals(all, statusFilter = TerminalStatusFilter.IDLE).map { it.address })

        // Machine filters.
        assertEquals(
            listOf("local/t1", "local/t3", "local/t4"),
            TerminalsLogic.filterTerminals(all, machineFilter = TerminalsLogic.MACHINE_LOCAL).map { it.address },
        )
        assertEquals(
            listOf("prod-gpu-1/t2"),
            TerminalsLogic.filterTerminals(all, machineFilter = "PROD-GPU-1").map { it.address },
        )

        // Search across preview, roomLabel, cwd, and app.
        assertEquals(listOf("local/t1"), TerminalsLogic.filterTerminals(all, query = "acme").map { it.address })
        assertEquals(listOf("prod-gpu-1/t2"), TerminalsLogic.filterTerminals(all, query = "epoch").map { it.address })
        assertEquals(listOf("local/t3"), TerminalsLogic.filterTerminals(all, query = "zsh").map { it.address })

        // Counts reflect machine + query scope.
        val counts = TerminalsLogic.countByStatus(all, machineFilter = TerminalsLogic.MACHINE_ALL, query = "")
        assertEquals(TerminalStatusCounts(all = 4, blocked = 1, running = 1, idle = 1), counts)

        // Machine option merging deduplicates explicit + terminal-inferred remotes.
        val opts = TerminalsLogic.buildMachineOptions(
            machines = listOf(
                TerminalMachineDto(name = "prod-gpu-1", online = true),
                TerminalMachineDto(name = "staging", online = false),
            ),
            terminals = all + TerminalItemDto(address = "edge-box/t9"),
        )
        assertEquals(
            listOf(TerminalsLogic.MACHINE_ALL, TerminalsLogic.MACHINE_LOCAL, "prod-gpu-1", "staging", "edge-box"),
            opts.map { it.id },
        )
        assertFalse(opts.first { it.id == "staging" }.online)
    }

    // --- Scrollback Depth, Output Line Filtering & Buffer ---

    @Test
    fun `cycles scrollback depth 120 to 500 to 2000 to 120`() {
        assertEquals(500, TerminalsLogic.nextScrollbackDepth(120))
        assertEquals(2000, TerminalsLogic.nextScrollbackDepth(500))
        assertEquals(120, TerminalsLogic.nextScrollbackDepth(2000))
        assertEquals(500, TerminalsLogic.nextScrollbackDepth(0))
        assertEquals(120, TerminalsLogic.nextScrollbackDepth(5000))
    }

    @Test
    fun `filters output lines case insensitively and enforces buffer cap`() {
        val sample = "PASS test_alpha\nFAIL test_beta\npass test_gamma\n"
        assertEquals(3, TerminalsLogic.countLines(sample))
        assertEquals(0, TerminalsLogic.countLines(""))

        val filtered = TerminalsLogic.filterOutputLines(sample, "PASS")
        assertEquals(2, filtered.matchCount)
        assertEquals(3, filtered.totalLines)
        assertEquals("PASS test_alpha\npass test_gamma", filtered.text)

        val emptyFilter = TerminalsLogic.filterOutputLines(sample, "   ")
        assertEquals(3, emptyFilter.matchCount)
        assertEquals(sample, emptyFilter.text)

        val noMatch = TerminalsLogic.filterOutputLines(sample, "nonexistent")
        assertEquals(0, noMatch.matchCount)
        assertEquals("", noMatch.text)

        assertEquals("def", TerminalsLogic.appendOutputBuffer("abc", "def", replace = true))
        assertEquals("cdef", TerminalsLogic.appendOutputBuffer("abc", "def", replace = false, maxChars = 4))
        // Never split a UTF-16 surrogate pair when trimming to maxChars.
        assertEquals("bc", TerminalsLogic.appendOutputBuffer("🚀", "bc", replace = false, maxChars = 3))
    }

    @Test
    fun `destructive block check inspects structured status kind only`() {
        assertTrue(TerminalsLogic.isDestructiveBlockKind(TerminalOscStatusDto(state = "blocked", kind = "destructive")))
        assertTrue(TerminalsLogic.isDestructiveBlockKind(TerminalOscStatusDto(state = "blocked", kind = "confirm_destructive")))
        assertFalse(TerminalsLogic.isDestructiveBlockKind(TerminalOscStatusDto(state = "blocked", kind = "permission", msg = "rm -rf /tmp")))
        assertFalse(TerminalsLogic.isDestructiveBlockKind(null))
    }

    // --- TerminalsController Flows ---

    @Test
    fun `controller loads list switches computers opens detail streams events and stops cleanly`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        val toasts = mutableListOf<Pair<String, Boolean>>()

        val controller = TerminalsController(
            scope = scope,
            isNativeCoreActive = { true },
            showToast = { msg, err -> toasts.add(msg to err) },
            dispatch = { type, payload ->
                dispatched.add(type to payload)
                when (type) {
                    "terminals.list" -> {
                        val comp = (payload as? JsonObject)?.get("computer_id")?.jsonPrimitive?.content ?: "comp_1"
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """
                                {
                                  "available": true,
                                  "selected_computer_id": "$comp",
                                  "computers": [
                                    {"computer_id": "comp_1", "display_name": "Studio Mac", "online": true},
                                    {"computer_id": "comp_2", "display_name": "Build Box", "online": true}
                                  ],
                                  "machines": [{"name": "vps", "online": true}],
                                  "templates": [{"name": "reviewer", "agent": "claude"}],
                                  "terminals": [
                                    {
                                      "address": "local/t1",
                                      "name": "codex-agent",
                                      "state": "live",
                                      "effective_state": "blocked",
                                      "turn": 4,
                                      "is_blocked": true
                                    }
                                  ]
                                }
                                """.trimIndent(),
                            ),
                        )
                    }
                    "terminals.read" -> {
                        val lines = (payload as? JsonObject)?.get("lines")?.jsonPrimitive?.intOrNull ?: 120
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """
                                {
                                  "address": "local/t1",
                                  "computer_id": "comp_1",
                                  "text": "line1\nline2",
                                  "complete": true,
                                  "lines": $lines,
                                  "line_count": 2,
                                  "attach_mode": "disconnected",
                                  "terminal": {
                                    "address": "local/t1",
                                    "name": "codex-agent",
                                    "state": "live",
                                    "effective_state": "blocked",
                                    "turn": 4,
                                    "is_blocked": true
                                  }
                                }
                                """.trimIndent(),
                            ),
                        )
                    }
                    "terminals.attach.start", "terminals.attach.mode" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"address":"local/t1","computer_id":"comp_1","active":true,"mode":"websocket","observe":${payload?.jsonObject?.get("observe")}}""",
                        ),
                    )
                    "terminals.attach.stop" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"address":"local/t1","active":false,"mode":"disconnected"}""",
                        ),
                    )
                    "terminals.sendPrompt" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"ok":true,"address":"local/t1","sent":true}"""),
                    )
                    "terminals.sendKeys" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"ok":true,"address":"local/t1","keys":["y"]}"""),
                    )
                    "terminals.interrupt" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"ok":true,"address":"local/t1","effect":"idle"}"""),
                    )
                    "terminals.kill" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"ok":true,"address":"local/t1","state":"finished"}"""),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
            fallbackPollIntervalMs = 50L,
        )

        try {
            // 1. Load list & switch computer.
            controller.loadList()
            assertTrue(controller.list.value.loaded)
            assertEquals("comp_1", controller.list.value.selectedComputerId)
            assertEquals(1, controller.list.value.terminals.size)

            controller.selectComputer("comp_2")
            assertEquals("comp_2", controller.list.value.selectedComputerId)

            // 2. Open detail -> reads snapshot + attaches WS.
            controller.openDetail("local/t1", "comp_1")
            assertEquals("local/t1", controller.detail.value.address)
            assertEquals("line1\nline2", controller.detail.value.output)
            assertTrue(controller.detail.value.attachActive)
            assertEquals("websocket", controller.detail.value.attachMode)

            assertTrue(controller.detail.value.observe)
            controller.sendKeys(listOf("y"))
            controller.sendPrompt("blocked")
            controller.interrupt()
            controller.kill()
            assertFalse(dispatched.any { it.first in listOf("terminals.sendKeys", "terminals.sendPrompt", "terminals.interrupt", "terminals.kill") })
            controller.toggleControl()
            assertTrue(controller.detail.value.canControl)
            controller.toggleControl()
            assertFalse(controller.detail.value.canControl)
            controller.toggleControl()

            // 3. Streamed output & status events update detail cleanly.
            controller.handleAttachEvent(
                TerminalAttachEventDto(
                    kind = "output",
                    address = "local/t1",
                    computerId = "comp_1",
                    text = "\nstreamed line3",
                    replace = false,
                    mode = "websocket",
                ),
            )
            assertEquals("line1\nline2\nstreamed line3", controller.detail.value.output)
            assertEquals(3, controller.detail.value.lineCount)

            // Events for another terminal are ignored.
            controller.handleAttachEvent(
                TerminalAttachEventDto(kind = "output", address = "other/t9", text = "noise"),
            )
            assertEquals("line1\nline2\nstreamed line3", controller.detail.value.output)

            // 4. Cycle scrollback depth -> re-reads with 500 lines.
            controller.cycleScrollbackDepth()
            assertEquals(500, controller.detail.value.readLines)

            // 5. Send prompt while blocked attaches CAS fields (if_blocked + turn).
            controller.setPromptDraft("yes proceed")
            controller.sendPrompt()
            val sendCall = dispatched.last { it.first == "terminals.sendPrompt" }.second!!.jsonObject
            assertEquals("yes proceed", sendCall["text"]?.jsonPrimitive?.content)
            assertEquals(true, sendCall["if_blocked"]?.jsonPrimitive?.booleanOrNull)
            assertEquals(4, sendCall["turn"]?.jsonPrimitive?.intOrNull)
            assertEquals("", controller.detail.value.promptDraft)

            // 6. Send keys, interrupt, kill.
            controller.sendKeys(listOf("y"), "y")
            val keyCall = dispatched.last { it.first == "terminals.sendKeys" }.second!!.jsonObject
            assertEquals("y", keyCall["keys"]?.jsonArray?.get(0)?.jsonPrimitive?.content)

            controller.interrupt()
            assertTrue(dispatched.any { it.first == "terminals.interrupt" })

            controller.kill()
            assertTrue(dispatched.any { it.first == "terminals.kill" })
            assertFalse(controller.detail.value.attachActive)

            // 7. Close detail dispatches attach.stop and resets state.
            controller.closeDetail()
            assertEquals("", controller.detail.value.address)
            assertTrue(dispatched.any { it.first == "terminals.attach.stop" })
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `controller engages polling fallback when attach fails and stops cleanly on closeDetail`() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        var readCalls = 0
        val controller = TerminalsController(
            scope = scope,
            isNativeCoreActive = { true },
            dispatch = { type, _ ->
                when (type) {
                    "terminals.read" -> {
                        readCalls++
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"address":"local/t1","text":"poll #$readCalls","complete":true,"lines":120,"line_count":1}""",
                            ),
                        )
                    }
                    "terminals.attach.start" -> ActionResponseDto(ok = false, code = "HERDR_UNAVAILABLE", message = "ws off")
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Default,
            fallbackPollIntervalMs = 25L,
        )

        try {
            controller.openDetail("local/t1", "comp_1")
            delay(110L)
            assertEquals("polling", controller.detail.value.attachMode)
            assertTrue("expected multiple poll reads, got $readCalls", readCalls >= 2)

            controller.closeDetail()
            val afterClose = readCalls
            delay(80L)
            assertEquals("polling should stop after closeDetail", afterClose, readCalls)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `launch sheet validates command and opens launched terminal on success`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        var launchedTarget: Pair<String, String>? = null
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()

        val controller = TerminalsController(
            scope = scope,
            isNativeCoreActive = { true },
            dispatch = { type, payload ->
                dispatched.add(type to payload)
                when (type) {
                    "terminals.launch" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"computer_id":"comp_1","terminal":{"address":"vps/t12","name":"deploy","machine":"vps","state":"live"}}""",
                        ),
                    )
                    "terminals.list" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"available":true,"selected_computer_id":"comp_1","terminals":[]}"""),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
        )

        try {
            controller.openLaunchSheet()
            assertTrue(controller.launch.value.open)

            // Custom command mode with blank command sets validation error.
            controller.setLaunchMode(TerminalLaunchMode.COMMAND)
            controller.updateLaunchFields(command = "   ")
            controller.submitLaunch { addr, comp -> launchedTarget = addr to comp }
            assertNotNull(controller.launch.value.error)
            assertNull(launchedTarget)

            // Valid command launches and opens detail.
            controller.updateLaunchFields(
                command = "claude --continue",
                machineId = "vps",
                cwd = "/srv/repo",
                name = "deploy",
            )
            controller.submitLaunch { addr, comp -> launchedTarget = addr to comp }
            assertFalse(controller.launch.value.open)
            assertEquals("vps/t12" to "comp_1", launchedTarget)

            val launchPayload = dispatched.first { it.first == "terminals.launch" }.second!!.jsonObject
            assertEquals("claude --continue", launchPayload["command"]?.jsonPrimitive?.content)
            assertEquals("vps", launchPayload["machine_id"]?.jsonPrimitive?.content)
            assertEquals("/srv/repo", launchPayload["cwd"]?.jsonPrimitive?.content)
            assertEquals("deploy", launchPayload["name"]?.jsonPrimitive?.content)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `offline preview mode never crashes when native core is inactive`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val controller = TerminalsController(
            scope = scope,
            isNativeCoreActive = { false },
            ioDispatcher = Dispatchers.Unconfined,
        )
        try {
            controller.loadList()
            assertTrue(controller.list.value.loaded)
            controller.openDetail("local/demo", "comp_1")
            assertEquals("local/demo", controller.detail.value.address)
            controller.setPromptDraft("ls")
            controller.sendPrompt()
            assertEquals("", controller.detail.value.promptDraft)
            controller.closeDetail()
            controller.reset()
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `polling fallback, companion empty computerId, and null terminal metadata all allow explicit control takeover`() {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        val dispatched = mutableListOf<Pair<String, JsonElement?>>()
        val controller = TerminalsController(
            scope = scope,
            isNativeCoreActive = { true },
            dispatch = { type, payload ->
                dispatched.add(type to payload)
                when (type) {
                    "terminals.read" -> ActionResponseDto(
                        ok = true,
                        // Omit terminal metadata and computer_id to simulate transient GetTerminal failure in Companion mode.
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"address":"local/t1","computer_id":"","text":"ready","complete":true,"lines":120,"line_count":1,"attach_mode":"disconnected"}""",
                        ),
                    )
                    "terminals.attach.start" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"address":"local/t1","computer_id":"comp_companion","active":true,"mode":"polling","observe":true}""",
                        ),
                    )
                    "terminals.attach.mode" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"address":"local/t1","computer_id":"comp_companion","active":true,"mode":"polling","observe":${payload?.jsonObject?.get("observe")}}""",
                        ),
                    )
                    "terminals.sendPrompt" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"ok":true,"address":"local/t1","sent":true}"""),
                    )
                    else -> ActionResponseDto(ok = true)
                }
            },
            ioDispatcher = Dispatchers.Unconfined,
        )

        try {
            controller.openDetail("local/t1")
            assertNull(controller.detail.value.terminal)
            assertEquals("polling", controller.detail.value.attachMode)
            assertEquals("comp_companion", controller.detail.value.computerId)
            assertTrue(controller.detail.value.observe)
            assertFalse(controller.detail.value.canControl)

            // Take control even while in polling mode with null terminal metadata.
            controller.toggleControl()
            assertTrue(controller.detail.value.canControl)
            assertFalse(controller.detail.value.observe)
            assertNull(controller.detail.value.error)

            controller.sendPrompt("echo ok")
            assertTrue(dispatched.any { it.first == "terminals.sendPrompt" })

            // Release control returns to observe-only.
            controller.toggleControl()
            assertFalse(controller.detail.value.canControl)
            assertTrue(controller.detail.value.observe)

            // Disconnected mode event always resets observe-only.
            controller.toggleControl()
            assertTrue(controller.detail.value.canControl)
            controller.handleAttachEvent(
                TerminalAttachEventDto(kind = "mode", address = "local/t1", computerId = "comp_companion", mode = "disconnected"),
            )
            assertFalse(controller.detail.value.canControl)
            assertTrue(controller.detail.value.observe)
        } finally {
            scope.cancel()
        }
    }
}
