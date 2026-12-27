package dev.oldwinter.lingerx.ui.theme

import dev.oldwinter.lingerx.core.ActionResponseDto
import dev.oldwinter.lingerx.core.CoreBridgeJson
import dev.oldwinter.lingerx.core.DocsController
import dev.oldwinter.lingerx.core.DocsGateway
import dev.oldwinter.lingerx.core.WorkspaceAccessState
import dev.oldwinter.lingerx.core.WorkspaceController
import dev.oldwinter.lingerx.core.WorkspaceGateway
import dev.oldwinter.lingerx.core.WorkspaceListResponseDto
import dev.oldwinter.lingerx.core.WorkspaceSummaryDto
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import java.util.concurrent.atomic.AtomicInteger
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.encodeToJsonElement
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FoldablePosturePolicyTest {

    @Test
    fun compactPhone_classifiesAsNormalWithNoDualPaneSplit() {
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 390f, windowHeightDp = 844f)
        assertEquals(DisplayPostureState.Normal, posture)
        assertNull(FoldablePosturePolicy.computeDualPaneSplit(availableWidthDp = 390f, posture = posture))
        assertNull(FoldablePosturePolicy.computeTabletopSplit(availableHeightDp = 844f, posture = posture))
    }

    @Test
    fun bookPosture_classifiesHalfOpenedVerticalHingeAndAvoidsHingeOcclusion() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.VERTICAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 404f,
            sizeDp = 12f,
        )
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 820f, windowHeightDp = 740f, hinge = hinge)
        assertTrue(posture is DisplayPostureState.BookPosture)
        val book = posture as DisplayPostureState.BookPosture
        assertEquals(404f, book.hingeBoundsDp.leftDp, 0.01f)
        assertEquals(416f, book.hingeBoundsDp.rightDp, 0.01f)
        assertEquals(12f, book.hingeBoundsDp.widthDp, 0.01f)

        // Subtracting a 68dp navigation rail snaps panes cleanly around the physical crease.
        val split = FoldablePosturePolicy.computeDualPaneSplit(
            availableWidthDp = 820f - 68f,
            posture = book,
            leadingInsetDp = 68f,
        )
        assertNotNull(split)
        assertTrue(split!!.avoidsHingeOcclusion)
        assertEquals(336f, split.leadingPaneDp, 0.01f)
        assertEquals(12f, split.hingeGapDp, 0.01f)
        assertEquals(404f, split.trailingPaneDp, 0.01f)
    }

    @Test
    fun tabletopPosture_classifiesHalfOpenedHorizontalHingeAndSplitsTopPreviewFromBottomDeck() {
        val hinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.HORIZONTAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 410f,
            sizeDp = 14f,
        )
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 760f, windowHeightDp = 834f, hinge = hinge)
        assertTrue(posture is DisplayPostureState.TabletopPosture)
        val tabletop = posture as DisplayPostureState.TabletopPosture
        assertEquals(410f, tabletop.hingeBoundsDp.topDp, 0.01f)
        assertEquals(14f, tabletop.hingeBoundsDp.heightDp, 0.01f)

        val split = FoldablePosturePolicy.computeTabletopSplit(availableHeightDp = 834f, posture = tabletop)
        assertNotNull(split)
        assertTrue(split!!.avoidsHingeOcclusion)
        assertEquals(410f, split.leadingPaneDp, 0.01f)
        assertEquals(14f, split.hingeGapDp, 0.01f)
        assertEquals(410f, split.trailingPaneDp, 0.01f)
    }

    @Test
    fun unfoldedTabletFlat_classifiesAsExpandedDualPane() {
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 1024f, windowHeightDp = 768f, hinge = null)
        assertTrue(posture is DisplayPostureState.ExpandedDualPane)

        val split = FoldablePosturePolicy.computeDualPaneSplit(availableWidthDp = 948f, posture = posture)
        assertNotNull(split)
        assertTrue(split!!.avoidsHingeOcclusion)
        assertTrue(split.leadingPaneDp >= FoldablePosturePolicy.MIN_BOOK_PANE_DP)
        assertTrue(split.trailingPaneDp >= FoldablePosturePolicy.MIN_BOOK_PANE_DP)
    }

    @Test
    fun fromAdaptiveLayout_mirrorsAllJetpackWindowManagerPostures() {
        val bookAdaptive = computeTownAdaptiveLayout(
            windowWidthDp = 820f,
            windowHeightDp = 740f,
            hinge = TownHingeSnapshot(
                orientation = TownHingeOrientation.VERTICAL,
                state = TownHingeState.HALF_OPENED,
                isSeparating = true,
                startDp = 404f,
                sizeDp = 12f,
            ),
        )
        assertTrue(FoldablePosturePolicy.fromAdaptiveLayout(bookAdaptive) is DisplayPostureState.BookPosture)

        val tabletopAdaptive = computeTownAdaptiveLayout(
            windowWidthDp = 760f,
            windowHeightDp = 834f,
            hinge = TownHingeSnapshot(
                orientation = TownHingeOrientation.HORIZONTAL,
                state = TownHingeState.HALF_OPENED,
                isSeparating = true,
                startDp = 410f,
                sizeDp = 14f,
            ),
        )
        assertTrue(FoldablePosturePolicy.fromAdaptiveLayout(tabletopAdaptive) is DisplayPostureState.TabletopPosture)

        val flatTablet = computeTownAdaptiveLayout(windowWidthDp = 960f, windowHeightDp = 720f)
        assertTrue(FoldablePosturePolicy.fromAdaptiveLayout(flatTablet) is DisplayPostureState.ExpandedDualPane)

        val flatHorizontalPhone = computeTownAdaptiveLayout(
            windowWidthDp = 390f,
            windowHeightDp = 844f,
            hinge = TownHingeSnapshot(
                orientation = TownHingeOrientation.HORIZONTAL,
                state = TownHingeState.FLAT,
                isSeparating = false,
                startDp = 410f,
                sizeDp = 0f,
            ),
        )
        assertEquals(DisplayPostureState.Normal, FoldablePosturePolicy.fromAdaptiveLayout(flatHorizontalPhone))
    }

    @Test
    fun expandedDualPane_usesConsistentMeasuredContentWidthAt660To727dpWindowWithNavRail() {
        // P2-4: At 700dp window width with a 68dp nav rail, measured local content width is 632dp (< 660dp).
        // computeDualPaneSplit MUST return null so WorkspaceScreen keeps full-screen file/diff navigation enabled.
        val posture = FoldablePosturePolicy.classify(windowWidthDp = 700f, windowHeightDp = 820f)
        assertTrue(posture is DisplayPostureState.ExpandedDualPane)
        assertNull(
            FoldablePosturePolicy.computeDualPaneSplit(
                availableWidthDp = 700f - 68f,
                posture = posture,
                leadingInsetDp = 68f,
                minPaneDp = 240f,
            ),
        )

        // Once measured local content width reaches 660dp+, dual-pane enables cleanly.
        val wideSplit = FoldablePosturePolicy.computeDualPaneSplit(
            availableWidthDp = 660f,
            posture = posture,
            leadingInsetDp = 68f,
            minPaneDp = 240f,
        )
        assertNotNull(wideSplit)
        assertTrue(wideSplit!!.avoidsHingeOcclusion)
    }

    @Test
    fun bookPosture_neverStraddlesPhysicalHingeWhenNavRailNarrowsLeftPane() {
        // P2-5: 820dp window, 68dp nav rail, vertical hinge at 300..312dp -> localLeft = 232dp (< 240dp minPaneDp).
        // Dual-pane MUST return null (NEVER an unaligned split crossing the crease!), and single-pane placement
        // MUST constrain content strictly to the wider hinge-free right side [244..752].
        val book = DisplayPostureState.BookPosture(
            hingeBoundsDp = HingeBoundsDp(leftDp = 300f, topDp = 0f, rightDp = 312f, bottomDp = 740f),
        )
        assertNull(
            FoldablePosturePolicy.computeDualPaneSplit(
                availableWidthDp = 820f - 68f,
                posture = book,
                leadingInsetDp = 68f,
                minPaneDp = 240f,
            ),
        )

        val singlePane = FoldablePosturePolicy.computeSinglePaneHingePlacement(
            availableWidthDp = 820f - 68f,
            posture = book,
            leadingInsetDp = 68f,
        )
        assertNotNull(singlePane)
        assertTrue(singlePane!!.avoidsHingeOcclusion)
        assertEquals(244f, singlePane.startPaddingDp, 0.01f)
        assertEquals(0f, singlePane.endPaddingDp, 0.01f)
        assertEquals(508f, singlePane.paneWidthDp, 0.01f)
    }

    @Test
    fun tabletopPosture_usesMeasuredLocalTopInsetAndFallsBackWhenEitherPaneTooSmall() {
        // P2-6: Hinge at window Y 400..412dp. With headers/banners pushing body container top to 152dp,
        // localTop = 248dp (>= 160) and localBottom = 648 - 260 = 388dp (>= 150) -> valid exact split.
        val tabletop = DisplayPostureState.TabletopPosture(
            hingeBoundsDp = HingeBoundsDp(leftDp = 0f, topDp = 400f, rightDp = 760f, bottomDp = 412f),
        )
        val aligned = FoldablePosturePolicy.computeTabletopSplit(
            availableHeightDp = 648f,
            posture = tabletop,
            topInsetDp = 152f,
        )
        assertNotNull(aligned)
        assertTrue(aligned!!.avoidsHingeOcclusion)
        assertEquals(248f, aligned.leadingPaneDp, 0.01f)
        assertEquals(12f, aligned.hingeGapDp, 0.01f)
        assertEquals(388f, aligned.trailingPaneDp, 0.01f)

        // Multiple error/version banners push topInsetDp to 260dp -> localTop = 140dp (< 160dp) -> fall back cleanly!
        assertNull(
            FoldablePosturePolicy.computeTabletopSplit(
                availableHeightDp = 540f,
                posture = tabletop,
                topInsetDp = 260f,
            ),
        )

        // Insufficient lower-pane height (availableHeightDp = 380dp -> localBottom = 120dp < 150dp) -> fall back cleanly!
        assertNull(
            FoldablePosturePolicy.computeTabletopSplit(
                availableHeightDp = 380f,
                posture = tabletop,
                topInsetDp = 152f,
            ),
        )
    }

    @Test
    fun hoistedDocsAndWorkspaceControllers_preserveUnsavedEditsAndSelectionAcrossPostureSwitches() {
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(dispatcher)

        // P1-7 (DocumentReaderScreen): Unsaved edits + scroll offset live in DocsController and survive re-parenting.
        val docs = DocsController(
            scope = testScope,
            isNativeCoreActive = { false },
            refreshScopes = {},
            showToast = { _, _ -> },
            strings = { "s" },
            gatewayProvider = {
                object : DocsGateway {
                    override val isActive: Boolean = false
                    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
                        ActionResponseDto(ok = false, code = "PREVIEW")
                }
            },
            ioDispatcher = dispatcher,
            mainDispatcher = dispatcher,
        )
        docs.updateEditorSession("doc_42") {
            it.copy(
                isEditing = true,
                editBaseline = "Original",
                editDraft = "Original + unsaved foldable edit",
                editorTab = "preview",
                readerScrollPx = 640,
                editorScrollPx = 320,
            )
        }
        val preservedDoc = docs.editorSessions.value["doc_42"]
        assertNotNull(preservedDoc)
        assertTrue(preservedDoc!!.isEditing)
        assertTrue(preservedDoc.isDirty)
        assertEquals("Original + unsaved foldable edit", preservedDoc.editDraft)
        assertEquals(640, preservedDoc.readerScrollPx)
        assertEquals(320, preservedDoc.editorScrollPx)

        // Workspace switch / sign-out clears hoisted editor sessions cleanly.
        docs.clearCaches()
        assertTrue(docs.editorSessions.value.isEmpty())

        // P1-7 (WorkspaceScreen): ensureWorkspacesLoaded keeps active file & search state across fold transitions
        // without issuing a redundant workspace.list reload.
        var workspaceListCalls = 0
        val fakeWorkspaceGateway = object : WorkspaceGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "workspace.list" -> {
                    workspaceListCalls += 1
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            WorkspaceListResponseDto(
                                workspaces = listOf(WorkspaceSummaryDto(id = "ws_1", name = "linger")),
                            ),
                        ),
                    )
                }
                else -> ActionResponseDto(ok = true)
            }
        }
        val workspace = WorkspaceController(
            scope = testScope,
            gateway = fakeWorkspaceGateway,
            ioDispatcher = dispatcher,
            mainDispatcher = dispatcher,
        )
        workspace.ensureWorkspacesLoaded()
        assertTrue(workspace.state.value.workspacesLoaded)
        assertEquals(1, workspaceListCalls)
        workspace.setFilesSearchOpen(true)
        workspace.openFile("README.md")
        assertEquals("README.md", workspace.state.value.activeFilePath)
        assertTrue(workspace.state.value.filesSearchOpen)

        // Simulated fold/unfold re-entry calls ensureWorkspacesLoaded again: MUST skip reload & preserve state!
        workspace.ensureWorkspacesLoaded()
        assertEquals(1, workspaceListCalls)
        assertEquals("README.md", workspace.state.value.activeFilePath)
        assertTrue(workspace.state.value.filesSearchOpen)
        assertFalse(workspace.state.value.loadingWorkspaces)
    }

    @Test
    fun d7_workspaceInitialCwdConsumedStrictlyOncePerNavigationEntryAcrossBreakpointChanges() {
        val dispatcher = Dispatchers.Unconfined
        val testScope = CoroutineScope(dispatcher)
        var listCalls = 0
        val gateway = object : WorkspaceGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "workspace.list" -> {
                    listCalls += 1
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            WorkspaceListResponseDto(
                                workspaces = listOf(
                                    WorkspaceSummaryDto(id = "ws_a", name = "Alpha", displayPath = "/repo/alpha"),
                                    WorkspaceSummaryDto(id = "ws_b", name = "Beta", displayPath = "/repo/beta"),
                                ),
                            ),
                        ),
                    )
                }
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = WorkspaceController(
            scope = testScope,
            gateway = gateway,
            ioDispatcher = dispatcher,
            mainDispatcher = dispatcher,
        )

        // 1. User opens Workspace from Terminal with initialCwd="/repo/alpha", entryToken=1.
        controller.ensureWorkspacesLoaded(initialCwd = "/repo/alpha", entryToken = 1L)
        assertEquals(1, listCalls)
        assertEquals("ws_a", controller.state.value.selectedWorkspaceId)

        // 2. User manually switches to Beta and opens a file + search.
        controller.selectWorkspace("ws_b")
        controller.openFile("src/Main.kt")
        controller.setFilesSearchOpen(true)
        assertEquals("ws_b", controller.state.value.selectedWorkspaceId)
        assertEquals("src/Main.kt", controller.state.value.activeFilePath)

        // 3. Crossing nav-rail / foldable breakpoint re-runs LaunchedEffect with SAME entryToken=1 & initialCwd="/repo/alpha":
        //    MUST NOT re-apply "/repo/alpha" or clobber ws_b / activeFilePath!
        controller.ensureWorkspacesLoaded(initialCwd = "/repo/alpha", entryToken = 1L)
        assertEquals(1, listCalls)
        assertEquals("ws_b", controller.state.value.selectedWorkspaceId)
        assertEquals("src/Main.kt", controller.state.value.activeFilePath)
        assertTrue(controller.state.value.filesSearchOpen)

        // 4. A fresh explicit navigation from Terminal (entryToken=2, initialCwd="/repo/alpha") applies cwd cleanly.
        controller.ensureWorkspacesLoaded(initialCwd = "/repo/alpha", entryToken = 2L)
        assertEquals(2, listCalls)
        assertEquals("ws_a", controller.state.value.selectedWorkspaceId)
    }

    @Test
    fun d10_preservesPhysicalHingeBelow220dpAndConstrainsNarrowBookLayoutsToWiderHingeFreeSide() {
        // Probe (a): 820dp window with 68dp nav rail and vertical hinge 210..222dp (< 220dp threshold).
        val asymHinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.VERTICAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 210f,
            sizeDp = 12f,
        )
        val asymAdaptive = computeTownAdaptiveLayout(windowWidthDp = 820f, windowHeightDp = 740f, hinge = asymHinge)
        assertEquals(TownFoldPosture.BOOK, asymAdaptive.posture)
        assertNotNull("Physical hinge < 220dp MUST NOT be discarded", asymAdaptive.fullWindowSplitStart)
        assertEquals(210f, asymAdaptive.fullWindowSplitStart!!.value, 0.01f)
        assertEquals(12f, asymAdaptive.fullWindowHingeGap.value, 0.01f)

        val asymPosture = FoldablePosturePolicy.fromAdaptiveLayout(asymAdaptive)
        assertTrue("Must remain BookPosture, never fall back to crease-crossing ExpandedDualPane", asymPosture is DisplayPostureState.BookPosture)
        assertNull(
            FoldablePosturePolicy.computeDualPaneSplit(
                availableWidthDp = 820f - 68f,
                posture = asymPosture,
                leadingInsetDp = 68f,
                minPaneDp = 240f,
            ),
        )
        val asymSingle = FoldablePosturePolicy.computeSinglePaneHingePlacement(
            availableWidthDp = 820f - 68f,
            posture = asymPosture,
            leadingInsetDp = 68f,
        )
        assertNotNull(asymSingle)
        assertTrue(asymSingle!!.avoidsHingeOcclusion)
        assertEquals(154f, asymSingle.startPaddingDp, 0.01f)
        assertEquals(0f, asymSingle.endPaddingDp, 0.01f)
        assertEquals(598f, asymSingle.paneWidthDp, 0.01f)

        // Probe (b): Narrow 480dp Book window with vertical hinge 230..240dp (230dp left, 240dp right).
        val narrowHinge = TownHingeSnapshot(
            orientation = TownHingeOrientation.VERTICAL,
            state = TownHingeState.HALF_OPENED,
            isSeparating = true,
            startDp = 230f,
            sizeDp = 10f,
        )
        val narrowAdaptive = computeTownAdaptiveLayout(windowWidthDp = 480f, windowHeightDp = 740f, hinge = narrowHinge)
        assertEquals(TownFoldPosture.BOOK, narrowAdaptive.posture)
        assertEquals(230f, narrowAdaptive.fullWindowSplitStart!!.value, 0.01f)

        val narrowPosture = FoldablePosturePolicy.fromAdaptiveLayout(narrowAdaptive)
        assertTrue(narrowPosture is DisplayPostureState.BookPosture)
        assertNull(
            FoldablePosturePolicy.computeDualPaneSplit(
                availableWidthDp = 480f,
                posture = narrowPosture,
                leadingInsetDp = 0f,
                minPaneDp = 240f,
            ),
        )
        val narrowSingle = FoldablePosturePolicy.computeSinglePaneHingePlacement(
            availableWidthDp = 480f,
            posture = narrowPosture,
            leadingInsetDp = 0f,
        )
        assertNotNull(narrowSingle)
        assertTrue(narrowSingle!!.avoidsHingeOcclusion)
        assertEquals(240f, narrowSingle.startPaddingDp, 0.01f)
        assertEquals(0f, narrowSingle.endPaddingDp, 0.01f)
        assertEquals(240f, narrowSingle.paneWidthDp, 0.01f)
    }

    @Test
    fun d7_r4_inFlightEnsureWorkspacesLoadedDeduplicatesSameEntryTokenAndSettlesReady() = runBlocking {
        val listCalls = AtomicInteger(0)
        val firstListStarted = CompletableDeferred<Unit>()
        val releaseFirstList = CompletableDeferred<Unit>()
        val gateway = object : WorkspaceGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "workspace.list" -> {
                    val callNum = listCalls.incrementAndGet()
                    if (callNum == 1) {
                        firstListStarted.complete(Unit)
                        runBlocking { releaseFirstList.await() }
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.encodeToJsonElement(
                                WorkspaceListResponseDto(
                                    workspaces = listOf(
                                        WorkspaceSummaryDto(id = "ws_a", name = "Alpha", displayPath = "/repo/alpha"),
                                    ),
                                ),
                            ),
                        )
                    } else {
                        ActionResponseDto(ok = false, code = "NOT_CONNECTED")
                    }
                }
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = WorkspaceController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            gateway = gateway,
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // 1. Start load for entryToken=1
        controller.ensureWorkspacesLoaded(initialCwd = "/repo/alpha", entryToken = 1L)
        firstListStarted.await()
        assertTrue(controller.state.value.loadingWorkspaces)
        assertFalse(controller.state.value.workspacesLoaded)

        // 2. Call ensureWorkspacesLoaded again with SAME entryToken=1 while first request is still in-flight!
        controller.ensureWorkspacesLoaded(initialCwd = "/repo/alpha", entryToken = 1L)
        assertEquals("In-flight ensureWorkspacesLoaded for same entryToken MUST be deduplicated", 1, listCalls.get())

        // 3. Release first load and verify controller settles cleanly to READY with ws_a!
        releaseFirstList.complete(Unit)
        var attempts = 0
        while (controller.state.value.loadingWorkspaces && attempts++ < 100) {
            Thread.sleep(10)
        }
        assertEquals(1, listCalls.get())
        assertEquals(WorkspaceAccessState.READY, controller.state.value.accessState)
        assertTrue(controller.state.value.workspacesLoaded)
        assertEquals("ws_a", controller.state.value.selectedWorkspaceId)
    }

    @Test
    fun p2_6_r5_newPositiveEntryTokenWithoutCwdAlwaysRefreshesWorkspaceList(): Unit = runBlocking {
        val listCalls = AtomicInteger(0)
        val firstListStarted = CompletableDeferred<Unit>()
        val releaseFirstList = CompletableDeferred<Unit>()
        var currentWorkspaces = listOf(
            WorkspaceSummaryDto(id = "ws_alpha", name = "Alpha", displayPath = "/repo/alpha"),
        )
        val gateway = object : WorkspaceGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto = when (type) {
                "workspace.list" -> {
                    val callNum = listCalls.incrementAndGet()
                    if (callNum == 1) {
                        firstListStarted.complete(Unit)
                        runBlocking { releaseFirstList.await() }
                    }
                    ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.encodeToJsonElement(
                            WorkspaceListResponseDto(workspaces = currentWorkspaces),
                        ),
                    )
                }
                else -> ActionResponseDto(ok = true)
            }
        }
        val controller = WorkspaceController(
            scope = CoroutineScope(Dispatchers.Unconfined),
            gateway = gateway,
            ioDispatcher = Dispatchers.Default,
            mainDispatcher = Dispatchers.Unconfined,
        )

        // 1. entryToken=1 called twice during in-flight + once after completion -> strictly 1 call (READY/ws_alpha)
        controller.ensureWorkspacesLoaded(initialCwd = null, entryToken = 1L)
        firstListStarted.await()
        controller.ensureWorkspacesLoaded(initialCwd = null, entryToken = 1L)
        assertEquals(1, listCalls.get())

        releaseFirstList.complete(Unit)
        var attempts = 0
        while (controller.state.value.loadingWorkspaces && attempts++ < 100) Thread.sleep(10)
        assertEquals(1, listCalls.get())
        assertEquals(WorkspaceAccessState.READY, controller.state.value.accessState)
        assertEquals("ws_alpha", controller.state.value.selectedWorkspaceId)

        // Same entryToken=1 after completion still deduplicates (0 extra calls)
        controller.ensureWorkspacesLoaded(initialCwd = null, entryToken = 1L)
        assertEquals(1, listCalls.get())

        // 2. Gateway changes to [ws_beta]; NEW positive entryToken=2 with initialCwd=null MUST refresh!
        currentWorkspaces = listOf(
            WorkspaceSummaryDto(id = "ws_beta", name = "Beta", displayPath = "/repo/beta"),
        )
        controller.ensureWorkspacesLoaded(initialCwd = null, entryToken = 2L)
        attempts = 0
        while (controller.state.value.loadingWorkspaces && attempts++ < 100) Thread.sleep(10)
        assertEquals("New positive entryToken=2 without cwd MUST trigger 2nd workspace.list", 2, listCalls.get())
        assertEquals(WorkspaceAccessState.READY, controller.state.value.accessState)
        assertEquals("ws_beta", controller.state.value.selectedWorkspaceId)

        // 3. Gateway returns [ws_gamma, ws_beta]; NEW entryToken=3 with initialCwd=null refreshes AND preserves ws_beta!
        currentWorkspaces = listOf(
            WorkspaceSummaryDto(id = "ws_gamma", name = "Gamma", displayPath = "/repo/gamma"),
            WorkspaceSummaryDto(id = "ws_beta", name = "Beta", displayPath = "/repo/beta"),
        )
        controller.ensureWorkspacesLoaded(initialCwd = null, entryToken = 3L)
        attempts = 0
        while (controller.state.value.loadingWorkspaces && attempts++ < 100) Thread.sleep(10)
        assertEquals(3, listCalls.get())
        assertEquals(2, controller.state.value.workspaces.size)
        assertEquals("Existing selection ws_beta MUST be preserved when still present", "ws_beta", controller.state.value.selectedWorkspaceId)
    }
}
