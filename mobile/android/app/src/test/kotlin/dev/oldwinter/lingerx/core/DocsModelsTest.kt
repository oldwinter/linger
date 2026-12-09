package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class DocsModelsTest {

    @Test
    fun `tree navigation filters levels, falls back when empty, and manages breadcrumbs`() {
        val docRoot = DocItemDto(id = "doc_root", title = "README.md", format = "markdown")
        val docNested = DocItemDto(id = "doc_eng", title = "Arch.md", format = "markdown")
        val docDeep = DocItemDto(id = "doc_deep", title = "Notes.md", format = "markdown")

        val foldB = DocTreeNodeDto(id = "fold_b", nodeKind = "folder", sortKey = "02", name = "Design")
        val foldA = DocTreeNodeDto(id = "fold_a", nodeKind = "folder", sortKey = "01", name = "Engineering")
        val foldSub = DocTreeNodeDto(id = "fold_sub", nodeKind = "folder", parentId = "fold_a", sortKey = "01", name = "Mobile")

        val nodes = listOf(
            foldB,
            foldA,
            foldSub,
            DocTreeNodeDto(id = "n_root", nodeKind = "document", documentId = docRoot.id, document = docRoot),
            DocTreeNodeDto(id = "n_eng", nodeKind = "document", parentId = "fold_a", documentId = docNested.id, document = docNested),
            DocTreeNodeDto(id = "n_deep", nodeKind = "document", parentId = "fold_sub", documentId = docDeep.id, document = docDeep),
        )

        val rootLevel = DocsTreeNavigator.visibleLevel(nodes, emptyList(), currentFolderId = null)
        assertEquals(listOf("fold_a", "fold_b"), rootLevel.folders.map { it.id })
        assertEquals(listOf("doc_root"), rootLevel.documents.map { it.id })

        var trail = DocsTreeNavigator.pushFolder(emptyList(), foldA)
        assertEquals(listOf(DocFolderCrumb("fold_a", "Engineering")), trail)

        val engLevel = DocsTreeNavigator.visibleLevel(nodes, emptyList(), currentFolderId = trail.last().id)
        assertEquals(listOf("fold_sub"), engLevel.folders.map { it.id })
        assertEquals(listOf("doc_eng"), engLevel.documents.map { it.id })

        trail = DocsTreeNavigator.pushFolder(trail, foldSub)
        assertEquals(listOf("fold_a", "fold_sub"), trail.map { it.id })

        val deepLevel = DocsTreeNavigator.visibleLevel(nodes, emptyList(), currentFolderId = trail.last().id)
        assertTrue(deepLevel.folders.isEmpty())
        assertEquals(listOf("doc_deep"), deepLevel.documents.map { it.id })

        // Pushing an existing ancestor truncates instead of duplicating.
        assertEquals(listOf("fold_a"), DocsTreeNavigator.pushFolder(trail, foldA).map { it.id })

        // Popping returns parent folder, navigateToCrumb(-1) returns root.
        assertEquals(listOf("fold_a"), DocsTreeNavigator.popFolder(trail).map { it.id })
        assertEquals(listOf("fold_a"), DocsTreeNavigator.navigateToCrumb(trail, 0).map { it.id })
        assertTrue(DocsTreeNavigator.navigateToCrumb(trail, -1).isEmpty())

        // Reconciling trims vanished subfolders and refreshes renamed folders.
        val updatedNodes = listOf(foldA.copy(name = "Eng Core"))
        assertEquals(
            listOf(DocFolderCrumb("fold_a", "Eng Core")),
            DocsTreeNavigator.reconcileTrail(trail, updatedNodes),
        )

        // Flat fallback applies only at root when tree nodes are empty.
        val fallback = listOf(docRoot)
        assertEquals(
            listOf("doc_root"),
            DocsTreeNavigator.visibleLevel(emptyList(), fallback, currentFolderId = null).documents.map { it.id },
        )
        assertTrue(
            DocsTreeNavigator.visibleLevel(emptyList(), fallback, currentFolderId = "fold_a").isEmpty,
        )
    }

    @Test
    fun `media type classifier handles markdown, code, image, html, and binary`() {
        // Explicit server kind wins.
        assertEquals(DocMediaKind.IMAGE, DocContentClassifier.classify(serverKind = "image", filename = "unknown"))
        assertEquals(DocMediaKind.HTML, DocContentClassifier.classify(serverKind = "html", filename = "unknown"))
        assertEquals(DocMediaKind.CODE, DocContentClassifier.classify(serverKind = "code", filename = "unknown"))
        assertEquals(DocMediaKind.MARKDOWN, DocContentClassifier.classify(serverKind = "markdown", filename = "unknown"))
        assertEquals(DocMediaKind.BINARY, DocContentClassifier.classify(serverKind = "binary", filename = "notes.md"))

        // Inference when server kind is absent.
        assertEquals(DocMediaKind.MARKDOWN, DocContentClassifier.classify(filename = "Architecture.md"))
        assertEquals(DocMediaKind.MARKDOWN, DocContentClassifier.classify(mimeType = "text/markdown; charset=utf-8"))
        assertEquals(DocMediaKind.MARKDOWN, DocContentClassifier.classify(representationFormat = "markdown"))

        assertEquals(DocMediaKind.CODE, DocContentClassifier.classify(filename = "main.go", mimeType = "text/plain"))
        assertEquals(DocMediaKind.CODE, DocContentClassifier.classify(filename = "App.kt"))
        assertEquals(DocMediaKind.CODE, DocContentClassifier.classify(mimeType = "application/json"))
        // SVG must classify as CODE, not raster IMAGE (BitmapFactory cannot decode SVG).
        assertEquals(DocMediaKind.CODE, DocContentClassifier.classify(mimeType = "image/svg+xml", filename = "icon.svg"))

        assertEquals(DocMediaKind.IMAGE, DocContentClassifier.classify(mimeType = "image/png", filename = "photo.png"))
        assertEquals(DocMediaKind.IMAGE, DocContentClassifier.classify(filename = "capture.WEBP"))

        assertEquals(DocMediaKind.HTML, DocContentClassifier.classify(mimeType = "text/html; charset=utf-8", filename = "report.html"))
        assertEquals(DocMediaKind.HTML, DocContentClassifier.classify(format = "html", filename = "preview"))

        assertEquals(DocMediaKind.BINARY, DocContentClassifier.classify(mimeType = "application/pdf", filename = "spec.pdf"))
        assertEquals(DocMediaKind.BINARY, DocContentClassifier.classify(mimeType = "application/octet-stream", filename = "dump.bin"))

        assertEquals("Kotlin", DocContentClassifier.codeLanguageLabel("DocsModels.kt", ""))
        assertEquals("Go", DocContentClassifier.codeLanguageLabel("docs_actions.go", "code"))
        assertEquals("Spec.md", DocContentClassifier.exportFilename("Spec", null, DocMediaKind.MARKDOWN, "d1"))
        assertEquals("diagram.png", DocContentClassifier.exportFilename("My Diagram", "diagram.png", DocMediaKind.IMAGE, "d2"))
    }

    @Test
    fun `docs DTOs decode snake case payloads and resilient defaults`() {
        val tree = CoreBridgeJson.decodeFromString(
            DocsTreeResponseDto.serializer(),
            """
            {
              "view": "my",
              "fallback_used": false,
              "nodes": [
                {"id": "fold_1", "node_kind": "folder", "sort_key": "01", "name": "Engineering"},
                {
                  "id": "place_1",
                  "node_kind": "document",
                  "parent_id": "fold_1",
                  "document_id": "doc_1",
                  "document": {
                    "id": "doc_1",
                    "tenant_id": "ten_1",
                    "title": "Architecture.md",
                    "format": "markdown",
                    "representation_format": "markdown",
                    "status": "active",
                    "can_edit_native_content": true,
                    "updated_at": "2026-12-09T10:00:00Z"
                  }
                }
              ],
              "documents": []
            }
            """.trimIndent(),
        )
        assertEquals("my", tree.view)
        assertEquals(2, tree.nodes.size)
        assertTrue(tree.nodes[0].isFolder)
        assertEquals("fold_1", tree.nodes[1].parentId)
        assertEquals("Architecture.md", tree.nodes[1].document?.title)
        assertTrue(tree.nodes[1].document?.canEditNativeContent == true)

        val detail = CoreBridgeJson.decodeFromString(
            DocDetailDto.serializer(),
            """
            {
              "doc_id": "doc_1",
              "document": {"id": "doc_1", "title": "Architecture.md", "format": "markdown"},
              "content": {
                "kind": "markdown",
                "mime": "text/markdown",
                "text": "# Architecture",
                "local_path": "/cache/linger-core/media/doc_abc.md",
                "size_bytes": 14,
                "version_id": "dv_1",
                "filename": "Architecture.md"
              },
              "versions": [
                {"id": "dv_1", "document_id": "doc_1", "version_number": 2, "filename": "Architecture.md", "media_type": "text/markdown", "size_bytes": 14, "source": "editor"}
              ],
              "history": [
                {"id": "dh_1", "document_id": "doc_1", "persisted_seq": 5, "trigger": "checkpoint", "created_by": {"actor_id": "act_1", "display_name": "Alex"}}
              ],
              "comments": [
                {
                  "id": "dct_1",
                  "document_id": "doc_1",
                  "resolved": false,
                  "comments": [{"id": "dc_1", "body": "Looks good", "author": {"id": "act_1", "display_name": "Alex"}}]
                }
              ],
              "errors": {"history": "partial timeout"},
              "unknown_future_field": true
            }
            """.trimIndent(),
        )
        assertEquals("doc_1", detail.docId)
        assertEquals("# Architecture", detail.content?.text)
        assertEquals("/cache/linger-core/media/doc_abc.md", detail.content?.localPath)
        assertEquals(2, detail.versions.single().versionNumber)
        assertEquals(5L, detail.history.single().persistedSeq)
        assertEquals("Alex", detail.history.single().createdBy.displayName)
        assertEquals("Looks good", detail.comments.single().comments.single().body)
        assertTrue(detail.errors.hasAny)
        assertEquals("partial timeout", detail.errors.history)

        val emptyDetail = CoreBridgeJson.decodeFromString(DocDetailDto.serializer(), "{}")
        assertEquals("", emptyDetail.docId)
        assertNull(emptyDetail.document)
        assertFalse(emptyDetail.errors.hasAny)

        val preview = CoreBridgeJson.decodeFromString(
            DocPreviewSessionDto.serializer(),
            """{"version_id":"dv_3","preview_url":"https://hub.example.com/v0/document-previews/t/index.html","html":"<h1>Hi</h1>"}""",
        )
        assertEquals("dv_3", preview.versionId)
        assertEquals("<h1>Hi</h1>", preview.html)
    }

    @Test
    fun `docs controller dispatches tree, reader, version, comment, rename, and delete actions`() {
        val dispatched = mutableListOf<Pair<String, JsonObject?>>()
        val fakeGateway = object : DocsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                val obj = payload as? JsonObject
                dispatched += type to obj
                val jsonText = when (type) {
                    "docs.tree" -> """{"view":"my","nodes":[{"id":"fold_1","node_kind":"folder","name":"Specs"},{"id":"n_1","node_kind":"document","parent_id":"fold_1","document_id":"doc_1","document":{"id":"doc_1","title":"Plan.md","format":"markdown"}}],"documents":[]}"""
                    "docs.get" -> """{"doc_id":"doc_1","document":{"id":"doc_1","title":"Plan.md","format":"markdown"},"content":{"kind":"markdown","mime":"text/markdown","text":"# Latest","version_id":"dv_2","filename":"Plan.md"},"versions":[{"id":"dv_2","version_number":2,"filename":"Plan.md"},{"id":"dv_1","version_number":1,"filename":"Plan.md"}],"history":[{"id":"dh_1","persisted_seq":3,"trigger":"checkpoint"}],"comments":[]}"""
                    "docs.versionContent" -> """{"version_id":"dv_1","content":{"kind":"markdown","mime":"text/markdown","text":"# Draft v1","version_id":"dv_1","filename":"Plan.md"}}"""
                    "docs.comments.create" -> """{"thread":{"id":"dct_1","document_id":"doc_1","resolved":false,"comments":[{"id":"dc_1","body":"Ship it","author":{"id":"act_1","display_name":"Alex"}}]}}"""
                    "docs.comments.reply" -> """{"thread_id":"dct_1","comment":{"id":"dc_2","body":"Done","author":{"id":"act_1","display_name":"Alex"}}}"""
                    "docs.comments.setResolved" -> """{"thread":{"id":"dct_1","document_id":"doc_1","resolved":true,"comments":[{"id":"dc_1","body":"Ship it"},{"id":"dc_2","body":"Done"}]}}"""
                    "docs.update" -> """{"document":{"id":"doc_1","title":"Plan Final.md","format":"markdown"}}"""
                    "docs.delete" -> """{"deleted":true,"doc_id":"doc_1"}"""
                    else -> "{}"
                }
                return ActionResponseDto(
                    ok = true,
                    data = CoreBridgeJson.parseToJsonElement(jsonText),
                )
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = DocsController(
                scope = scope,
                isNativeCoreActive = { true },
                refreshScopes = {},
                showToast = { _, _ -> },
                strings = { "msg" },
                gatewayProvider = { fakeGateway },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )

            controller.loadTree(DocsTreeView.MY, force = true)
            val tree = controller.treeState.value.activeTree()
            assertNotNull(tree)
            assertEquals(2, tree?.nodes?.size)

            controller.loadDocument("doc_1", "Plan.md")
            assertEquals("# Latest", controller.readerState.value.effectiveContent?.text)
            assertEquals(DocMediaKind.MARKDOWN, controller.readerState.value.mediaKind)

            val older = controller.readerState.value.detail!!.versions.last()
            controller.loadVersionContent(older)
            assertEquals("# Draft v1", controller.readerState.value.effectiveContent?.text)
            assertEquals("dv_1", controller.readerState.value.viewingVersion?.id)

            controller.showLatestContent()
            assertEquals("# Latest", controller.readerState.value.effectiveContent?.text)
            assertNull(controller.readerState.value.viewingVersion)

            controller.createCommentThread("doc_1", "Ship it")
            assertEquals(1, controller.readerState.value.detail?.comments?.size)

            controller.replyCommentThread("dct_1", "Done")
            assertEquals(2, controller.readerState.value.detail?.comments?.single()?.comments?.size)

            controller.setCommentThreadResolved("dct_1", true)
            assertTrue(controller.readerState.value.detail?.comments?.single()?.resolved == true)

            controller.renameDocument("doc_1", "Plan Final.md")
            assertEquals("Plan Final.md", controller.readerState.value.title)

            var deletedCalled = false
            controller.deleteDocument("doc_1") { deletedCalled = true }
            assertTrue(deletedCalled)
            assertEquals("", controller.readerState.value.docId)
            assertEquals("doc_1", dispatched.last().second?.get("doc_id")?.jsonPrimitive?.content)
        } finally {
            scope.cancel()
        }
    }
}
