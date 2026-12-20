package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.util.Locale

enum class DocsTreeView(val wireValue: String) {
    MY("my"),
    SHARED("shared"),
    ROOM("room"),
    ;

    companion object {
        fun fromWire(raw: String?): DocsTreeView =
            entries.firstOrNull { it.wireValue.equals(raw?.trim(), ignoreCase = true) } ?: MY
    }
}

enum class DocMediaKind(val wireValue: String) {
    MARKDOWN("markdown"),
    CODE("code"),
    IMAGE("image"),
    HTML("html"),
    BINARY("binary"),
}

@Serializable
data class DocVersionRefDto(
    val id: String = "",
    @SerialName("version_number") val versionNumber: Int = 0,
    val sha256: String = "",
)

@Serializable
data class DocItemDto(
    val id: String = "",
    @SerialName("tenant_id") val tenantId: String = "",
    val title: String = "",
    val format: String = "",
    @SerialName("representation_format") val representationFormat: String = "",
    val status: String = "",
    @SerialName("can_edit_native_content") val canEditNativeContent: Boolean = false,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
    @SerialName("current_version_id") val currentVersionId: String? = null,
    @SerialName("current_version") val currentVersion: DocVersionRefDto? = null,
) {
    val displayFormat: String
        get() = format.ifBlank { representationFormat }.ifBlank { "doc" }

    companion object {
        fun fromLibraryDoc(doc: LibraryDocDto): DocItemDto = DocItemDto(
            id = doc.id,
            title = doc.title,
            format = doc.kind,
            representationFormat = doc.kind,
            status = doc.summary,
            updatedAt = doc.updatedAt,
        )
    }
}

@Serializable
data class DocTreeNodeDto(
    val id: String = "",
    @SerialName("node_kind") val nodeKind: String = "",
    @SerialName("parent_id") val parentId: String? = null,
    @SerialName("sort_key") val sortKey: String = "",
    val name: String = "",
    @SerialName("document_id") val documentId: String = "",
    val document: DocItemDto? = null,
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
) {
    val isFolder: Boolean get() = nodeKind.equals("folder", ignoreCase = true)
}

@Serializable
data class DocsTreeResponseDto(
    val view: String = "my",
    @SerialName("room_id") val roomId: String = "",
    val nodes: List<DocTreeNodeDto> = emptyList(),
    val documents: List<DocItemDto> = emptyList(),
    @SerialName("fallback_used") val fallbackUsed: Boolean = false,
    val demo: Boolean = false,
)

