package dev.oldwinter.lingerx.core

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import java.time.Instant
import java.time.OffsetDateTime
import java.util.Locale

@Serializable
data class WorkspaceSummaryDto(
    val id: String = "",
    val name: String = "",
    @SerialName("root_name") val rootName: String = "",
    @SerialName("display_path") val displayPath: String = "",
    val source: String = "",
    @SerialName("is_git") val isGit: Boolean = false,
    val branch: String = "",
    @SerialName("head_sha") val headSha: String = "",
    @SerialName("head_subject") val headSubject: String = "",
    @SerialName("dirty_count") val dirtyCount: Int = 0,
    val ahead: Int = 0,
    val behind: Int = 0,
)

@Serializable
data class WorkspaceListResponseDto(
    val workspaces: List<WorkspaceSummaryDto> = emptyList(),
    val demo: Boolean = false,
)

@Serializable
data class WorkspaceTreeEntryDto(
    val name: String = "",
    val path: String = "",
    val kind: String = "file",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    @SerialName("modified_at") val modifiedAt: String = "",
    val restricted: Boolean = false,
) {
    val isDir: Boolean get() = kind == "dir"
}

@Serializable
data class WorkspaceTreeResponseDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    val path: String = "",
    @SerialName("parent_path") val parentPath: String = "",
    val entries: List<WorkspaceTreeEntryDto> = emptyList(),
    @SerialName("total_entries") val totalEntries: Int = 0,
    val truncated: Boolean = false,
)

@Serializable
data class WorkspaceFileResponseDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    val path: String = "",
    val name: String = "",
    @SerialName("size_bytes") val sizeBytes: Long = 0L,
    @SerialName("line_count") val lineCount: Int = 0,
    val language: String = "",
    @SerialName("is_binary") val isBinary: Boolean = false,
    val truncated: Boolean = false,
    val content: String = "",
)

@Serializable
data class WorkspaceGitFileChangeDto(
    val path: String = "",
    @SerialName("orig_path") val origPath: String = "",
    @SerialName("index_status") val indexStatus: String = "",
    @SerialName("worktree_status") val worktreeStatus: String = "",
    val staged: Boolean = false,
    val untracked: Boolean = false,
    val additions: Int? = null,
    val deletions: Int? = null,
) {
    fun isStagedChange(): Boolean {
        if (staged) return true
        val idx = indexStatus.trim()
        return idx.isNotEmpty() && idx != "." && idx != "?"
    }

    fun isUnstagedChange(): Boolean {
        if (untracked) return true
        val wt = worktreeStatus.trim()
        if (wt.isNotEmpty() && wt != ".") return true
        return !isStagedChange()
    }
}

@Serializable
data class WorkspaceGitCommitDto(
    val sha: String = "",
    @SerialName("short_sha") val shortSha: String = "",
    val subject: String = "",
    val author: String = "",
    @SerialName("committed_at") val committedAt: String = "",
)

@Serializable
data class WorkspaceGitResponseDto(
    @SerialName("workspace_id") val workspaceId: String = "",
    @SerialName("is_git") val isGit: Boolean = false,
    val branch: String = "",
    @SerialName("head_sha") val headSha: String = "",
    @SerialName("head_subject") val headSubject: String = "",
    val ahead: Int = 0,
    val behind: Int = 0,
    @SerialName("dirty_count") val dirtyCount: Int = 0,
    val files: List<WorkspaceGitFileChangeDto> = emptyList(),
    val commits: List<WorkspaceGitCommitDto> = emptyList(),
    @SerialName("diff_path") val diffPath: String = "",
    val staged: Boolean = false,
    val diff: String = "",
    @SerialName("diff_truncated") val diffTruncated: Boolean = false,
)

enum class WorkspaceAccessState {
    READY,
    NOT_CONNECTED,
    COMPANION_REQUIRED,
    UNAVAILABLE,
}

enum class WorkspaceSegment {
    FILES,
    GIT,
}

enum class WorkspaceGitSubTab {
    CHANGES,
    COMMITS,
}

enum class WorkspaceGitTone {
    INFO,
    SUCCESS,
    WARNING,
    DANGER,
    BRAND,
}

data class GitFileClassification(
    val badge: String,
    val tone: WorkspaceGitTone,
)

enum class DiffLineKind {
    HEADER,
    HUNK,
    ADDITION,
    DELETION,
    CONTEXT,
}

data class DiffChunk(
    val kind: DiffLineKind,
    val text: String,
)

data class WorkspacePathCrumb(
    val label: String,
    val path: String,
    val isCurrent: Boolean,
)

data class WorkspaceNumberedLine(
    val lineNumber: Int,
    val text: String,
)

