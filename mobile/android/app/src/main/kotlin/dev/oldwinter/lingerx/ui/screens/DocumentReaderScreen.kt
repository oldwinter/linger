package dev.oldwinter.lingerx.ui.screens

import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ATTACHMENT_FULL_MAX_SIDE
import dev.oldwinter.lingerx.core.ATTACHMENT_THUMB_MAX_SIDE
import dev.oldwinter.lingerx.core.AttachmentImageLoader
import dev.oldwinter.lingerx.core.DocCommentThreadDto
import dev.oldwinter.lingerx.core.DocContentClassifier
import dev.oldwinter.lingerx.core.DocContentDto
import dev.oldwinter.lingerx.core.DocHistoryEntryDto
import dev.oldwinter.lingerx.core.DocMediaKind
import dev.oldwinter.lingerx.core.DocReaderUiState
import dev.oldwinter.lingerx.core.DocVersionDto
import dev.oldwinter.lingerx.core.DocsController
import dev.oldwinter.lingerx.core.HtmlFragmentSandboxPolicy
import dev.oldwinter.lingerx.core.formatAttachmentSize
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownDestructiveButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownImageLightbox
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSecondaryButton
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay
import java.io.ByteArrayInputStream

/**
 * Full-screen Document Reader supporting Markdown, source code plates, zoomable
 * images, sandboxed HTML preview (JS and network disabled), binary export/share,
 * version history & checkpoint restore, comment threads, rename, and delete.
 */
