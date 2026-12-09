package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class WorkspaceModelsTest {

    @Test
    fun `workspace DTOs decode snake case payloads and resilient empty defaults`() {
        val list = CoreBridgeJson.decodeFromString(
            WorkspaceListResponseDto.serializer(),
            """
            {
              "demo": true,
              "workspaces": [
                {
                  "id": "ws_1",
                  "name": "linger",
                  "root_name": "linger",
                  "display_path": "~/code/linger",
                  "source": "herdr",
                  "is_git": true,
                  "branch": "feat/workspace",
                  "head_sha": "7f4c9a2e",
                  "head_subject": "feat(mobile): add workspace view",
                  "dirty_count": 3,
                  "ahead": 2,
                  "behind": 1
                }
              ]
            }
            """.trimIndent(),
        )
        assertTrue(list.demo)
        assertEquals(1, list.workspaces.size)
        assertEquals("ws_1", list.workspaces[0].id)
        assertEquals("~/code/linger", list.workspaces[0].displayPath)
        assertEquals(3, list.workspaces[0].dirtyCount)
        assertEquals(2, list.workspaces[0].ahead)
        assertEquals(1, list.workspaces[0].behind)

        val tree = CoreBridgeJson.decodeFromString(
            WorkspaceTreeResponseDto.serializer(),
            """
            {
              "workspace_id": "ws_1",
              "path": "mobile",
              "parent_path": "",
              "total_entries": 2,
              "truncated": true,
              "entries": [
                {"name": "corebridge", "path": "mobile/corebridge", "kind": "dir"},
                {"name": ".env", "path": "mobile/.env", "kind": "file", "size_bytes": 64, "restricted": true}
              ]
            }
            """.trimIndent(),
        )
        assertEquals("ws_1", tree.workspaceId)
        assertTrue(tree.truncated)
        assertTrue(tree.entries[0].isDir)
        assertFalse(tree.entries[1].isDir)
        assertTrue(tree.entries[1].restricted)
        assertEquals(64L, tree.entries[1].sizeBytes)

        val file = CoreBridgeJson.decodeFromString(
            WorkspaceFileResponseDto.serializer(),
            """
            {
              "workspace_id": "ws_1",
              "path": "README.md",
              "name": "README.md",
              "size_bytes": 512,
              "line_count": 12,
              "language": "markdown",
              "is_binary": false,
              "truncated": true,
              "content": "# Linger\n"
            }
            """.trimIndent(),
        )
        assertEquals("README.md", file.name)
        assertEquals("markdown", file.language)
        assertEquals(12, file.lineCount)
        assertTrue(file.truncated)

        val git = CoreBridgeJson.decodeFromString(
            WorkspaceGitResponseDto.serializer(),
            """
            {
              "workspace_id": "ws_1",
              "is_git": true,
              "branch": "main",
              "head_sha": "abc12345",
              "head_subject": "init",
              "ahead": 1,
              "behind": 0,
              "dirty_count": 1,
              "files": [
                {
                  "path": "docs/arch.md",
                  "orig_path": "docs/old.md",
                  "index_status": "R",
                  "worktree_status": ".",
                  "staged": true,
                  "untracked": false,
                  "additions": 10,
                  "deletions": 2
                }
              ],
              "commits": [
                {
                  "sha": "abc123450000",
                  "short_sha": "abc12345",
                  "subject": "init",
                  "author": "Alex",
                  "committed_at": "2026-12-09T10:00:00Z"
                }
              ],
              "diff_path": "docs/arch.md",
              "staged": true,
              "diff": "@@ -1 +1 @@\n-old\n+new\n",
              "diff_truncated": false
            }
            """.trimIndent(),
        )
        assertTrue(git.isGit)
        assertEquals("docs/old.md", git.files.single().origPath)
        assertEquals(10, git.files.single().additions)
        assertEquals("abc12345", git.commits.single().shortSha)
        assertTrue(git.staged)

        // Resilient empty objects
        assertTrue(CoreBridgeJson.decodeFromString(WorkspaceListResponseDto.serializer(), "{}").workspaces.isEmpty())
        assertTrue(CoreBridgeJson.decodeFromString(WorkspaceTreeResponseDto.serializer(), "{}").entries.isEmpty())
        assertEquals("", CoreBridgeJson.decodeFromString(WorkspaceFileResponseDto.serializer(), "{}").content)
        assertFalse(CoreBridgeJson.decodeFromString(WorkspaceGitResponseDto.serializer(), "{}").isGit)
    }

    @Test
    fun `breadcrumb navigation and workspace path helpers work across nested paths`() {
        val rootCrumbs = buildWorkspaceBreadcrumbs("linger", "")
        assertEquals(1, rootCrumbs.size)
        assertEquals(WorkspacePathCrumb("linger", "", isCurrent = true), rootCrumbs[0])

        val nested = buildWorkspaceBreadcrumbs("linger", "mobile/android/app")
        assertEquals(
            listOf(
                WorkspacePathCrumb("linger", "", isCurrent = false),
                WorkspacePathCrumb("mobile", "mobile", isCurrent = false),
                WorkspacePathCrumb("android", "mobile/android", isCurrent = false),
                WorkspacePathCrumb("app", "mobile/android/app", isCurrent = true),
            ),
            nested,
        )

        // Normalizes Windows slashes and leading/trailing separators
        assertEquals("mobile/corebridge", normalizeWorkspacePath("\\mobile\\corebridge/"))
        assertEquals("", normalizeWorkspacePath("/"))
        assertEquals("mobile/android", workspaceParentPath("mobile/android/app"))
        assertEquals("mobile", workspaceParentPath("mobile/android"))
        assertEquals("", workspaceParentPath("mobile"))
        assertEquals("", workspaceParentPath(""))
        assertEquals("WorkspaceScreen.kt", workspaceFileBasename("mobile/android/WorkspaceScreen.kt"))

        // CWD matching prefers longest specific workspace match
        val workspaces = listOf(
            WorkspaceSummaryDto(id = "ws_root", name = "code", rootName = "code", displayPath = "~/code"),
            WorkspaceSummaryDto(id = "ws_linger", name = "linger", rootName = "linger", displayPath = "~/code/linger"),
            WorkspaceSummaryDto(id = "ws_kit", name = "design-kit", rootName = "design-kit", displayPath = "~/code/design-kit"),
        )
        assertEquals("ws_linger", matchWorkspaceByPath(workspaces, "/Users/alex/code/linger/mobile"))
        assertEquals("ws_kit", matchWorkspaceByPath(workspaces, "C:\\Users\\alex\\code\\design-kit"))
        assertNull(matchWorkspaceByPath(workspaces, "/tmp/unrelated"))
    }

    @Test
    fun `classifyGitFile maps M A D question R and combined statuses`() {
        assertEquals(
            GitFileClassification("?", WorkspaceGitTone.INFO),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "new.md", indexStatus = "?", worktreeStatus = "?", untracked = true)),
        )
        assertEquals(
            GitFileClassification("A", WorkspaceGitTone.SUCCESS),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "added.kt", indexStatus = "A", worktreeStatus = ".", staged = true)),
        )
        assertEquals(
            GitFileClassification("D", WorkspaceGitTone.DANGER),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "old.txt", indexStatus = "D", worktreeStatus = ".", staged = true)),
        )
        assertEquals(
            GitFileClassification("R", WorkspaceGitTone.BRAND),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "b.md", origPath = "a.md", indexStatus = "R", worktreeStatus = ".", staged = true)),
        )
        assertEquals(
            GitFileClassification("M", WorkspaceGitTone.WARNING),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "main.go", indexStatus = ".", worktreeStatus = "M", staged = false)),
        )
        assertEquals(
            GitFileClassification("AM", WorkspaceGitTone.SUCCESS),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "both.go", indexStatus = "A", worktreeStatus = "M", staged = true)),
        )
        assertEquals(
            GitFileClassification("M", WorkspaceGitTone.WARNING),
            classifyGitFile(WorkspaceGitFileChangeDto(path = "fallback.go")),
        )

        // Stage filtering handles staged-only, unstaged-only, and dual-modified files cleanly
        val mixed = listOf(
            WorkspaceGitFileChangeDto(path = "unstaged.go", indexStatus = ".", worktreeStatus = "M", staged = false),
            WorkspaceGitFileChangeDto(path = "staged.kt", indexStatus = "A", worktreeStatus = ".", staged = true),
            WorkspaceGitFileChangeDto(path = "both.go", indexStatus = "M", worktreeStatus = "M", staged = true),
            WorkspaceGitFileChangeDto(path = "untracked.md", indexStatus = "?", worktreeStatus = "?", untracked = true),
        )
        assertEquals(
            listOf("unstaged.go", "both.go", "untracked.md"),
            filterGitFilesByStage(mixed, staged = false).map { it.path },
        )
        assertEquals(
            listOf("staged.kt", "both.go"),
            filterGitFilesByStage(mixed, staged = true).map { it.path },
        )
    }

    @Test
    fun `diffLineKind and groupDiffLines classify headers hunks additions deletions and context`() {
        assertEquals(DiffLineKind.HEADER, diffLineKind("diff --git a/a.go b/a.go"))
        assertEquals(DiffLineKind.HEADER, diffLineKind("index 1234..5678 100644"))
        assertEquals(DiffLineKind.HEADER, diffLineKind("--- a/a.go"))
        assertEquals(DiffLineKind.HEADER, diffLineKind("+++ b/a.go"))
        assertEquals(DiffLineKind.HEADER, diffLineKind("rename from old.md"))
        assertEquals(DiffLineKind.HEADER, diffLineKind("rename to new.md"))
        assertEquals(DiffLineKind.HUNK, diffLineKind("@@ -10,4 +10,6 @@ func main()"))
        assertEquals(DiffLineKind.ADDITION, diffLineKind("+added line"))
        assertEquals(DiffLineKind.DELETION, diffLineKind("-removed line"))
        assertEquals(DiffLineKind.CONTEXT, diffLineKind(" unchanged line"))

        val sampleDiff = """
            diff --git a/a.go b/a.go
            --- a/a.go
            +++ b/a.go
            @@ -1,3 +1,4 @@
             package main
            -old1
            -old2
            +new1
            +new2
             end
        """.trimIndent()

        val chunks = groupDiffLines(sampleDiff)
        assertEquals(
            listOf(
                DiffLineKind.HEADER,
                DiffLineKind.HUNK,
                DiffLineKind.CONTEXT,
                DiffLineKind.DELETION,
                DiffLineKind.ADDITION,
                DiffLineKind.CONTEXT,
            ),
            chunks.map { it.kind },
        )
        assertEquals("-old1\n-old2", chunks[3].text)
        assertEquals("+new1\n+new2", chunks[4].text)
        assertTrue(groupDiffLines("   \n ").isEmpty())
    }

    @Test
    fun `markdown detection, line filter, byte formatting, and relative dates behave accurately`() {
        assertTrue(isMarkdownWorkspaceFile("docs/README.md"))
        assertTrue(isMarkdownWorkspaceFile("notes.MDX"))
        assertTrue(isMarkdownWorkspaceFile("guide", language = "markdown"))
        assertFalse(isMarkdownWorkspaceFile("main.go", language = "go"))

        val lines = filterWorkspaceFileLines("alpha\nBeta line\ngamma\nBETA two\n", "beta")
        assertEquals(
            listOf(
                WorkspaceNumberedLine(2, "Beta line"),
                WorkspaceNumberedLine(4, "BETA two"),
            ),
            lines,
        )
        assertEquals(4, filterWorkspaceFileLines("a\nb\nc\nd\n", "").size)

        assertEquals("512 B", formatWorkspaceByteSize(512))
        assertEquals("2.0 KB", formatWorkspaceByteSize(2048))
        assertEquals("1.5 MB", formatWorkspaceByteSize(1572864))

        val now = Instant.parse("2026-12-09T12:00:00Z").epochSecond
        assertEquals(WorkspaceRelativeTime.JustNow, parseWorkspaceRelativeTime("2026-12-09T11:59:30Z", now))
        assertEquals(WorkspaceRelativeTime.Minutes(15), parseWorkspaceRelativeTime("2026-12-09T11:45:00Z", now))
        assertEquals(WorkspaceRelativeTime.Hours(3), parseWorkspaceRelativeTime("2026-12-09T09:00:00Z", now))
        assertEquals(WorkspaceRelativeTime.Days(4), parseWorkspaceRelativeTime("2026-12-05T12:00:00Z", now))
        assertEquals(
            WorkspaceRelativeTime.DateLabel("2026-11-01"),
            parseWorkspaceRelativeTime("2026-11-01T12:00:00Z", now),
        )
        assertEquals(WorkspaceRelativeTime.Empty, parseWorkspaceRelativeTime("  ", now))
    }

    @Test
    fun `WorkspaceController drives workspace selection, files, reader, git diffs, and back stack`() {
        val dispatched = mutableListOf<Pair<String, JsonObject?>>()
        val fakeGateway = object : WorkspaceGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                val obj = payload as? JsonObject
                dispatched += type to obj
                return when (type) {
                    "workspace.list" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """
                            {
                              "demo": false,
                              "workspaces": [
                                {"id":"ws_linger","name":"linger","root_name":"linger","display_path":"~/code/linger","is_git":true,"branch":"main","dirty_count":2},
                                {"id":"ws_kit","name":"design-kit","root_name":"design-kit","display_path":"~/code/design-kit","is_git":true,"branch":"main","dirty_count":0}
                              ]
                            }
                            """.trimIndent(),
                        ),
                    )
                    "workspace.tree" -> {
                        val wsId = obj?.get("workspace_id")?.jsonPrimitive?.content.orEmpty()
                        val path = obj?.get("path")?.jsonPrimitive?.content.orEmpty()
                        val entriesJson = when {
                            wsId == "ws_kit" -> """[{"name":"README.md","path":"README.md","kind":"file","size_bytes":120}]"""
                            path == "mobile" -> """[{"name":"main.go","path":"mobile/main.go","kind":"file","size_bytes":240}]"""
                            else -> """[{"name":"mobile","path":"mobile","kind":"dir"},{"name":"README.md","path":"README.md","kind":"file","size_bytes":500},{"name":".env","path":".env","kind":"file","size_bytes":32,"restricted":true}]"""
                        }
                        val parent = workspaceParentPath(path)
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """{"workspace_id":"$wsId","path":"$path","parent_path":"$parent","entries":$entriesJson,"total_entries":1}""",
                            ),
                        )
                    }
                    "workspace.file" -> {
                        val wsId = obj?.get("workspace_id")?.jsonPrimitive?.content.orEmpty()
                        val path = obj?.get("path")?.jsonPrimitive?.content.orEmpty()
                        if (path == ".env") {
                            ActionResponseDto(ok = false, code = "SENSITIVE_FILE_BLOCKED", message = "blocked")
                        } else {
                            val lang = if (path.endsWith(".md")) "markdown" else "go"
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"workspace_id":"$wsId","path":"$path","name":"${workspaceFileBasename(path)}","size_bytes":64,"line_count":2,"language":"$lang","content":"# Hello\nworld\n"}""",
                                ),
                            )
                        }
                    }
                    "workspace.git" -> {
                        val wsId = obj?.get("workspace_id")?.jsonPrimitive?.content.orEmpty()
                        val diffPath = obj?.get("diff_path")?.jsonPrimitive?.content.orEmpty()
                        val staged = obj?.get("staged")?.jsonPrimitive?.booleanOrNull == true
                        val diffText = if (staged) "+staged line\n" else "+working line\n"
                        ActionResponseDto(
                            ok = true,
                            data = CoreBridgeJson.parseToJsonElement(
                                """
                                {
                                  "workspace_id":"$wsId",
                                  "is_git":true,
                                  "branch":"main",
                                  "head_sha":"abc12345",
                                  "dirty_count":2,
                                  "files":[
                                    {"path":"mobile/main.go","index_status":".","worktree_status":"M","staged":false},
                                    {"path":"README.md","index_status":"A","worktree_status":".","staged":true}
                                  ],
                                  "commits":[
                                    {"sha":"abc12345","short_sha":"abc12345","subject":"Initial","author":"Alex","committed_at":"2026-12-09T10:00:00Z"}
                                  ],
                                  "diff_path":"$diffPath",
                                  "staged":$staged,
                                  "diff":"$diffText"
                                }
                                """.trimIndent(),
                            ),
                        )
                    }
                    else -> ActionResponseDto(ok = false, code = "UNKNOWN_ACTION")
                }
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = WorkspaceController(
                scope = scope,
                gateway = fakeGateway,
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )

            // Focus by initialCwd selects ws_kit directly
            controller.loadWorkspaces(initialCwd = "/Users/alex/code/design-kit")
            assertEquals(WorkspaceAccessState.READY, controller.state.value.accessState)
            assertEquals("ws_kit", controller.state.value.selectedWorkspaceId)
            assertEquals("README.md", controller.state.value.treeData?.entries?.single()?.name)

            // Switch to ws_linger
            controller.selectWorkspace("ws_linger")
            assertEquals("ws_linger", controller.state.value.selectedWorkspaceId)
            assertEquals(3, controller.state.value.treeData?.entries?.size)

            // Tapping restricted .env sets inline notice and does NOT dispatch workspace.file
            val fileCallsBefore = dispatched.count { it.first == "workspace.file" }
            controller.onEntryClicked(WorkspaceTreeEntryDto(name = ".env", path = ".env", kind = "file", restricted = true))
            assertEquals(".env", controller.state.value.restrictedNoticeName)
            assertEquals(fileCallsBefore, dispatched.count { it.first == "workspace.file" })
            controller.dismissRestrictedNotice()
            assertNull(controller.state.value.restrictedNoticeName)

            // Drill into mobile/ directory, open main.go (disables Markdown preview), then step back hierarchically
            controller.onEntryClicked(WorkspaceTreeEntryDto(name = "mobile", path = "mobile", kind = "dir"))
            assertEquals("mobile", controller.state.value.treePath)
            assertEquals("main.go", controller.state.value.treeData?.entries?.single()?.name)

            controller.onEntryClicked(WorkspaceTreeEntryDto(name = "main.go", path = "mobile/main.go", kind = "file"))
            assertEquals("mobile/main.go", controller.state.value.activeFilePath)
            assertFalse(controller.state.value.fileRenderMarkdown)
            assertNotNull(controller.state.value.fileData)

            // Back #1 closes file reader
            assertTrue(controller.handleBackPress())
            assertNull(controller.state.value.activeFilePath)
            assertEquals("mobile", controller.state.value.treePath)

            // Back #2 navigates up to root
            assertTrue(controller.handleBackPress())
            assertEquals("", controller.state.value.treePath)

            // Back #3 at root returns false so host router pops route
            assertFalse(controller.handleBackPress())

            // Open Markdown file enables Markdown preview by default
            controller.openFile("README.md")
            assertTrue(controller.state.value.fileRenderMarkdown)
            controller.setFileRenderMarkdown(false)
            assertFalse(controller.state.value.fileRenderMarkdown)
            controller.closeFile()

            // Git segment & diff viewer flow
            controller.selectSegment(WorkspaceSegment.GIT)
            controller.setGitStaged(true)
            assertTrue(controller.state.value.gitStaged)

            controller.openDiff("README.md", staged = true)
            assertTrue(controller.state.value.activeDiffOpen)
            assertEquals("+staged line\n", controller.state.value.diffData?.diff)

            controller.setActiveDiffStaged(false)
            assertFalse(controller.state.value.activeDiffStaged)
            assertEquals("+working line\n", controller.state.value.diffData?.diff)

            // Back closes diff viewer
            assertTrue(controller.handleBackPress())
            assertFalse(controller.state.value.activeDiffOpen)
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun `WorkspaceController maps access errors cleanly without prose matching`() {
        val cases = listOf(
            "NOT_CONNECTED" to WorkspaceAccessState.NOT_CONNECTED,
            "COMPANION_REQUIRED" to WorkspaceAccessState.COMPANION_REQUIRED,
            "WORKSPACE_UNAVAILABLE" to WorkspaceAccessState.UNAVAILABLE,
            "NATIVE_UNAVAILABLE" to WorkspaceAccessState.UNAVAILABLE,
        )
        for ((code, expected) in cases) {
            val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
            try {
                val gw = object : WorkspaceGateway {
                    override val isActive: Boolean = true
                    override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto =
                        ActionResponseDto(ok = false, code = code, message = "irrelevant text")
                }
                val controller = WorkspaceController(
                    scope = scope,
                    gateway = gw,
                    ioDispatcher = Dispatchers.Unconfined,
                    mainDispatcher = Dispatchers.Unconfined,
                )
                controller.loadWorkspaces()
                assertEquals(expected, controller.state.value.accessState)
                assertNull(controller.state.value.workspacesError)
            } finally {
                scope.cancel()
            }
        }

        // PreviewWorkspaceGateway cleanly yields UNAVAILABLE without crashing
        val previewScope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val previewController = WorkspaceController(
                scope = previewScope,
                gateway = PreviewWorkspaceGateway,
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )
            previewController.loadWorkspaces()
            assertEquals(WorkspaceAccessState.UNAVAILABLE, previewController.state.value.accessState)
        } finally {
            previewScope.cancel()
        }
    }
}