sealed interface WorkspaceRelativeTime {
    data object Empty : WorkspaceRelativeTime
    data object JustNow : WorkspaceRelativeTime
    data class Minutes(val count: Long) : WorkspaceRelativeTime
    data class Hours(val count: Long) : WorkspaceRelativeTime
    data class Days(val count: Long) : WorkspaceRelativeTime
    data class DateLabel(val isoDate: String) : WorkspaceRelativeTime
}

/**
 * Classifies one git status entry into its compact badge (M/A/D/?/R) and semantic tone,
 * matching legacy screens/workspace/git_view.go.
 */
fun classifyGitFile(file: WorkspaceGitFileChangeDto): GitFileClassification {
    if (file.untracked) {
        return GitFileClassification("?", WorkspaceGitTone.INFO)
    }
    val code = (file.indexStatus + file.worktreeStatus)
        .replace(".", "")
        .trim()
        .ifEmpty { "M" }
    return when {
        code.contains("?") -> GitFileClassification("?", WorkspaceGitTone.INFO)
        code.contains("A") -> GitFileClassification(code, WorkspaceGitTone.SUCCESS)
        code.contains("D") -> GitFileClassification(code, WorkspaceGitTone.DANGER)
        code.contains("R") -> GitFileClassification(code, WorkspaceGitTone.BRAND)
        else -> GitFileClassification(code, WorkspaceGitTone.WARNING)
    }
}

/**
 * Classifies one unified diff line so the viewer can color additions, deletions,
 * hunk headers, and metadata headers consistently with TownTheme diff tokens.
 */
fun diffLineKind(line: String): DiffLineKind = when {
    line.startsWith("+++") ||
        line.startsWith("---") ||
        line.startsWith("diff --git") ||
        line.startsWith("index ") ||
        line.startsWith("new file mode") ||
        line.startsWith("deleted file mode") ||
        line.startsWith("similarity index") ||
        line.startsWith("rename from") ||
        line.startsWith("rename to") -> DiffLineKind.HEADER
    line.startsWith("@@") -> DiffLineKind.HUNK
    line.startsWith("+") -> DiffLineKind.ADDITION
    line.startsWith("-") -> DiffLineKind.DELETION
    else -> DiffLineKind.CONTEXT
}

/**
 * Groups consecutive unified diff lines sharing the same [DiffLineKind] into contiguous
 * chunks so full-width tinted blocks render smoothly even for large 256 KB diffs.
 */
fun groupDiffLines(rawDiff: String): List<DiffChunk> {
    if (rawDiff.isBlank()) return emptyList()
    val trimmed = rawDiff.trimEnd('\n')
    if (trimmed.isEmpty()) return emptyList()
    val lines = trimmed.split('\n')
    val chunks = ArrayList<DiffChunk>()
    var currentKind: DiffLineKind? = null
    val buf = StringBuilder()
    for (line in lines) {
        val kind = diffLineKind(line)
        if (currentKind == null) {
            currentKind = kind
            buf.append(line)
        } else if (kind == currentKind) {
            buf.append('\n').append(line)
        } else {
            chunks.add(DiffChunk(currentKind, buf.toString()))
            buf.setLength(0)
            currentKind = kind
            buf.append(line)
        }
    }
    if (currentKind != null) {
        chunks.add(DiffChunk(currentKind, buf.toString()))
    }
    return chunks
}

/**
 * Builds the root-to-current breadcrumb stack for directory traversal inside a confined workspace.
 */
fun buildWorkspaceBreadcrumbs(rootLabel: String, currentPath: String): List<WorkspacePathCrumb> {
    val cleanRoot = rootLabel.trim().ifEmpty { "/" }
    val segments = normalizeWorkspacePath(currentPath)
        .split('/')
        .filter { it.isNotBlank() }
    val out = ArrayList<WorkspacePathCrumb>(segments.size + 1)
    out.add(WorkspacePathCrumb(label = cleanRoot, path = "", isCurrent = segments.isEmpty()))
    var acc = ""
    segments.forEachIndexed { index, segment ->
        acc = if (index == 0) segment else "$acc/$segment"
        out.add(
            WorkspacePathCrumb(
                label = segment,
                path = acc,
                isCurrent = index == segments.lastIndex,
            ),
        )
    }
    return out
}

fun normalizeWorkspacePath(raw: String): String {
    val replaced = raw.trim().replace('\\', '/').trim('/')
    if (replaced.isEmpty() || replaced == ".") return ""
    return replaced.split('/')
        .filter { it.isNotEmpty() && it != "." }
        .joinToString("/")
}

fun workspaceParentPath(currentPath: String): String {
    val normalized = normalizeWorkspacePath(currentPath)
    val idx = normalized.lastIndexOf('/')
    return if (idx <= 0) "" else normalized.substring(0, idx)
}