@Composable
fun DocumentReaderScreen(
    docId: String,
    initialTitle: String,
    controller: DocsController,
    onBack: () -> Unit,
    onDeleted: () -> Unit,
    onShowToast: (message: String, isError: Boolean) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val context = LocalContext.current
    val ui by controller.readerState.collectAsState()

    var versionsSheetOpen by remember(docId) { mutableStateOf(false) }
    var commentsSheetOpen by remember(docId) { mutableStateOf(false) }
    var renameSheetOpen by remember(docId) { mutableStateOf(false) }
    var deleteSheetOpen by remember(docId) { mutableStateOf(false) }
    var optionsSheetOpen by remember(docId) { mutableStateOf(false) }
    var restoreConfirmTarget by remember(docId) { mutableStateOf<DocHistoryEntryDto?>(null) }
    var renameDraft by remember(docId) { mutableStateOf("") }

    LaunchedEffect(docId) {
        controller.loadDocument(docId, initialTitle)
    }

    val shareChooserTitle = stringResource(R.string.docs_reader_share_chooser)
    val shareEmptyMsg = stringResource(R.string.docs_err_share_empty)
    val shareFailedMsg = stringResource(R.string.docs_err_share_failed)
    val copiedMsg = stringResource(R.string.common_copied)
    val justNowLabel = stringResource(R.string.common_just_now)

    val detail = ui.detail?.takeIf { it.docId == docId || it.docId.isBlank() }
    val doc = detail?.document
    val content = ui.effectiveContent
    val versions = detail?.versions.orEmpty()
    val history = detail?.history.orEmpty()
    val comments = detail?.comments.orEmpty()
    val totalHistoryCount = versions.size + history.size

    fun triggerShare() {
        haptics?.tick()
        controller.shareCurrentDocumentCopy(
            context = context,
            chooserTitle = shareChooserTitle,
            emptyMessage = shareEmptyMsg,
            failedMessage = shareFailedMsg,
        )
    }

    Column(
        modifier = modifier
            .fillMaxSize()
            .background(colors.canvasFlush),
    ) {
        // Header bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.canvasFlush)
                .statusBarsPadding()
                .padding(start = 4.dp, end = 6.dp, top = 4.dp, bottom = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_back,
                contentDescription = stringResource(R.string.chat_back_a11y),
                onClick = {
                    haptics?.tick()
                    onBack()
                },
            )
            Column(
                modifier = Modifier
                    .weight(1f)
                    .padding(horizontal = 4.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Text(
                    text = ui.title.ifBlank { stringResource(R.string.docs_reader_title) },
                    style = TownTheme.typography.subScreenTitle,
                    color = colors.ink,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val metaParts = buildList {
                    doc?.displayFormat?.takeIf { it.isNotBlank() }?.let { add(it) }
                    content?.sizeBytes?.takeIf { it > 0L }?.let { add(formatAttachmentSize(it)) }
                    doc?.updatedAt?.takeIf { it.isNotBlank() }?.let {
                        val ts = formatCompactTimestamp(it, justNowLabel = justNowLabel)
                        if (ts.isNotBlank()) add(ts)
                    }
                }
                if (metaParts.isNotEmpty()) {
                    Text(
                        text = metaParts.joinToString(" · "),
                        style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (ui.loading) {
                Box(
                    modifier = Modifier.size(TownTheme.spacing.touchTarget),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(
                        modifier = Modifier.size(16.dp),
                        strokeWidth = 1.8.dp,
                        color = colors.inkMuted,
                    )
                }
            } else {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_refresh,
                    contentDescription = stringResource(R.string.docs_refresh_a11y),
                    iconSize = 17.dp,
                    tint = colors.inkMuted,
                    onClick = {
                        haptics?.tick()
                        controller.loadDocument(docId, ui.title)
                    },
                )
            }
            TownCompactIconButton(
                iconRes = R.drawable.ic_town_more_horiz,
                contentDescription = stringResource(R.string.docs_reader_more_a11y),
                iconSize = 18.dp,
                tint = colors.inkSecondary,
                onClick = {
                    haptics?.tick()
                    optionsSheetOpen = true
                },
            )
        }

        // Toolbar strip: Versions, Comments, Share copy, Rename, Delete
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            ReaderToolbarChip(
                label = stringResource(R.string.docs_reader_versions_btn, totalHistoryCount),
                iconRes = R.drawable.ic_town_refresh,
                onClick = {
                    haptics?.tick()
                    versionsSheetOpen = true
                },
            )
            ReaderToolbarChip(
                label = stringResource(R.string.docs_reader_comments_btn, comments.size),
                iconRes = R.drawable.ic_town_rooms,
                onClick = {
                    haptics?.tick()
                    commentsSheetOpen = true
                },
            )
            ReaderToolbarChip(
                label = stringResource(R.string.docs_reader_share_btn),
                iconRes = R.drawable.ic_town_send_up,
                loading = ui.sharing,
                enabled = content != null && !ui.sharing,
                onClick = { triggerShare() },
            )
            ReaderToolbarChip(
                label = stringResource(R.string.docs_row_action_rename),
                iconRes = R.drawable.ic_town_compose,
                onClick = {
                    haptics?.tick()
                    renameDraft = ui.title
                    renameSheetOpen = true
                },
            )
            ReaderToolbarChip(
                label = stringResource(R.string.docs_row_action_delete),
                iconRes = R.drawable.ic_town_trash,
                destructive = true,
                onClick = {
                    haptics?.tick()
                    deleteSheetOpen = true
                },
            )
        }

        TownHairline(color = colors.borderHairline)

        // Banners: viewing older version, errors, partial errors, truncation
        ui.viewingVersion?.let { ver ->
            ReaderNoticeBanner(
                message = stringResource(
                    R.string.docs_reader_viewing_version,
                    ver.versionNumber,
                    ver.filename.ifBlank { ver.id },
                ),
                isError = false,
                actionLabel = stringResource(R.string.docs_reader_back_to_latest),
                onAction = {
                    haptics?.tick()
                    controller.showLatestContent()
                },
            )
        }

        if (!ui.error.isNullOrBlank()) {
            ReaderNoticeBanner(
                message = ui.error.orEmpty(),
                isError = true,
                actionLabel = stringResource(R.string.common_retry),
                onAction = { controller.loadDocument(docId, ui.title) },
            )
        } else if (detail != null && detail.errors.hasAny) {
            val parts = listOfNotNull(
                detail.errors.document.takeIf { it.isNotBlank() },
                detail.errors.content.takeIf { it.isNotBlank() },
                detail.errors.versions.takeIf { it.isNotBlank() },
                detail.errors.history.takeIf { it.isNotBlank() },
                detail.errors.comments.takeIf { it.isNotBlank() },
            ).joinToString("; ")
            if (parts.isNotBlank()) {
                ReaderNoticeBanner(
                    message = stringResource(R.string.docs_reader_partial_err_banner, parts),
                    isError = false,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = { controller.loadDocument(docId, ui.title) },
                )
            }
        }

        if (content?.truncated == true) {
            ReaderNoticeBanner(
                message = stringResource(R.string.docs_reader_truncated_banner),
                isError = false,
            )
        }

        // Main content area
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .navigationBarsPadding(),
        ) {
            when {
                ui.loading && content == null -> {
                    Box(
                        modifier = Modifier.fillMaxSize(),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            CircularProgressIndicator(
                                modifier = Modifier.size(22.dp),
                                strokeWidth = 2.dp,
                                color = colors.inkMuted,
                            )
                            Text(
                                text = stringResource(R.string.docs_reader_loading),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                    }
                }

                content == null -> {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(32.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = stringResource(R.string.docs_reader_empty_body),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            textAlign = TextAlign.Center,
                        )
                    }
                }

                else -> {
                    TownReadableContainer(modifier = Modifier.fillMaxSize()) {
                        DocumentContentBody(
                            ui = ui,
                            content = content,
                            latestVersionId = versions.firstOrNull()?.id.orEmpty(),
                            onLoadSignedHtmlPreview = { verId ->
                                controller.loadHtmlPreviewSession(docId, verId)
                            },
                            onCopyCode = {
                                onShowToast(copiedMsg, false)
                            },
                            onShareCopy = { triggerShare() },
                        )
                    }
                }
            }
        }
    }

    // Versions & History sheet
    if (versionsSheetOpen) {
        DocVersionsAndHistorySheet(
            versions = versions,
            history = history,
            viewingVersionId = ui.viewingVersion?.id,
            loadingVersionId = ui.loadingVersionId,
            restoringHistoryId = ui.restoringHistoryId,
            onViewVersion = { ver ->
                controller.loadVersionContent(ver) {
                    versionsSheetOpen = false
                }
            },
            onRequestRestore = { entry ->
                versionsSheetOpen = false
                restoreConfirmTarget = entry
            },
            onDismiss = { versionsSheetOpen = false },
        )
    }

    // Restore history confirmation sheet
    restoreConfirmTarget?.let { entry ->
        TownModalSheet(
            onDismissRequest = { restoreConfirmTarget = null },
            title = stringResource(R.string.docs_history_restore_confirm_title, entry.persistedSeq),
            subtitle = stringResource(R.string.docs_history_restore_confirm_body),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                TownPrimaryButton(
                    label = stringResource(R.string.docs_history_restore_confirm_btn),
                    loading = ui.restoringHistoryId == entry.id,
                    onClick = {
                        restoreConfirmTarget = null
                        controller.restoreHistory(docId, entry)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = { restoreConfirmTarget = null },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Comments sheet
    if (commentsSheetOpen) {
        DocCommentsSheet(
            threads = comments,
            busy = ui.commentBusy,
            onCreateThread = { body, clear ->
                controller.createCommentThread(docId, body, onCreated = clear)
            },
            onReplyThread = { threadId, body, clear ->
                controller.replyCommentThread(threadId, body, onReplied = clear)
            },
            onSetResolved = { threadId, resolved ->
                controller.setCommentThreadResolved(threadId, resolved)
            },
            onDismiss = { commentsSheetOpen = false },
        )
    }

    // Overflow options sheet
    if (optionsSheetOpen) {
        TownModalSheet(
            onDismissRequest = { optionsSheetOpen = false },
            title = ui.title.ifBlank { stringResource(R.string.docs_reader_title) },
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                TownSecondaryButton(
                    label = stringResource(R.string.docs_reader_versions_btn, totalHistoryCount),
                    leadingIconRes = R.drawable.ic_town_refresh,
                    onClick = {
                        optionsSheetOpen = false
                        versionsSheetOpen = true
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.docs_reader_comments_btn, comments.size),
                    leadingIconRes = R.drawable.ic_town_rooms,
                    onClick = {
                        optionsSheetOpen = false
                        commentsSheetOpen = true
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.docs_reader_share_btn),
                    leadingIconRes = R.drawable.ic_town_send_up,
                    enabled = content != null && !ui.sharing,
                    onClick = {
                        optionsSheetOpen = false
                        triggerShare()
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.docs_row_action_rename),
                    leadingIconRes = R.drawable.ic_town_compose,
                    onClick = {
                        optionsSheetOpen = false
                        renameDraft = ui.title
                        renameSheetOpen = true
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownDestructiveButton(
                    label = stringResource(R.string.docs_row_action_delete),
                    leadingIconRes = R.drawable.ic_town_trash,
                    onClick = {
                        optionsSheetOpen = false
                        deleteSheetOpen = true
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Rename sheet
    if (renameSheetOpen) {
        TownModalSheet(
            onDismissRequest = { renameSheetOpen = false },
            title = stringResource(R.string.docs_rename_sheet_title),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                TownTextField(
                    value = renameDraft,
                    onValueChange = { renameDraft = it },
                    label = stringResource(R.string.docs_title_label),
                    placeholder = stringResource(R.string.docs_rename_placeholder),
                    singleLine = true,
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(
                        onDone = {
                            if (renameDraft.isNotBlank()) {
                                val next = renameDraft.trim()
                                renameSheetOpen = false
                                controller.renameDocument(docId, next)
                            }
                        },
                    ),
                )
                TownPrimaryButton(
                    label = stringResource(R.string.docs_rename_submit),
                    enabled = renameDraft.isNotBlank() && !ui.mutating,
                    loading = ui.mutating,
                    onClick = {
                        val next = renameDraft.trim()
                        renameSheetOpen = false
                        controller.renameDocument(docId, next)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Delete confirm sheet
    if (deleteSheetOpen) {
        TownModalSheet(
            onDismissRequest = { deleteSheetOpen = false },
            title = stringResource(R.string.docs_delete_confirm_title, ui.title),
            subtitle = stringResource(R.string.docs_delete_confirm_body),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                TownDestructiveButton(
                    label = stringResource(R.string.docs_delete_confirm_btn),
                    leadingIconRes = R.drawable.ic_town_trash,
                    loading = ui.mutating,
                    onClick = {
                        deleteSheetOpen = false
                        controller.deleteDocument(docId, onDeleted = onDeleted)
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                TownSecondaryButton(
                    label = stringResource(R.string.common_cancel),
                    onClick = { deleteSheetOpen = false },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun DocumentContentBody(
    ui: DocReaderUiState,
    content: DocContentDto,
    latestVersionId: String,
    onLoadSignedHtmlPreview: (versionId: String) -> Unit,
    onCopyCode: () -> Unit,
    onShareCopy: () -> Unit,
) {
    val colors = TownTheme.colors
    when (ui.mediaKind) {
        DocMediaKind.MARKDOWN -> {
            if (content.text.isBlank()) {
                Box(
                    modifier = Modifier.fillMaxSize().padding(32.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    Text(
                        text = stringResource(R.string.docs_reader_empty_body),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                }
            } else {
                val mdStyle = TownMarkdownDefaults.peer().copy(surface = colors.canvasFlush)
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(rememberScrollState())
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                ) {
                    TownMarkdown(
                        markdown = content.text,
                        style = mdStyle,
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Spacer(Modifier.height(24.dp))
                }
            }
        }

        DocMediaKind.CODE -> {
            val langLabel = remember(content.filename, ui.title, ui.detail?.document?.format) {
                DocContentClassifier.codeLanguageLabel(
                    filename = content.filename.ifBlank { ui.title },
                    format = ui.detail?.document?.format,
                )
            }
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 14.dp),
            ) {
                DocumentCodePlate(
                    code = content.text,
                    languageLabel = langLabel,
                    onCopied = onCopyCode,
                )
                Spacer(Modifier.height(24.dp))
            }
        }

        DocMediaKind.IMAGE -> {
            DocumentImageView(
                docId = ui.docId,
                title = ui.title,
                content = content,
                sharing = ui.sharing,
                onShare = onShareCopy,
            )
        }

        DocMediaKind.HTML -> {
            DocumentHtmlView(
                content = content,
                previewSession = ui.previewSession,
                previewLoading = ui.previewLoading,
                previewError = ui.previewError,
                versionIdForPreview = content.versionId.ifBlank { latestVersionId },
                onLoadSignedPreview = onLoadSignedHtmlPreview,
                onCopySource = onCopyCode,
            )
        }

        DocMediaKind.BINARY -> {
            DocumentBinaryCard(
                title = ui.title,
                content = content,
                sharing = ui.sharing,
                onShare = onShareCopy,
            )
        }
    }
}

@Composable
private fun DocumentCodePlate(
    code: String,
    languageLabel: String,
    onCopied: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    @Suppress("DEPRECATION")
    val clipboard = LocalClipboardManager.current
    var copied by remember(code) { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1_500)
            copied = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .border(0.75.dp, colors.codePlateBorder, TownTheme.shapes.card)
            .background(colors.codePlateBg),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .background(colors.codePlateHeader)
                .padding(start = 12.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = languageLabel,
                style = TownTheme.typography.badge,
                color = colors.codePlateMuted,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            Row(
                modifier = Modifier
                    .heightIn(min = 36.dp)
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(
                        role = Role.Button,
                        onClickLabel = stringResource(R.string.docs_reader_copy_code_a11y),
                    ) {
                        clipboard.setText(AnnotatedString(code))
                        haptics?.confirm()
                        copied = true
                        onCopied()
                    }
                    .padding(horizontal = 10.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp),
            ) {
                TownIcon(
                    resId = if (copied) R.drawable.ic_town_check else R.drawable.ic_town_copy,
                    contentDescription = null,
                    size = 14.dp,
                    tint = colors.codePlateMuted,
                )
                Text(
                    text = stringResource(if (copied) R.string.common_copied else R.string.docs_reader_copy_code),
                    style = TownTheme.typography.badge,
                    color = colors.codePlateMuted,
                )
            }
        }
        Text(
            text = code,
            style = TownTheme.typography.code.copy(fontSize = 12.sp, lineHeight = 18.sp),
            color = colors.codePlateInk,
            softWrap = false,
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 12.dp, vertical = 12.dp),
        )
    }
}

@Composable
private fun DocumentImageView(
    docId: String,
    title: String,
    content: DocContentDto,
    sharing: Boolean,
    onShare: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val localPath = content.localPath
    val fallbackUrl = remember(docId, content.versionId) {
        if (content.versionId.isNotBlank()) {
            "/v0/document-versions/${content.versionId}/content"
        } else {
            "/v0/documents/$docId/downloads"
        }
    }
    val cacheKey = localPath.ifBlank { fallbackUrl }

    var bitmap by remember(cacheKey) {
        mutableStateOf(
            if (localPath.isNotBlank()) {
                AttachmentImageLoader.cachedLocalFile(localPath, ATTACHMENT_THUMB_MAX_SIDE)
            } else {
                AttachmentImageLoader.cached(fallbackUrl, ATTACHMENT_THUMB_MAX_SIDE)
            },
        )
    }
    var failed by remember(cacheKey) { mutableStateOf(false) }
    var attempt by remember(cacheKey) { mutableIntStateOf(0) }
    var lightboxOpen by remember(cacheKey) { mutableStateOf(false) }

    LaunchedEffect(cacheKey, attempt) {
        if (bitmap != null) return@LaunchedEffect
        failed = false
        val result = if (localPath.isNotBlank()) {
            AttachmentImageLoader.loadLocalFile(localPath, ATTACHMENT_THUMB_MAX_SIDE)
        } else {
            AttachmentImageLoader.load(fallbackUrl, ATTACHMENT_THUMB_MAX_SIDE, forceRefresh = attempt > 0)
        }
        result
            .onSuccess { bitmap = it }
            .onFailure { failed = true }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        val loaded = bitmap
        if (loaded != null) {
            val ratio = (loaded.width.toFloat() / loaded.height.coerceAtLeast(1)).coerceIn(0.45f, 2.4f)
            Image(
                bitmap = loaded,
                contentDescription = title,
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 460.dp)
                    .aspectRatio(ratio)
                    .clip(TownTheme.shapes.card)
                    .background(colors.muted)
                    .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                    .clickable(role = Role.Button) {
                        haptics?.tick()
                        lightboxOpen = true
                    },
            )
            Text(
                text = stringResource(R.string.docs_reader_image_tap_hint),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        } else {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(220.dp)
                    .clip(TownTheme.shapes.card)
                    .background(colors.muted)
                    .then(
                        if (failed) Modifier.clickable(role = Role.Button) { attempt++ } else Modifier,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                if (failed) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.padding(16.dp),
                    ) {
                        TownIcon(resId = R.drawable.ic_town_image, contentDescription = null, size = 24.dp, tint = colors.inkMuted)
                        Text(
                            text = stringResource(R.string.docs_reader_image_failed),
                            style = TownTheme.typography.meta,
                            color = colors.inkMuted,
                            textAlign = TextAlign.Center,
                        )
                    }
                } else {
                    CircularProgressIndicator(
                        modifier = Modifier.size(22.dp),
                        strokeWidth = 2.dp,
                        color = colors.inkMuted,
                    )
                }
            }
        }
    }

    if (lightboxOpen) {
        TownImageLightbox(
            title = title,
            preview = bitmap,
            cacheKey = cacheKey,
            initialFull = remember(cacheKey) {
                if (localPath.isNotBlank()) {
                    AttachmentImageLoader.cachedLocalFile(localPath, ATTACHMENT_FULL_MAX_SIDE)
                } else {
                    AttachmentImageLoader.cached(fallbackUrl, ATTACHMENT_FULL_MAX_SIDE)
                }
            },
            loadFull = {
                if (localPath.isNotBlank()) {
                    AttachmentImageLoader.loadLocalFile(localPath, ATTACHMENT_FULL_MAX_SIDE)
                } else {
                    AttachmentImageLoader.load(fallbackUrl, ATTACHMENT_FULL_MAX_SIDE)
                }
            },
            isSharing = sharing,
            onShare = onShare,
            onDismiss = { lightboxOpen = false },
        )
    }
}

@Composable
private fun DocumentHtmlView(
    content: DocContentDto,
    previewSession: dev.oldwinter.lingerx.core.DocPreviewSessionDto?,
    previewLoading: Boolean,
    previewError: String?,
    versionIdForPreview: String,
    onLoadSignedPreview: (String) -> Unit,
    onCopySource: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var mode by remember(content.versionId) { mutableStateOf("preview") }
    val htmlToRender = previewSession?.html?.takeIf { it.isNotBlank() } ?: content.text

    Column(
        modifier = Modifier
            .fillMaxSize()
            .padding(horizontal = 16.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownSegmentedPill(
                options = listOf(
                    "preview" to stringResource(R.string.docs_reader_html_tab_preview),
                    "source" to stringResource(R.string.docs_reader_html_tab_source),
                ),
                selectedKey = mode,
                onSelect = { mode = it },
                width = 148.dp,
            )
            Spacer(Modifier.weight(1f))
            if (versionIdForPreview.isNotBlank()) {
                ReaderToolbarChip(
                    label = stringResource(
                        if (previewSession != null) {
                            R.string.docs_reader_html_signed_active
                        } else {
                            R.string.docs_reader_html_signed_btn
                        },
                    ),
                    iconRes = R.drawable.ic_town_shield,
                    loading = previewLoading,
                    enabled = !previewLoading,
                    onClick = {
                        haptics?.tick()
                        onLoadSignedPreview(versionIdForPreview)
                    },
                )
            }
        }

        if (!previewError.isNullOrBlank()) {
            ReaderNoticeBanner(message = previewError, isError = true)
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted)
                .padding(horizontal = 10.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            TownIcon(
                resId = R.drawable.ic_town_shield,
                contentDescription = null,
                size = 14.dp,
                tint = colors.inkMuted,
            )
            Text(
                text = stringResource(R.string.docs_reader_html_sandbox_notice),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkMuted,
            )
        }

        if (mode == "source") {
            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
            ) {
                DocumentCodePlate(
                    code = htmlToRender,
                    languageLabel = "HTML",
                    onCopied = onCopySource,
                )
            }
        } else {
            SandboxedDocumentHtmlWebView(
                html = htmlToRender,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            )
        }
    }
}

/**
 * Sandboxed HTML document renderer enforcing the same WebView security policy as
 * HtmlFragmentPreviewSheet: JavaScript disabled, file/content access disabled,
 * network loads blocked, and navigation/subresources gated by HtmlFragmentSandboxPolicy.
 */
@Composable
private fun SandboxedDocumentHtmlWebView(
    html: String,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    DisposableEffect(Unit) {
        onDispose {
            webViewRef?.apply {
                stopLoading()
                loadUrl("about:blank")
                destroy()
            }
            webViewRef = null
        }
    }

    Box(
        modifier = modifier
            .clip(TownTheme.shapes.card)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .background(colors.surface),
    ) {
        AndroidView(
            factory = { ctx ->
                WebView(ctx).apply {
                    layoutParams = ViewGroup.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT,
                    )
                    configureSandboxedDocWebView(this)
                    tag = html
                    loadDataWithBaseURL("about:blank", html, "text/html", "utf-8", null)
                    webViewRef = this
                }
            },
            update = { view ->
                if (view.tag != html) {
                    view.tag = html
                    view.loadDataWithBaseURL("about:blank", html, "text/html", "utf-8", null)
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
    }
}

private fun configureSandboxedDocWebView(webView: WebView) {
    webView.settings.apply {
        javaScriptEnabled = false
        allowFileAccess = false
        allowContentAccess = false
        @Suppress("DEPRECATION")
        allowFileAccessFromFileURLs = false
        @Suppress("DEPRECATION")
        allowUniversalAccessFromFileURLs = false
        domStorageEnabled = false
        @Suppress("DEPRECATION")
        databaseEnabled = false
        setGeolocationEnabled(false)
        blockNetworkLoads = true
        blockNetworkImage = true
        loadsImagesAutomatically = false
        cacheMode = WebSettings.LOAD_NO_CACHE
        builtInZoomControls = true
        displayZoomControls = false
        setSupportMultipleWindows(false)
    }
    webView.webViewClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
            val targetUrl = request?.url?.toString()
            return !HtmlFragmentSandboxPolicy.allowNavigation(targetUrl)
        }

        override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
            val reqUrl = request?.url?.toString()
            if (HtmlFragmentSandboxPolicy.allowSubresource(reqUrl)) {
                return null
            }
            return WebResourceResponse(
                "text/plain",
                "utf-8",
                403,
                "Blocked",
                emptyMap(),
                ByteArrayInputStream(ByteArray(0)),
            )
        }
    }
}

@Composable
private fun DocumentBinaryCard(
    title: String,
    content: DocContentDto,
    sharing: Boolean,
    onShare: () -> Unit,
) {
    val colors = TownTheme.colors
    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(24.dp),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .clip(TownTheme.shapes.card)
                .background(colors.surface)
                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                .padding(20.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Box(
                modifier = Modifier
                    .size(48.dp)
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.muted),
                contentAlignment = Alignment.Center,
            ) {
                TownIcon(resId = R.drawable.ic_town_folder, contentDescription = null, size = 22.dp, tint = colors.inkSecondary)
            }
            Text(
                text = title.ifBlank { stringResource(R.string.docs_reader_binary_title) },
                style = TownTheme.typography.cardTitle,
                color = colors.ink,
                textAlign = TextAlign.Center,
            )
            Text(
                text = stringResource(
                    R.string.docs_reader_binary_meta,
                    content.mime.ifBlank { "application/octet-stream" },
                    formatAttachmentSize(content.sizeBytes),
                ),
                style = TownTheme.typography.badge.tabular(),
                color = colors.inkMuted,
            )
            Text(
                text = stringResource(R.string.docs_reader_binary_hint),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
                textAlign = TextAlign.Center,
            )
            Spacer(Modifier.height(4.dp))
            TownPrimaryButton(
                label = stringResource(R.string.docs_reader_share_btn),
                leadingIconRes = R.drawable.ic_town_send_up,
                loading = sharing,
                onClick = onShare,
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

// --- Versions & History Sheet ---

@Composable
private fun DocVersionsAndHistorySheet(
    versions: List<DocVersionDto>,
    history: List<DocHistoryEntryDto>,
    viewingVersionId: String?,
    loadingVersionId: String?,
    restoringHistoryId: String?,
    onViewVersion: (DocVersionDto) -> Unit,
    onRequestRestore: (DocHistoryEntryDto) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val justNowLabel = stringResource(R.string.common_just_now)

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.docs_versions_sheet_title),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 520.dp)
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = stringResource(R.string.docs_versions_section, versions.size),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            if (versions.isEmpty()) {
                Text(
                    text = stringResource(R.string.docs_versions_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                versions.forEach { ver ->
                    val isViewing = viewingVersionId == ver.id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text(
                                text = stringResource(
                                    R.string.docs_version_row_title,
                                    ver.versionNumber,
                                    ver.filename.ifBlank { ver.id },
                                ),
                                style = TownTheme.typography.rowTitle.copy(fontSize = 14.sp),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val ts = formatCompactTimestamp(ver.createdAt, justNowLabel = justNowLabel)
                            val meta = stringResource(
                                R.string.docs_version_row_meta,
                                ver.source.ifBlank { "file" },
                                formatAttachmentSize(ver.sizeBytes),
                            )
                            Text(
                                text = if (ts.isNotBlank()) "$meta · $ts" else meta,
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                        if (isViewing) {
                            TownBadge(
                                label = stringResource(R.string.docs_version_viewing_badge),
                                dotColor = colors.infoDot,
                            )
                        } else {
                            ReaderToolbarChip(
                                label = stringResource(R.string.docs_version_view_btn),
                                loading = loadingVersionId == ver.id,
                                enabled = loadingVersionId == null,
                                onClick = { onViewVersion(ver) },
                            )
                        }
                    }
                }
            }

            TownHairline(color = colors.borderHairline)

            Text(
                text = stringResource(R.string.docs_history_section, history.size),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
            )
            if (history.isEmpty()) {
                Text(
                    text = stringResource(R.string.docs_history_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            } else {
                history.forEach { entry ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.card)
                            .background(colors.muted)
                            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text(
                                text = stringResource(
                                    R.string.docs_history_row_title,
                                    entry.persistedSeq,
                                    entry.trigger.ifBlank { "checkpoint" },
                                ),
                                style = TownTheme.typography.rowTitle.copy(fontSize = 14.sp),
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            val ts = formatCompactTimestamp(entry.createdAt, justNowLabel = justNowLabel)
                            val actor = entry.createdBy.displayName.ifBlank { entry.createdBy.actorId }
                            val sub = listOf(actor, ts).filter { it.isNotBlank() }.joinToString(" · ")
                            if (sub.isNotBlank()) {
                                Text(
                                    text = sub,
                                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                    color = colors.inkMuted,
                                    maxLines = 1,
                                )
                            }
                        }
                        ReaderToolbarChip(
                            label = stringResource(R.string.docs_history_restore_btn),
                            loading = restoringHistoryId == entry.id,
                            enabled = restoringHistoryId == null,
                            onClick = { onRequestRestore(entry) },
                        )
                    }
                }
            }
        }
    }
}

// --- Comments Sheet ---

@Composable
private fun DocCommentsSheet(
    threads: List<DocCommentThreadDto>,
    busy: Boolean,
    onCreateThread: (body: String, onClear: () -> Unit) -> Unit,
    onReplyThread: (threadId: String, body: String, onClear: () -> Unit) -> Unit,
    onSetResolved: (threadId: String, resolved: Boolean) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val justNowLabel = stringResource(R.string.common_just_now)
    var newCommentDraft by remember { mutableStateOf("") }
    var replyingThreadId by remember { mutableStateOf<String?>(null) }
    var replyDraft by remember { mutableStateOf("") }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.docs_comments_sheet_title, threads.size),
    ) {
        Column(
            modifier = Modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (threads.isEmpty()) {
                    Text(
                        text = stringResource(R.string.docs_comments_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                    )
                } else {
                    threads.forEach { thread ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(TownTheme.shapes.card)
                                .background(colors.muted)
                                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                                .padding(12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                TownBadge(
                                    label = stringResource(
                                        if (thread.resolved) {
                                            R.string.docs_comments_status_resolved
                                        } else {
                                            R.string.docs_comments_status_open
                                        },
                                    ),
                                    dotColor = if (thread.resolved) colors.successDot else colors.infoDot,
                                )
                                ReaderToolbarChip(
                                    label = stringResource(
                                        if (thread.resolved) {
                                            R.string.docs_comments_reopen_btn
                                        } else {
                                            R.string.docs_comments_resolve_btn
                                        },
                                    ),
                                    enabled = !busy,
                                    onClick = {
                                        haptics?.tick()
                                        onSetResolved(thread.id, !thread.resolved)
                                    },
                                )
                            }

                            thread.comments.forEachIndexed { idx, cm ->
                                if (idx > 0) TownHairline(color = colors.dividerInset)
                                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = cm.author.displayName.ifBlank { cm.author.id },
                                            style = TownTheme.typography.badge,
                                            color = colors.inkSecondary,
                                        )
                                        val ts = formatCompactTimestamp(cm.createdAt, justNowLabel = justNowLabel)
                                        if (ts.isNotBlank()) {
                                            Text(
                                                text = ts,
                                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                                color = colors.inkSubtle,
                                            )
                                        }
                                    }
                                    Text(
                                        text = cm.body,
                                        style = TownTheme.typography.body.copy(fontSize = 13.5.sp),
                                        color = colors.ink,
                                    )
                                }
                            }

                            if (replyingThreadId == thread.id) {
                                TownTextField(
                                    value = replyDraft,
                                    onValueChange = { replyDraft = it },
                                    placeholder = stringResource(R.string.docs_comments_reply_placeholder),
                                    singleLine = false,
                                    maxLines = 3,
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    TownPrimaryButton(
                                        label = stringResource(R.string.docs_comments_reply_btn),
                                        enabled = replyDraft.isNotBlank() && !busy,
                                        loading = busy,
                                        onClick = {
                                            val text = replyDraft.trim()
                                            onReplyThread(thread.id, text) {
                                                replyDraft = ""
                                                replyingThreadId = null
                                            }
                                        },
                                        modifier = Modifier.weight(1f),
                                    )
                                    TownSecondaryButton(
                                        label = stringResource(R.string.common_cancel),
                                        onClick = {
                                            replyDraft = ""
                                            replyingThreadId = null
                                        },
                                    )
                                }
                            } else {
                                ReaderToolbarChip(
                                    label = stringResource(R.string.docs_comments_reply_btn),
                                    enabled = !busy,
                                    onClick = {
                                        haptics?.tick()
                                        replyingThreadId = thread.id
                                        replyDraft = ""
                                    },
                                )
                            }
                        }
                    }
                }
            }

            TownHairline(color = colors.borderHairline)

            TownTextField(
                value = newCommentDraft,
                onValueChange = { newCommentDraft = it },
                placeholder = stringResource(R.string.docs_comments_new_placeholder),
                singleLine = false,
                maxLines = 3,
            )
            TownPrimaryButton(
                label = stringResource(R.string.docs_comments_post_btn),
                enabled = newCommentDraft.isNotBlank() && !busy,
                loading = busy,
                onClick = {
                    val text = newCommentDraft.trim()
                    onCreateThread(text) {
                        newCommentDraft = ""
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

// --- Shared small reader primitives ---

@Composable
private fun ReaderToolbarChip(
    label: String,
    iconRes: Int? = null,
    destructive: Boolean = false,
    loading: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = TownTheme.colors
    val shape = RoundedCornerShape(8.dp)
    val bg = if (destructive) colors.dangerSoft else colors.muted
    val fg = if (destructive) colors.danger else colors.ink
    val borderColor = if (destructive) colors.danger.copy(alpha = 0.25f) else colors.borderHairline
    Row(
        modifier = Modifier
            .heightIn(min = 34.dp)
            .clip(shape)
            .background(if (enabled) bg else bg.copy(alpha = 0.5f))
            .border(0.75.dp, borderColor, shape)
            .clickable(enabled = enabled, role = Role.Button, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(13.dp),
                strokeWidth = 1.6.dp,
                color = fg,
            )
        } else if (iconRes != null) {
            TownIcon(resId = iconRes, contentDescription = null, size = 14.dp, tint = fg)
        }
        Text(
            text = label,
            style = TownTheme.typography.badge,
            color = fg,
            maxLines = 1,
        )
    }
}

@Composable
private fun ReaderNoticeBanner(
    message: String,
    isError: Boolean,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
) {
    val colors = TownTheme.colors
    val bg = if (isError) colors.dangerSoft else colors.warnSoft
    val fg = if (isError) colors.danger else colors.warnText
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(bg)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TownIcon(
            resId = if (isError) R.drawable.ic_town_alert else R.drawable.ic_town_info,
            contentDescription = null,
            size = 15.dp,
            tint = fg,
        )
        Text(
            text = message,
            style = TownTheme.typography.meta,
            color = fg,
            modifier = Modifier.weight(1f),
        )
        if (!actionLabel.isNullOrBlank() && onAction != null) {
            Text(
                text = actionLabel,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = fg,
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .clickable(role = Role.Button, onClick = onAction)
                    .padding(horizontal = 8.dp, vertical = 4.dp),
            )
        }
    }
}