@Serializable
data class DocVersionDto(
    val id: String = "",
    @SerialName("document_id") val documentId: String = "",
    @SerialName("version_number") val versionNumber: Int = 0,
    val filename: String = "",
    @SerialName("media_type") val mediaType: String = "",
    @SerialName("representation_format") val representationFormat: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    val sha256: String = "",
    val source: String = "",
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class DocHistoryActorDto(
    @SerialName("actor_id") val actorId: String = "",
    val id: String = "",
    @SerialName("display_name") val displayName: String = "",
)

@Serializable
data class DocHistoryEntryDto(
    val id: String = "",
    @SerialName("document_id") val documentId: String = "",
    @SerialName("revision_id") val revisionId: String = "",
    @SerialName("persisted_seq") val persistedSeq: Long = 0L,
    val trigger: String = "",
    @SerialName("created_by") val createdBy: DocHistoryActorDto = DocHistoryActorDto(),
    @SerialName("created_at") val createdAt: String = "",
)

@Serializable
data class DocCommentDto(
    val id: String = "",
    val body: String = "",
    val author: ActorRefDto = ActorRefDto(),
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class DocCommentThreadDto(
    val id: String = "",
    @SerialName("document_id") val documentId: String = "",
    @SerialName("anchor_status") val anchorStatus: String = "",
    val resolved: Boolean = false,
    @SerialName("created_by") val createdBy: ActorRefDto = ActorRefDto(),
    val comments: List<DocCommentDto> = emptyList(),
    @SerialName("created_at") val createdAt: String = "",
    @SerialName("updated_at") val updatedAt: String = "",
)

@Serializable
data class DocContentDto(
    val kind: String = "",
    val mime: String = "",
    val text: String = "",
    @SerialName("local_path") val localPath: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    val truncated: Boolean = false,
    @SerialName("version_id") val versionId: String = "",
    val filename: String = "",
)

@Serializable
data class DocDetailErrorsDto(
    val document: String = "",
    val content: String = "",
    val versions: String = "",
    val history: String = "",
    val comments: String = "",
) {
    val hasAny: Boolean
        get() = document.isNotBlank() ||
            content.isNotBlank() ||
            versions.isNotBlank() ||
            history.isNotBlank() ||
            comments.isNotBlank()
}

@Serializable
data class DocDetailDto(
    @SerialName("doc_id") val docId: String = "",
    val document: DocItemDto? = null,
    val content: DocContentDto? = null,
    val versions: List<DocVersionDto> = emptyList(),
    val history: List<DocHistoryEntryDto> = emptyList(),
    val comments: List<DocCommentThreadDto> = emptyList(),
    val errors: DocDetailErrorsDto = DocDetailErrorsDto(),
    val demo: Boolean = false,
    @SerialName("current_version_id") val currentVersionId: String? = null,
) {
    fun effectiveCurrentVersionId(): String =
        currentVersionId?.trim()?.takeIf { it.isNotEmpty() }
            ?: document?.currentVersionId?.trim()?.takeIf { it.isNotEmpty() }
            ?: document?.currentVersion?.id?.trim()?.takeIf { it.isNotEmpty() }
            ?: content?.versionId?.trim()?.takeIf { it.isNotEmpty() }
            ?: versions.maxByOrNull { it.versionNumber }?.id?.trim()?.takeIf { it.isNotEmpty() }
            ?: versions.firstOrNull()?.id?.trim().orEmpty()
}

@Serializable
data class DocSaveContentResponseDto(
    val document: DocItemDto? = null,
    val version: DocVersionDto? = null,
    val content: DocContentDto? = null,
    val demo: Boolean = false,
)

/**
 * Pure capability checks determining whether a loaded document can be edited
 * inline on Mobile via optimistic-concurrency version upload.
 */
object DocEditSupport {
    fun isNativeCollaborativeOnly(detail: DocDetailDto?): Boolean =
        detail?.document?.format.equals("blocknote", ignoreCase = true)

    fun canEditOnMobile(
        detail: DocDetailDto?,
        viewingVersion: DocVersionDto?,
        mediaKind: DocMediaKind,
    ): Boolean {
        if (viewingVersion != null || detail == null) return false
        val doc = detail.document ?: return false
        if (doc.format.equals("blocknote", ignoreCase = true)) return false
        if (mediaKind != DocMediaKind.MARKDOWN && mediaKind != DocMediaKind.CODE) return false
        if (detail.content?.truncated == true) return false
        return detail.effectiveCurrentVersionId().isNotBlank()
    }
}

@Serializable
data class DocVersionContentResponseDto(
    @SerialName("version_id") val versionId: String = "",
    val content: DocContentDto = DocContentDto(),
    val demo: Boolean = false,
)

@Serializable
data class DocPreviewSessionDto(
    @SerialName("version_id") val versionId: String = "",
    @SerialName("preview_url") val previewUrl: String = "",
    @SerialName("expires_at") val expiresAt: String = "",
    val html: String = "",
    val demo: Boolean = false,
)

@Serializable
data class DocMutationResponseDto(
    val document: DocItemDto = DocItemDto(),
    val demo: Boolean = false,
)

@Serializable
data class DocCommentThreadMutationDto(
    val thread: DocCommentThreadDto = DocCommentThreadDto(),
    val demo: Boolean = false,
)

@Serializable
data class DocCommentReplyMutationDto(
    @SerialName("thread_id") val threadId: String = "",
    val comment: DocCommentDto = DocCommentDto(),
    val demo: Boolean = false,
)

data class DocFolderCrumb(
    val id: String,
    val name: String,
)

data class DocTreeListing(
    val folders: List<DocTreeNodeDto> = emptyList(),
    val documents: List<DocItemDto> = emptyList(),
) {
    val isEmpty: Boolean get() = folders.isEmpty() && documents.isEmpty()
}

/**
 * Pure tree-navigation and breadcrumb helpers for My Docs / Shared Docs folder stacks.
 */
object DocsTreeNavigator {

    fun visibleLevel(
        nodes: List<DocTreeNodeDto>,
        fallbackDocs: List<DocItemDto>,
        currentFolderId: String?,
    ): DocTreeListing {
        val targetParent = currentFolderId?.trim()?.takeIf { it.isNotEmpty() }
        if (nodes.isEmpty()) {
            return if (targetParent == null) {
                DocTreeListing(folders = emptyList(), documents = fallbackDocs)
            } else {
                DocTreeListing()
            }
        }
        val folders = mutableListOf<DocTreeNodeDto>()
        val docs = mutableListOf<DocItemDto>()
        nodes.forEach { node ->
            val nodeParent = node.parentId?.trim()?.takeIf { it.isNotEmpty() }
            if (nodeParent != targetParent) return@forEach
            if (node.isFolder) {
                folders += node
            } else if (node.document != null) {
                docs += node.document
            }
        }
        folders.sortWith(
            compareBy<DocTreeNodeDto>(
                { it.sortKey.ifBlank { "\uFFFF" } },
                { it.name.lowercase(Locale.ROOT) },
            ),
        )
        return DocTreeListing(folders = folders, documents = docs)
    }

    fun pushFolder(trail: List<DocFolderCrumb>, folder: DocTreeNodeDto): List<DocFolderCrumb> {
        val cleanId = folder.id.trim()
        if (cleanId.isEmpty()) return trail
        val existingIdx = trail.indexOfFirst { it.id == cleanId }
        if (existingIdx >= 0) {
            return trail.take(existingIdx + 1)
        }
        return trail + DocFolderCrumb(id = cleanId, name = folder.name.ifBlank { cleanId })
    }

    fun popFolder(trail: List<DocFolderCrumb>): List<DocFolderCrumb> =
        if (trail.isEmpty()) emptyList() else trail.dropLast(1)

    /** Pass [index] < 0 to jump to root; otherwise truncates the stack to include [index]. */
    fun navigateToCrumb(trail: List<DocFolderCrumb>, index: Int): List<DocFolderCrumb> {
        if (index < 0 || trail.isEmpty()) return emptyList()
        return trail.take((index + 1).coerceAtMost(trail.size))
    }

    /** Keeps the valid prefix of [trail] whose folder IDs still exist in [nodes]. */
    fun reconcileTrail(trail: List<DocFolderCrumb>, nodes: List<DocTreeNodeDto>): List<DocFolderCrumb> {
        if (trail.isEmpty()) return emptyList()
        val folderById = nodes.filter { it.isFolder && it.id.isNotBlank() }.associateBy { it.id }
        val kept = mutableListOf<DocFolderCrumb>()
        for (crumb in trail) {
            val match = folderById[crumb.id] ?: break
            kept += crumb.copy(name = match.name.ifBlank { crumb.name })
        }
        return kept
    }
}

/**
 * Pure media-type / format / filename classifier mirroring corebridge/docs_actions.go.
 */
object DocContentClassifier {
    private val RASTER_IMAGE_MIMES = setOf(
        "image/png",
        "image/jpeg",
        "image/jpg",
        "image/gif",
        "image/webp",
        "image/bmp",
    )
    private val RASTER_IMAGE_EXTS = setOf("png", "jpg", "jpeg", "gif", "webp", "bmp")
    private val HTML_EXTS = setOf("html", "htm")
    private val MARKDOWN_EXTS = setOf("md", "markdown", "mdx")
    private val CODE_EXTS = setOf(
        "go", "ts", "tsx", "js", "jsx", "mjs", "cjs",
        "kt", "kts", "java", "py", "rs", "c", "h", "cpp", "hpp",
        "cs", "rb", "php", "swift", "json", "yaml", "yml", "toml",
        "sql", "sh", "bash", "zsh", "css", "scss", "xml", "svg",
        "proto", "gradle", "tf", "ini", "conf",
    )
    private val CODE_MIMES = setOf(
        "application/json",
        "application/xml",
        "text/xml",
        "image/svg+xml",
        "text/css",
        "text/javascript",
        "application/javascript",
        "application/x-sh",
        "text/yaml",
        "application/yaml",
        "text/x-yaml",
    )

    fun classify(
        serverKind: String? = null,
        mimeType: String? = null,
        format: String? = null,
        representationFormat: String? = null,
        filename: String? = null,
    ): DocMediaKind {
        when (serverKind?.trim()?.lowercase(Locale.ROOT)) {
            "markdown" -> return DocMediaKind.MARKDOWN
            "code" -> return DocMediaKind.CODE
            "image" -> return DocMediaKind.IMAGE
            "html" -> return DocMediaKind.HTML
            "binary" -> return DocMediaKind.BINARY
        }

        val mt = mimeType.orEmpty().substringBefore(';').trim().lowercase(Locale.ROOT)
        val fmt = format.orEmpty().trim().lowercase(Locale.ROOT)
        val repr = representationFormat.orEmpty().trim().lowercase(Locale.ROOT)
        val ext = extractExtension(filename)

        if (mt != "image/svg+xml" && ext != "svg" && (mt in RASTER_IMAGE_MIMES || ext in RASTER_IMAGE_EXTS)) {
            return DocMediaKind.IMAGE
        }
        if (mt == "text/html" || mt == "application/xhtml+xml" || fmt == "html" || ext in HTML_EXTS) {
            return DocMediaKind.HTML
        }
        if (fmt == "code" || ext in CODE_EXTS || mt in CODE_MIMES || mt.startsWith("text/x-")) {
            return DocMediaKind.CODE
        }
        if (mt == "text/markdown" || mt == "text/x-markdown" || fmt == "markdown" || repr == "markdown" || ext in MARKDOWN_EXTS) {
            return DocMediaKind.MARKDOWN
        }
        if (mt.startsWith("text/")) {
            return DocMediaKind.MARKDOWN
        }
        return DocMediaKind.BINARY
    }

    fun codeLanguageLabel(filename: String?, format: String?): String {
        return when (extractExtension(filename)) {
            "go" -> "Go"
            "kt", "kts" -> "Kotlin"
            "java" -> "Java"
            "ts", "tsx" -> "TypeScript"
            "js", "jsx", "mjs", "cjs" -> "JavaScript"
            "py" -> "Python"
            "rs" -> "Rust"
            "json" -> "JSON"
            "yaml", "yml" -> "YAML"
            "toml" -> "TOML"
            "sql" -> "SQL"
            "sh", "bash", "zsh" -> "Shell"
            "css", "scss" -> "CSS"
            "xml", "svg" -> "XML"
            "html", "htm" -> "HTML"
            "proto" -> "Protobuf"
            "swift" -> "Swift"
            "c", "h" -> "C"
            "cpp", "hpp" -> "C++"
            else -> format?.trim()?.takeIf { it.isNotBlank() }?.uppercase(Locale.ROOT) ?: "CODE"
        }
    }

    fun exportFilename(
        docTitle: String?,
        contentFilename: String?,
        kind: DocMediaKind,
        fallbackId: String,
    ): String {
        val raw = contentFilename?.trim()?.takeIf { it.isNotEmpty() }
            ?: docTitle?.trim()?.takeIf { it.isNotEmpty() }
            ?: fallbackId.ifBlank { "document" }
        val safe = sanitizeAttachmentFilename(raw, fallback = "document")
        if (extractExtension(safe).isNotEmpty()) return safe
        val ext = when (kind) {
            DocMediaKind.MARKDOWN -> "md"
            DocMediaKind.HTML -> "html"
            DocMediaKind.IMAGE -> "png"
            DocMediaKind.CODE -> "txt"
            DocMediaKind.BINARY -> "bin"
        }
        return "$safe.$ext"
    }

    private fun extractExtension(filename: String?): String {
        val base = filename.orEmpty().replace('\\', '/').substringAfterLast('/').trim()
        val dot = base.lastIndexOf('.')
        if (dot <= 0 || dot >= base.lastIndex) return ""
        return base.substring(dot + 1).lowercase(Locale.ROOT)
    }
}

/** Reader cache key only. A preview cannot open a file or start a download. */
data class RecentImage(val versionId: String, val localPath: String, val tenantId: String) {
    fun matches(doc: DocItemDto): Boolean = tenantId.isNotBlank() && tenantId == doc.tenantId &&
        versionId.isNotBlank() && versionId == (doc.currentVersionId ?: doc.currentVersion?.id)
}

internal fun DocItemDto.mediaKind() = DocContentClassifier.classify(
    format = format, representationFormat = representationFormat, filename = title,
)