fun workspaceFileBasename(path: String): String {
    val normalized = normalizeWorkspacePath(path)
    if (normalized.isEmpty()) return ""
    val idx = normalized.lastIndexOf('/')
    return if (idx >= 0 && idx + 1 < normalized.length) normalized.substring(idx + 1) else normalized
}

fun isMarkdownWorkspaceFile(path: String, language: String = ""): Boolean {
    val lang = language.trim().lowercase(Locale.ROOT)
    if (lang == "markdown" || lang == "md") return true
    val lower = path.trim().lowercase(Locale.ROOT)
    return lower.endsWith(".md") || lower.endsWith(".markdown") || lower.endsWith(".mdx")
}

fun workspaceFileKindLabel(entry: WorkspaceTreeEntryDto): String {
    if (entry.isDir) return ""
    val name = entry.name.trim()
    val dot = name.lastIndexOf('.')
    if (dot > 0 && dot + 1 < name.length) {
        return name.substring(dot + 1).uppercase(Locale.ROOT)
    }
    return ""
}

/**
 * Matches a terminal or deep-link working directory to the best-scoring workspace root,
 * matching legacy screens/workspace/workspace.go.
 */
fun matchWorkspaceByPath(workspaces: List<WorkspaceSummaryDto>, cwd: String): String? {
    val normalizedCwd = cwd.trim().replace('\\', '/')
    if (normalizedCwd.isEmpty() || workspaces.isEmpty()) return null
    var bestId: String? = null
    var bestScore = 0
    for (ws in workspaces) {
        val disp = ws.displayPath.trim().replace('\\', '/')
        val root = ws.rootName.trim()
        if (disp.isNotEmpty() &&
            (
                normalizedCwd == disp ||
                    normalizedCwd.endsWith("/" + disp.removePrefix("~/")) ||
                    normalizedCwd.contains(disp)
                )
        ) {
            if (disp.length > bestScore) {
                bestScore = disp.length
                bestId = ws.id
            }
        }
        if (root.isNotEmpty() &&
            (normalizedCwd.endsWith("/$root") || normalizedCwd.contains("/$root/"))
        ) {
            if (root.length > bestScore) {
                bestScore = root.length
                bestId = ws.id
            }
        }
    }
    return bestId
}

fun filterGitFilesByStage(
    files: List<WorkspaceGitFileChangeDto>,
    staged: Boolean,
): List<WorkspaceGitFileChangeDto> = files.filter { file ->
    if (staged) file.isStagedChange() else file.isUnstagedChange()
}

fun filterWorkspaceFileLines(
    content: String,
    filterQuery: String,
): List<WorkspaceNumberedLine> {
    if (content.isEmpty()) return emptyList()
    val trimmedContent = if (content.endsWith('\n')) content.dropLast(1) else content
    val rawLines = trimmedContent.split('\n')
    val needle = filterQuery.trim().lowercase(Locale.ROOT)
    if (needle.isEmpty()) {
        return rawLines.mapIndexed { idx, line -> WorkspaceNumberedLine(idx + 1, line) }
    }
    return buildList {
        rawLines.forEachIndexed { idx, line ->
            if (line.lowercase(Locale.ROOT).contains(needle)) {
                add(WorkspaceNumberedLine(idx + 1, line))
            }
        }
    }
}

fun parseWorkspaceRelativeTime(
    iso: String,
    nowEpochSec: Long = Instant.now().epochSecond,
): WorkspaceRelativeTime {
    val raw = iso.trim()
    if (raw.isEmpty()) return WorkspaceRelativeTime.Empty
    val instant = runCatching { OffsetDateTime.parse(raw).toInstant() }
        .getOrElse { runCatching { Instant.parse(raw) }.getOrNull() }
    if (instant == null) {
        return WorkspaceRelativeTime.DateLabel(raw.take(10))
    }
    val deltaSec = nowEpochSec - instant.epochSecond
    return when {
        deltaSec < 60L -> WorkspaceRelativeTime.JustNow
        deltaSec < 3_600L -> WorkspaceRelativeTime.Minutes(deltaSec / 60L)
        deltaSec < 86_400L -> WorkspaceRelativeTime.Hours(deltaSec / 3_600L)
        deltaSec < 14L * 86_400L -> WorkspaceRelativeTime.Days(deltaSec / 86_400L)
        else -> WorkspaceRelativeTime.DateLabel(raw.take(10))
    }
}

fun formatWorkspaceByteSize(bytes: Long): String {
    val safe = bytes.coerceAtLeast(0L)
    if (safe < 1024L) return "$safe B"
    if (safe < 1024L * 1024L) return String.format(Locale.US, "%.1f KB", safe / 1024.0)
    return String.format(Locale.US, "%.1f MB", safe / (1024.0 * 1024.0))
}
