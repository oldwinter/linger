package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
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

    @Test
    fun `doc edit support gates markdown and code ordinary files and blocks blocknote, history, and truncated content`() {
        val mdDetail = DocDetailDto(
            docId = "doc_1",
            document = DocItemDto(
                id = "doc_1",
                title = "Notes.md",
                format = "md",
                representationFormat = "md",
                currentVersionId = "dv_2",
            ),
            content = DocContentDto(kind = "markdown", mime = "text/markdown", text = "# Notes", versionId = "dv_2"),
            versions = listOf(DocVersionDto(id = "dv_2", versionNumber = 2, filename = "Notes.md")),
        )
        assertTrue(DocEditSupport.canEditOnMobile(mdDetail, viewingVersion = null, mediaKind = DocMediaKind.MARKDOWN))
        assertFalse(DocEditSupport.isNativeCollaborativeOnly(mdDetail))
        assertEquals("dv_2", mdDetail.effectiveCurrentVersionId())

        // Code files with a version ID are also editable.
        val codeDetail = mdDetail.copy(
            document = DocItemDto(id = "doc_2", title = "main.go", format = "file", representationFormat = "file"),
            content = DocContentDto(kind = "code", mime = "text/plain", text = "package main", versionId = "dv_code_1"),
            versions = listOf(DocVersionDto(id = "dv_code_1", versionNumber = 1, filename = "main.go")),
        )
        assertTrue(DocEditSupport.canEditOnMobile(codeDetail, viewingVersion = null, mediaKind = DocMediaKind.CODE))
        assertEquals("dv_code_1", codeDetail.effectiveCurrentVersionId())

        // Viewing an older version disables inline editing.
        assertFalse(
            DocEditSupport.canEditOnMobile(
                mdDetail,
                viewingVersion = DocVersionDto(id = "dv_1", versionNumber = 1),
                mediaKind = DocMediaKind.MARKDOWN,
            ),
        )

        // Truncated files cannot be edited safely.
        val truncated = mdDetail.copy(content = mdDetail.content?.copy(truncated = true))
        assertFalse(DocEditSupport.canEditOnMobile(truncated, viewingVersion = null, mediaKind = DocMediaKind.MARKDOWN))

        // Non-text media kinds are read-only.
        assertFalse(DocEditSupport.canEditOnMobile(mdDetail, viewingVersion = null, mediaKind = DocMediaKind.IMAGE))
        assertFalse(DocEditSupport.canEditOnMobile(mdDetail, viewingVersion = null, mediaKind = DocMediaKind.HTML))
        assertFalse(DocEditSupport.canEditOnMobile(mdDetail, viewingVersion = null, mediaKind = DocMediaKind.BINARY))

        // Native collaborative BlockNote docs are read-only on mobile even if a version exists.
        val blocknoteDetail = mdDetail.copy(
            document = DocItemDto(
                id = "doc_bn",
                title = "Team Spec",
                format = "blocknote",
                representationFormat = "markdown",
                canEditNativeContent = true,
            ),
            currentVersionId = null,
        )
        assertTrue(DocEditSupport.isNativeCollaborativeOnly(blocknoteDetail))
        assertFalse(DocEditSupport.canEditOnMobile(blocknoteDetail, viewingVersion = null, mediaKind = DocMediaKind.MARKDOWN))

        // Ordinary doc with no version ID anywhere cannot be saved via version upload.
        val noVersion = DocDetailDto(
            docId = "doc_empty",
            document = DocItemDto(id = "doc_empty", title = "Empty.md", format = "md"),
            content = DocContentDto(kind = "markdown", text = "hello"),
        )
        assertEquals("", noVersion.effectiveCurrentVersionId())
        assertFalse(DocEditSupport.canEditOnMobile(noVersion, viewingVersion = null, mediaKind = DocMediaKind.MARKDOWN))

        // Nested current_version object decodes and resolves cleanly.
        val nestedDoc = CoreBridgeJson.decodeFromString(
            DocItemDto.serializer(),
            """{"id":"doc_n","title":"Spec.md","format":"md","current_version":{"id":"dv_nested","version_number":3,"sha256":"abc"}}""",
        )
        assertEquals(
            "dv_nested",
            DocDetailDto(docId = "doc_n", document = nestedDoc).effectiveCurrentVersionId(),
        )
    }

    @Test
    fun `docs controller saves content, handles VERSION_CONFLICT without wiping draft, and supports preview editing`() {
        val dispatched = mutableListOf<Pair<String, JsonObject?>>()
        var nextConflict = false
        val toasts = mutableListOf<Pair<String, Boolean>>()

        val fakeGateway = object : DocsGateway {
            override val isActive: Boolean = true
            override fun dispatch(type: String, payload: JsonElement?): ActionResponseDto {
                val obj = payload as? JsonObject
                dispatched += type to obj
                return when (type) {
                    "docs.get" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"doc_id":"doc_1","current_version_id":"dv_1","document":{"id":"doc_1","title":"Plan.md","format":"md","representation_format":"md"},"content":{"kind":"markdown","mime":"text/markdown","text":"# Original","version_id":"dv_1","filename":"Plan.md"},"versions":[{"id":"dv_1","document_id":"doc_1","version_number":1,"filename":"Plan.md","media_type":"text/markdown","representation_format":"md"}],"history":[],"comments":[]}""",
                        ),
                    )
                    "docs.saveContent" -> {
                        if (nextConflict) {
                            ActionResponseDto(
                                ok = false,
                                code = "VERSION_CONFLICT",
                                message = "Document changed elsewhere",
                            )
                        } else {
                            val newText = obj?.get("content")?.jsonPrimitive?.content.orEmpty()
                            ActionResponseDto(
                                ok = true,
                                data = CoreBridgeJson.parseToJsonElement(
                                    """{"document":{"id":"doc_1","title":"Plan.md","format":"md","representation_format":"md","updated_at":"2026-12-12T07:00:00Z"},"version":{"id":"dv_2","document_id":"doc_1","version_number":2,"filename":"Plan.md","media_type":"text/markdown","representation_format":"md","size_bytes":${newText.length},"source":"replacement_upload"},"content":{"kind":"markdown","mime":"text/markdown","text":${JsonPrimitive(newText)},"size_bytes":${newText.length},"version_id":"dv_2","filename":"Plan.md"}}""",
                                ),
                            )
                        }
                    }
                    "docs.create" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement(
                            """{"document":{"id":"doc_new","title":"Field Notes.md","format":"md","representation_format":"md"}}""",
                        ),
                    )
                    "docs.tree" -> ActionResponseDto(
                        ok = true,
                        data = CoreBridgeJson.parseToJsonElement("""{"view":"my","nodes":[],"documents":[]}"""),
                    )
                    else -> ActionResponseDto(ok = true, data = CoreBridgeJson.parseToJsonElement("{}"))
                }
            }
        }

        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Unconfined)
        try {
            val controller = DocsController(
                scope = scope,
                isNativeCoreActive = { true },
                refreshScopes = {},
                showToast = { msg, err -> toasts += msg to err },
                strings = { resId -> "str_$resId" },
                gatewayProvider = { fakeGateway },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )

            controller.loadDocument("doc_1", "Plan.md")
            assertEquals("dv_1", controller.readerState.value.detail?.effectiveCurrentVersionId())

            // Happy path save
            var savedCallbackFired = false
            controller.saveDocumentContent("doc_1", "# Updated\n\nBody") {
                savedCallbackFired = true
            }
            assertTrue(savedCallbackFired)
            val saveCall = dispatched.last { it.first == "docs.saveContent" }.second!!
            assertEquals("doc_1", saveCall["doc_id"]?.jsonPrimitive?.content)
            assertEquals("dv_1", saveCall["expected_current_version_id"]?.jsonPrimitive?.content)
            assertEquals("md", saveCall["representation_format"]?.jsonPrimitive?.content)
            assertTrue((saveCall["idempotency_key"]?.jsonPrimitive?.content?.length ?: 0) >= 8)

            val afterSave = controller.readerState.value
            assertFalse(afterSave.savingContent)
            assertFalse(afterSave.saveConflict)
            assertNull(afterSave.error)
            assertEquals("# Updated\n\nBody", afterSave.effectiveContent?.text)
            assertEquals("dv_2", afterSave.detail?.effectiveCurrentVersionId())
            assertEquals(2, afterSave.detail?.versions?.size)
            assertEquals("dv_2", afterSave.detail?.versions?.first()?.id)
            assertTrue(toasts.any { !it.second })

            // VERSION_CONFLICT keeps editor open (does NOT invoke onSaved) and sets saveConflict
            nextConflict = true
            var conflictSavedCalled = false
            controller.saveDocumentContent("doc_1", "# Conflicting draft") {
                conflictSavedCalled = true
            }
            assertFalse(conflictSavedCalled)
            val afterConflict = controller.readerState.value
            assertFalse(afterConflict.savingContent)
            assertTrue(afterConflict.saveConflict)
            assertNotNull(afterConflict.error)
            assertEquals("# Updated\n\nBody", afterConflict.effectiveContent?.text)

            // createDocument forwards initial_content and editable_file=true
            var createdDocId = ""
            controller.createDocument(
                title = "Field Notes",
                initialContent = "# Field Notes\n\nHello",
                editableFile = true,
            ) { createdDocId = it.id }
            assertEquals("doc_new", createdDocId)
            val createCall = dispatched.last { it.first == "docs.create" }.second!!
            assertEquals("Field Notes", createCall["title"]?.jsonPrimitive?.content)
            assertEquals("# Field Notes\n\nHello", createCall["initial_content"]?.jsonPrimitive?.content)
            assertEquals("true", createCall["editable_file"]?.jsonPrimitive?.content)

            // Preview gateway saves locally and bumps version
            val previewController = DocsController(
                scope = scope,
                isNativeCoreActive = { false },
                refreshScopes = {},
                showToast = { _, _ -> },
                strings = { "ok" },
                gatewayProvider = { PreviewDocsGateway },
                ioDispatcher = Dispatchers.Unconfined,
                mainDispatcher = Dispatchers.Unconfined,
            )
            previewController.loadDocument("doc_p1", "Scratch.md")
            assertTrue(
                DocEditSupport.canEditOnMobile(
                    previewController.readerState.value.detail,
                    previewController.readerState.value.viewingVersion,
                    previewController.readerState.value.mediaKind,
                ),
            )
            var previewSaved = false
            previewController.saveDocumentContent("doc_p1", "# Preview Edited") {
                previewSaved = true
            }
            assertTrue(previewSaved)
            assertEquals("# Preview Edited", previewController.readerState.value.effectiveContent?.text)
            assertEquals(2, previewController.readerState.value.detail?.versions?.size)
            assertEquals(2, previewController.readerState.value.detail?.versions?.first()?.versionNumber)
        } finally {
            scope.cancel()
        }
    }
}
