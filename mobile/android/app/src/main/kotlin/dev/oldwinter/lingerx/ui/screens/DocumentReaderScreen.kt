package dev.oldwinter.lingerx.ui.screens

import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imeNestedScroll
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.boundsInWindow
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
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
import dev.oldwinter.lingerx.core.DocEditSupport
import dev.oldwinter.lingerx.core.DocEditorSessionState
import dev.oldwinter.lingerx.core.DocHistoryEntryDto
import dev.oldwinter.lingerx.core.DocMediaKind
import dev.oldwinter.lingerx.core.DocReaderUiState
import dev.oldwinter.lingerx.core.DocVersionDto
import dev.oldwinter.lingerx.core.DocsController
import dev.oldwinter.lingerx.core.HtmlFragmentSandboxPolicy
import dev.oldwinter.lingerx.core.formatAttachmentSize
import dev.oldwinter.lingerx.ui.components.PredictiveBackContainer
import dev.oldwinter.lingerx.ui.components.TownBadge
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownCompactIconButton
import dev.oldwinter.lingerx.ui.components.TownConfirmSheet
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.components.TownImageLightbox
import dev.oldwinter.lingerx.ui.components.TownMarkdown
import dev.oldwinter.lingerx.ui.components.TownMarkdownDefaults
import dev.oldwinter.lingerx.ui.components.TownModalSheet
import dev.oldwinter.lingerx.ui.components.TownNoticeBanner
import dev.oldwinter.lingerx.ui.components.TownPrimaryButton
import dev.oldwinter.lingerx.ui.components.TownReadableContainer
import dev.oldwinter.lingerx.ui.components.TownSegmentedPill
import dev.oldwinter.lingerx.ui.components.TownSheetActionRow
import dev.oldwinter.lingerx.ui.components.TownTabletopLayout
import dev.oldwinter.lingerx.ui.components.TownTextField
import dev.oldwinter.lingerx.ui.components.TownTwoPaneLayout
import dev.oldwinter.lingerx.ui.components.formatCompactTimestamp
import dev.oldwinter.lingerx.ui.theme.DisplayPostureState
import dev.oldwinter.lingerx.ui.theme.FoldablePosturePolicy
import dev.oldwinter.lingerx.ui.theme.LocalDisplayPosture
import dev.oldwinter.lingerx.ui.theme.TownColors
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import kotlinx.coroutines.delay
import java.io.ByteArrayInputStream
import java.util.Locale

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
    val posture = LocalDisplayPosture.current
    val context = LocalContext.current
    val density = LocalDensity.current
    val ui by controller.readerState.collectAsState()
    val editorSessions by controller.editorSessions.collectAsState()
    val session = editorSessions[docId] ?: DocEditorSessionState()

    var versionsSheetOpen by remember(docId) { mutableStateOf(false) }
    var commentsSheetOpen by remember(docId) { mutableStateOf(false) }
    var renameSheetOpen by remember(docId) { mutableStateOf(false) }
    var deleteSheetOpen by remember(docId) { mutableStateOf(false) }
    var optionsSheetOpen by remember(docId) { mutableStateOf(false) }
    var restoreConfirmTarget by remember(docId) { mutableStateOf<DocHistoryEntryDto?>(null) }
    var renameDraft by remember(docId) { mutableStateOf("") }

    val isEditing = session.isEditing
    val editDraft = session.editDraft
    val editorTab = session.editorTab
    val isDirty = session.isDirty
    var discardConfirmOpen by remember(docId) { mutableStateOf(false) }
    var pendingReloadReset by remember(docId) { mutableStateOf(false) }

    // P1-7: Skip redundant reload when re-entering composition across a foldable posture/width
    // transition while this document already has an active session in DocsController.
    LaunchedEffect(docId) {
        val hasActiveSession = controller.editorSessions.value.containsKey(docId)
        val cur = controller.readerState.value
        val alreadyHydrated = cur.docId == docId && cur.detail != null && cur.effectiveContent != null && !cur.loading
        val activeEdit = controller.editorSessions.value[docId]?.isEditing == true
        if (!(hasActiveSession && (alreadyHydrated || activeEdit))) {
            controller.updateEditorSession(docId) { it }
            controller.loadDocument(docId, initialTitle)
        }
    }

    val detail = ui.detail?.takeIf { it.docId == docId || it.docId.isBlank() }
    val doc = detail?.document
    val content = ui.effectiveContent
    val versions = detail?.versions.orEmpty()
    val history = detail?.history.orEmpty()
    val comments = detail?.comments.orEmpty()
    val totalHistoryCount = versions.size + history.size
    val canEditOnMobile = DocEditSupport.canEditOnMobile(detail, ui.viewingVersion, ui.mediaKind)
    val isCollaborativeOnly = DocEditSupport.isNativeCollaborativeOnly(detail)

    LaunchedEffect(pendingReloadReset, ui.loading, detail?.effectiveCurrentVersionId(), content?.text) {
        if (pendingReloadReset && !ui.loading && ui.error == null && detail != null) {
            val fresh = content?.text.orEmpty()
            controller.updateEditorSession(docId) { cur ->
                cur.copy(editBaseline = fresh, editDraft = fresh)
            }
            pendingReloadReset = false
        }
    }

    fun exitDocumentScreen() {
        controller.clearEditorSession(docId)
        onBack()
    }

    fun enterEditMode() {
        val initialText = content?.text.orEmpty()
        pendingReloadReset = false
        controller.clearSaveError()
        controller.updateEditorSession(docId) { cur ->
            cur.copy(
                isEditing = true,
                editBaseline = initialText,
                editDraft = initialText,
                editorTab = "write",
            )
        }
    }

    fun requestExitEditMode() {
        if (ui.savingContent) return
        if (isDirty) {
            discardConfirmOpen = true
        } else {
            controller.clearSaveError()
            controller.updateEditorSession(docId) { cur -> cur.copy(isEditing = false) }
        }
    }

    BackHandler(enabled = ui.viewingVersion != null && !isEditing) {
        controller.showLatestContent()
    }

    BackHandler(enabled = isEditing) {
        requestExitEditMode()
    }

    val shareChooserTitle = stringResource(R.string.docs_reader_share_chooser)
    val shareEmptyMsg = stringResource(R.string.docs_err_share_empty)
    val shareFailedMsg = stringResource(R.string.docs_err_share_failed)
    val copiedMsg = stringResource(R.string.common_copied)
    val justNowLabel = stringResource(R.string.common_just_now)

    fun triggerShare() {
        haptics?.tick()
        controller.shareCurrentDocumentCopy(
            context = context,
            chooserTitle = shareChooserTitle,
            emptyMessage = shareEmptyMsg,
            failedMessage = shareFailedMsg,
        )
    }

    PredictiveBackContainer(
        enabled = !isEditing && ui.viewingVersion == null,
        onBack = ::exitDocumentScreen,
        modifier = modifier,
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.canvasFlush),
        ) {
        if (isEditing) {
            DocumentEditorSurface(
                title = ui.title.ifBlank { stringResource(R.string.docs_reader_title) },
                mediaKind = ui.mediaKind,
                languageLabel = remember(content?.filename, ui.title, doc?.format) {
                    DocContentClassifier.codeLanguageLabel(
                        filename = content?.filename?.ifBlank { ui.title } ?: ui.title,
                        format = doc?.format,
                    )
                },
                draft = editDraft,
                isDirty = isDirty,
                editorTab = editorTab,
                initialEditorScrollPx = session.editorScrollPx,
                initialPreviewScrollPx = session.previewScrollPx,
                saving = ui.savingContent,
                saveConflict = ui.saveConflict,
                error = ui.error,
                onDraftChange = { next ->
                    controller.updateEditorSession(docId) { cur -> cur.copy(editDraft = next) }
                },
                onSelectTab = { nextTab ->
                    controller.updateEditorSession(docId) { cur -> cur.copy(editorTab = nextTab) }
                },
                onEditorScrollPxChanged = { px ->
                    controller.updateEditorSession(docId) { cur ->
                        if (cur.editorScrollPx == px) cur else cur.copy(editorScrollPx = px)
                    }
                },
                onPreviewScrollPxChanged = { px ->
                    controller.updateEditorSession(docId) { cur ->
                        if (cur.previewScrollPx == px) cur else cur.copy(previewScrollPx = px)
                    }
                },
                onCancel = { requestExitEditMode() },
                onSave = {
                    val draftToSave = editDraft
                    controller.saveDocumentContent(docId = docId, content = draftToSave) {
                        controller.updateEditorSession(docId) { cur ->
                            cur.copy(isEditing = false, editBaseline = draftToSave)
                        }
                    }
                },
                onReloadLatest = {
                    pendingReloadReset = true
                    controller.loadDocument(docId, ui.title)
                },
                modifier = Modifier.fillMaxSize(),
            )
        } else {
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
                        exitDocumentScreen()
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

            // Calm high-frequency reader actions: Edit (when supported), Versions, Comments, Share copy
            // (Rename & Delete live exclusively in the overflow options sheet).
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (canEditOnMobile) {
                    TownCompactButton(
                        label = stringResource(R.string.docs_reader_edit_btn),
                        leadingIconRes = R.drawable.ic_town_compose,
                        primary = true,
                        onClick = { enterEditMode() },
                    )
                }
                TownCompactButton(
                    label = stringResource(R.string.docs_reader_versions_btn, totalHistoryCount),
                    leadingIconRes = R.drawable.ic_town_history,
                    onClick = { versionsSheetOpen = true },
                )
                TownCompactButton(
                    label = stringResource(R.string.docs_reader_comments_btn, comments.size),
                    leadingIconRes = R.drawable.ic_town_rooms,
                    onClick = { commentsSheetOpen = true },
                )
                TownCompactButton(
                    label = stringResource(R.string.docs_reader_share_btn),
                    leadingIconRes = R.drawable.ic_town_send_up,
                    loading = ui.sharing,
                    enabled = content != null && !ui.sharing,
                    onClick = { triggerShare() },
                )
            }

            TownHairline(color = colors.borderHairline)

            if (isCollaborativeOnly) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TownBadge(
                        label = stringResource(R.string.docs_reader_collab_desktop_only),
                        dotColor = colors.infoDot,
                    )
                }
            }

            // Banners: viewing older version, errors, partial errors, truncation
            ui.viewingVersion?.let { ver ->
                TownNoticeBanner(
                    message = stringResource(
                        R.string.docs_reader_viewing_version,
                        ver.versionNumber,
                        ver.filename.ifBlank { ver.id },
                    ),
                    isError = false,
                    isWarning = false,
                    actionLabel = stringResource(R.string.docs_reader_back_to_latest),
                    onAction = { controller.showLatestContent() },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }

            if (!ui.error.isNullOrBlank()) {
                TownNoticeBanner(
                    message = ui.error.orEmpty(),
                    isError = true,
                    actionLabel = stringResource(R.string.common_retry),
                    onAction = { controller.loadDocument(docId, ui.title) },
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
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
                    TownNoticeBanner(
                        message = stringResource(R.string.docs_reader_partial_err_banner, parts),
                        isError = false,
                        isWarning = true,
                        actionLabel = stringResource(R.string.common_retry),
                        onAction = { controller.loadDocument(docId, ui.title) },
                        modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                    )
                }
            }

            if (content?.truncated == true) {
                TownNoticeBanner(
                    message = stringResource(R.string.docs_reader_truncated_banner),
                    isError = false,
                    isWarning = true,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                )
            }

            // Main content area (measured local-coordinate Book / Dual-Pane / Tabletop foldable support)
            var bodyWindowLeftDp by remember { mutableFloatStateOf(0f) }
            var bodyWindowTopDp by remember { mutableFloatStateOf(0f) }
            val onReaderScrollPxChanged: (Int) -> Unit = { px ->
                controller.updateEditorSession(docId) { cur ->
                    if (cur.readerScrollPx == px) cur else cur.copy(readerScrollPx = px)
                }
            }
            BoxWithConstraints(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .onGloballyPositioned { coords ->
                        val bounds = coords.boundsInWindow()
                        bodyWindowLeftDp = with(density) { bounds.left.toDp().value }
                        bodyWindowTopDp = with(density) { bounds.top.toDp().value }
                    },
            ) {
                val tabletopSplit = if (content != null) {
                    FoldablePosturePolicy.computeTabletopSplit(
                        availableHeightDp = maxHeight.value,
                        posture = posture,
                        topInsetDp = bodyWindowTopDp,
                    )
                } else {
                    null
                }
                val splitMetrics = if (tabletopSplit == null) {
                    FoldablePosturePolicy.computeDualPaneSplit(
                        availableWidthDp = maxWidth.value,
                        posture = posture,
                        leadingInsetDp = bodyWindowLeftDp,
                        minPaneDp = 240f,
                    )
                } else {
                    null
                }
                val singlePaneHinge = if (tabletopSplit == null && splitMetrics == null) {
                    FoldablePosturePolicy.computeSinglePaneHingePlacement(
                        availableWidthDp = maxWidth.value,
                        posture = posture,
                        leadingInsetDp = bodyWindowLeftDp,
                    )
                } else {
                    null
                }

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

                    tabletopSplit != null -> {
                        TownTabletopLayout(
                            topHalfHeight = tabletopSplit.leadingPaneDp.dp,
                            hingeGap = tabletopSplit.hingeGapDp.dp,
                            seamColor = colors.canvas,
                            modifier = Modifier.fillMaxSize(),
                            topPane = {
                                TownReadableContainer(modifier = Modifier.fillMaxSize()) {
                                    DocumentContentBody(
                                        ui = ui,
                                        content = content,
                                        latestVersionId = versions.firstOrNull()?.id.orEmpty(),
                                        initialScrollPx = session.readerScrollPx,
                                        onScrollPxChanged = onReaderScrollPxChanged,
                                        onLoadSignedHtmlPreview = { verId ->
                                            controller.loadHtmlPreviewSession(docId, verId)
                                        },
                                        onCopyCode = {
                                            onShowToast(copiedMsg, false)
                                        },
                                        onShareCopy = { triggerShare() },
                                    )
                                }
                            },
                            bottomPane = {
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(colors.canvas)
                                        .verticalScroll(rememberScrollState())
                                        .padding(horizontal = 20.dp, vertical = 14.dp),
                                    verticalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Text(
                                        text = ui.title.ifBlank { stringResource(R.string.docs_reader_title) },
                                        style = TownTheme.typography.cardTitle,
                                        color = colors.ink,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .horizontalScroll(rememberScrollState()),
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        if (canEditOnMobile) {
                                            TownCompactButton(
                                                label = stringResource(R.string.docs_reader_edit_btn),
                                                leadingIconRes = R.drawable.ic_town_compose,
                                                primary = true,
                                                onClick = { enterEditMode() },
                                            )
                                        }
                                        TownCompactButton(
                                            label = stringResource(R.string.docs_reader_versions_btn, totalHistoryCount),
                                            leadingIconRes = R.drawable.ic_town_history,
                                            onClick = { versionsSheetOpen = true },
                                        )
                                        TownCompactButton(
                                            label = stringResource(R.string.docs_reader_comments_btn, comments.size),
                                            leadingIconRes = R.drawable.ic_town_rooms,
                                            onClick = { commentsSheetOpen = true },
                                        )
                                        TownCompactButton(
                                            label = stringResource(R.string.docs_reader_share_btn),
                                            leadingIconRes = R.drawable.ic_town_send_up,
                                            loading = ui.sharing,
                                            enabled = !ui.sharing,
                                            onClick = { triggerShare() },
                                        )
                                    }
                                }
                            },
                        )
                    }

                    splitMetrics != null -> {
                        TownTwoPaneLayout(
                            masterWidth = splitMetrics.leadingPaneDp.dp,
                            dividerWidth = splitMetrics.hingeGapDp.dp,
                            hingeAligned = posture is DisplayPostureState.BookPosture && splitMetrics.avoidsHingeOcclusion,
                            masterPane = {
                                DocumentContentBody(
                                    ui = ui,
                                    content = content,
                                    latestVersionId = versions.firstOrNull()?.id.orEmpty(),
                                    initialScrollPx = session.readerScrollPx,
                                    onScrollPxChanged = onReaderScrollPxChanged,
                                    onLoadSignedHtmlPreview = { verId ->
                                        controller.loadHtmlPreviewSession(docId, verId)
                                    },
                                    onCopyCode = {
                                        onShowToast(copiedMsg, false)
                                    },
                                    onShareCopy = { triggerShare() },
                                )
                            },
                            detailPane = {
                                Column(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .background(colors.canvas)
                                        .verticalScroll(rememberScrollState())
                                        .padding(horizontal = 16.dp, vertical = 14.dp),
                                    verticalArrangement = Arrangement.spacedBy(12.dp),
                                ) {
                                    Text(
                                        text = stringResource(R.string.docs_reader_versions_btn, totalHistoryCount),
                                        style = TownTheme.typography.eyebrow,
                                        color = colors.inkMuted,
                                    )
                                    TownCompactButton(
                                        label = stringResource(R.string.docs_reader_versions_btn, totalHistoryCount),
                                        leadingIconRes = R.drawable.ic_town_history,
                                        fillWidth = true,
                                        onClick = { versionsSheetOpen = true },
                                    )
                                    TownCompactButton(
                                        label = stringResource(R.string.docs_reader_comments_btn, comments.size),
                                        leadingIconRes = R.drawable.ic_town_rooms,
                                        fillWidth = true,
                                        onClick = { commentsSheetOpen = true },
                                    )
                                    if (canEditOnMobile) {
                                        TownPrimaryButton(
                                            label = stringResource(R.string.docs_reader_edit_btn),
                                            leadingIconRes = R.drawable.ic_town_compose,
                                            onClick = { enterEditMode() },
                                            modifier = Modifier.fillMaxWidth(),
                                        )
                                    }
                                }
                            },
                        )
                    }

                    else -> {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(
                                    start = (singlePaneHinge?.startPaddingDp ?: 0f).dp,
                                    end = (singlePaneHinge?.endPaddingDp ?: 0f).dp,
                                ),
                        ) {
                            TownReadableContainer(modifier = Modifier.fillMaxSize()) {
                                DocumentContentBody(
                                    ui = ui,
                                    content = content,
                                    latestVersionId = versions.firstOrNull()?.id.orEmpty(),
                                    initialScrollPx = session.readerScrollPx,
                                    onScrollPxChanged = onReaderScrollPxChanged,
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
        }
    }
    }

    // Discard unsaved edits confirmation sheet
    if (discardConfirmOpen) {
        TownConfirmSheet(
            title = stringResource(R.string.docs_editor_discard_title),
            body = stringResource(R.string.docs_editor_discard_body),
            cancelLabel = stringResource(R.string.docs_editor_keep_editing),
            confirmLabel = stringResource(R.string.docs_editor_discard_btn),
            destructive = true,
            onDismiss = { discardConfirmOpen = false },
            onConfirm = {
                discardConfirmOpen = false
                controller.clearSaveError()
                controller.updateEditorSession(docId) { cur -> cur.copy(isEditing = false) }
            },
        )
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
        val restoring = ui.restoringHistoryId == entry.id
        TownConfirmSheet(
            title = stringResource(R.string.docs_history_restore_confirm_title, entry.persistedSeq),
            body = stringResource(R.string.docs_history_restore_confirm_body),
            confirmLabel = stringResource(R.string.docs_history_restore_confirm_btn),
            loading = restoring,
            onDismiss = { if (!restoring) restoreConfirmTarget = null },
            onConfirm = {
                controller.restoreHistory(docId, entry) {
                    restoreConfirmTarget = null
                }
            },
        )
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

    // Overflow options sheet: Rename & destructive Delete live exclusively here
    if (optionsSheetOpen) {
        TownModalSheet(
            onDismissRequest = { optionsSheetOpen = false },
            title = ui.title.ifBlank { stringResource(R.string.docs_reader_title) },
            contentPadding = PaddingValues(vertical = 8.dp),
        ) {
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_compose,
                label = stringResource(R.string.docs_row_action_rename),
                showChevron = false,
                onClick = {
                    optionsSheetOpen = false
                    renameDraft = ui.title
                    renameSheetOpen = true
                },
            )
            TownHairline(startInset = 62.dp)
            TownSheetActionRow(
                iconRes = R.drawable.ic_town_trash,
                label = stringResource(R.string.docs_row_action_delete),
                destructive = true,
                showChevron = false,
                onClick = {
                    optionsSheetOpen = false
                    deleteSheetOpen = true
                },
            )
        }
    }

    // Rename sheet
    if (renameSheetOpen) {
        TownModalSheet(
            onDismissRequest = { if (!ui.mutating) renameSheetOpen = false },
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
                            if (renameDraft.isNotBlank() && !ui.mutating) {
                                val next = renameDraft.trim()
                                controller.renameDocument(docId, next) {
                                    renameSheetOpen = false
                                }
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
                        controller.renameDocument(docId, next) {
                            renameSheetOpen = false
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }

    // Delete confirm sheet
    if (deleteSheetOpen) {
        TownConfirmSheet(
            title = stringResource(R.string.docs_delete_confirm_title, ui.title),
            body = stringResource(R.string.docs_delete_confirm_body),
            confirmLabel = stringResource(R.string.docs_delete_confirm_btn),
            destructive = true,
            loading = ui.mutating,
            onDismiss = { if (!ui.mutating) deleteSheetOpen = false },
            onConfirm = {
                controller.deleteDocument(docId) {
                    deleteSheetOpen = false
                    controller.clearEditorSession(docId)
                    onDeleted()
                }
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun DocumentEditorSurface(
    title: String,
    mediaKind: DocMediaKind,
    languageLabel: String,
    draft: String,
    isDirty: Boolean,
    editorTab: String,
    initialEditorScrollPx: Int,
    initialPreviewScrollPx: Int,
    saving: Boolean,
    saveConflict: Boolean,
    error: String?,
    onDraftChange: (String) -> Unit,
    onSelectTab: (String) -> Unit,
    onEditorScrollPxChanged: (Int) -> Unit,
    onPreviewScrollPxChanged: (Int) -> Unit,
    onCancel: () -> Unit,
    onSave: () -> Unit,
    onReloadLatest: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val posture = LocalDisplayPosture.current
    val density = LocalDensity.current
    val isMarkdown = mediaKind == DocMediaKind.MARKDOWN
    val lineCount = remember(draft) {
        if (draft.isEmpty()) 0 else draft.count { it == '\n' } + 1
    }
    val charCount = draft.length
    var editorWindowLeftDp by remember { mutableFloatStateOf(0f) }

    BoxWithConstraints(
        modifier = modifier.onGloballyPositioned { coords ->
            editorWindowLeftDp = with(density) { coords.boundsInWindow().left.toDp().value }
        },
    ) {
        val splitMetrics = if (isMarkdown) {
            FoldablePosturePolicy.computeDualPaneSplit(
                availableWidthDp = maxWidth.value,
                posture = posture,
                leadingInsetDp = editorWindowLeftDp,
                minPaneDp = 240f,
            )
        } else {
            null
        }
        val isDualPaneMarkdown = isMarkdown && splitMetrics != null
        val singlePaneHinge = if (!isDualPaneMarkdown) {
            FoldablePosturePolicy.computeSinglePaneHingePlacement(
                availableWidthDp = maxWidth.value,
                posture = posture,
                leadingInsetDp = editorWindowLeftDp,
            )
        } else {
            null
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .background(colors.canvasFlush)
                .navigationBarsPadding()
                .imePadding(),
        ) {
            // Focused editorial top bar: Cancel, Title + Dirty indicator, Save
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.canvasFlush)
                    .statusBarsPadding()
                    .padding(start = 4.dp, end = 12.dp, top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                TownCompactIconButton(
                    iconRes = R.drawable.ic_town_close,
                    contentDescription = stringResource(R.string.docs_editor_cancel_a11y),
                    tint = colors.inkSecondary,
                    onClick = {
                        haptics?.tick()
                        onCancel()
                    },
                )
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .padding(horizontal = 4.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Text(
                        text = title,
                        style = TownTheme.typography.subScreenTitle,
                        color = colors.ink,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        if (isDirty) {
                            Box(
                                modifier = Modifier
                                    .size(6.dp)
                                    .clip(CircleShape)
                                    .background(colors.warn),
                            )
                            Text(
                                text = stringResource(R.string.docs_editor_unsaved),
                                style = TownTheme.typography.badge,
                                color = colors.warnText,
                                maxLines = 1,
                            )
                        } else {
                            Text(
                                text = stringResource(R.string.docs_editor_editing),
                                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                            )
                        }
                    }
                }
                TownCompactButton(
                    label = stringResource(R.string.common_save),
                    leadingIconRes = R.drawable.ic_town_check,
                    primary = true,
                    loading = saving,
                    enabled = isDirty && !saving,
                    onClick = onSave,
                )
            }

            // Sub-bar: Split view indicator when dual-pane is active (P3-3), otherwise Write/Preview pill or language badge
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                when {
                    isDualPaneMarkdown -> {
                        TownBadge(
                            label = stringResource(R.string.docs_editor_split_view_badge),
                            dotColor = colors.infoDot,
                        )
                    }

                    isMarkdown -> {
                        TownSegmentedPill(
                            options = listOf(
                                "write" to stringResource(R.string.docs_editor_tab_write),
                                "preview" to stringResource(R.string.docs_editor_tab_preview),
                            ),
                            selectedKey = editorTab,
                            onSelect = onSelectTab,
                            width = null,
                            modifier = Modifier.widthIn(min = 140.dp, max = 164.dp),
                        )
                    }

                    else -> {
                        TownBadge(
                            label = languageLabel,
                            dotColor = colors.inkSubtle,
                        )
                    }
                }
                Spacer(Modifier.weight(1f))
                Text(
                    text = stringResource(R.string.docs_editor_stats, lineCount, charCount),
                    style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = 1,
                )
            }

            TownHairline(color = colors.borderHairline)

            // Non-destructive conflict / save error banner (preserves user draft below)
            if (saveConflict || !error.isNullOrBlank()) {
                TownNoticeBanner(
                    message = error.orEmpty().ifBlank { stringResource(R.string.docs_err_save) },
                    isError = true,
                    actionLabel = if (saveConflict) stringResource(R.string.docs_editor_reload_latest) else null,
                    onAction = if (saveConflict) onReloadLatest else null,
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp),
                )
            }

            // Editor / Preview canvas (hinge-aware split Write + Live Preview on Book / Expanded Dual Pane)
            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth(),
            ) {
                val editorTextStyle = if (mediaKind == DocMediaKind.CODE) {
                    TownTheme.typography.code.copy(
                        fontSize = 13.sp,
                        lineHeight = 20.sp,
                        color = colors.ink,
                    )
                } else {
                    TownTheme.typography.body.copy(color = colors.ink)
                }
                val placeholderText = stringResource(
                    if (mediaKind == DocMediaKind.CODE) {
                        R.string.docs_editor_placeholder_code
                    } else {
                        R.string.docs_editor_placeholder_markdown
                    },
                )
                val writeScrollState = rememberScrollState(initial = initialEditorScrollPx)
                LaunchedEffect(writeScrollState.value) {
                    onEditorScrollPxChanged(writeScrollState.value)
                }
                val previewScrollState = rememberScrollState(initial = initialPreviewScrollPx)
                LaunchedEffect(previewScrollState.value) {
                    onPreviewScrollPxChanged(previewScrollState.value)
                }

                val writePane: @Composable () -> Unit = {
                    Column(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(colors.canvasFlush)
                            .imeNestedScroll()
                            .verticalScroll(writeScrollState)
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                    ) {
                        BasicTextField(
                            value = draft,
                            onValueChange = onDraftChange,
                            enabled = !saving,
                            textStyle = editorTextStyle,
                            cursorBrush = SolidColor(colors.focus),
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(min = 320.dp),
                            decorationBox = { innerTextField ->
                                Box(modifier = Modifier.fillMaxWidth()) {
                                    if (draft.isEmpty()) {
                                        Text(
                                            text = placeholderText,
                                            style = editorTextStyle,
                                            color = colors.inkSubtle,
                                        )
                                    }
                                    innerTextField()
                                }
                            },
                        )
                        Spacer(Modifier.height(48.dp))
                    }
                }
                val previewPane: @Composable () -> Unit = {
                    if (draft.isBlank()) {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(32.dp),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = stringResource(R.string.docs_editor_preview_empty),
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                                textAlign = TextAlign.Center,
                            )
                        }
                    } else {
                        val mdStyle = TownMarkdownDefaults.peer().copy(surface = colors.canvasFlush)
                        Column(
                            modifier = Modifier
                                .fillMaxSize()
                                .imeNestedScroll()
                                .verticalScroll(previewScrollState)
                                .padding(horizontal = 16.dp, vertical = 14.dp),
                        ) {
                            TownMarkdown(
                                markdown = draft,
                                style = mdStyle,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Spacer(Modifier.height(24.dp))
                        }
                    }
                }

                if (splitMetrics != null) {
                    TownTwoPaneLayout(
                        masterWidth = splitMetrics.leadingPaneDp.dp,
                        dividerWidth = splitMetrics.hingeGapDp.dp,
                        hingeAligned = posture is DisplayPostureState.BookPosture && splitMetrics.avoidsHingeOcclusion,
                        masterPane = writePane,
                        detailPane = previewPane,
                    )
                } else {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(
                                start = (singlePaneHinge?.startPaddingDp ?: 0f).dp,
                                end = (singlePaneHinge?.endPaddingDp ?: 0f).dp,
                            ),
                    ) {
                        TownReadableContainer(modifier = Modifier.fillMaxSize()) {
                            if (isMarkdown && editorTab == "preview") {
                                previewPane()
                            } else {
                                writePane()
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun DocumentContentBody(
    ui: DocReaderUiState,
    content: DocContentDto,
    latestVersionId: String,
    initialScrollPx: Int,
    onScrollPxChanged: (Int) -> Unit,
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
                val scrollState = rememberScrollState(initial = initialScrollPx)
                LaunchedEffect(scrollState.value) {
                    onScrollPxChanged(scrollState.value)
                }
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .verticalScroll(scrollState)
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
            val scrollState = rememberScrollState(initial = initialScrollPx)
            LaunchedEffect(scrollState.value) {
                onScrollPxChanged(scrollState.value)
            }
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .verticalScroll(scrollState)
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
                .padding(start = 12.dp, end = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(
                text = languageLabel,
                style = TownTheme.typography.badge,
                color = colors.codePlateMuted,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            Box(
                modifier = Modifier
                    .heightIn(min = TownTheme.spacing.touchTarget)
                    .clip(TownTheme.shapes.thumb)
                    .clickable(
                        role = Role.Button,
                        onClickLabel = stringResource(R.string.docs_reader_copy_code_a11y),
                    ) {
                        clipboard.setText(AnnotatedString(code))
                        haptics?.confirm()
                        copied = true
                        onCopied()
                    }
                    .padding(horizontal = 10.dp),
                contentAlignment = Alignment.Center,
            ) {
                Row(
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
            Box(
                modifier = Modifier.weight(1f),
                contentAlignment = Alignment.CenterStart,
            ) {
                TownSegmentedPill(
                    options = listOf(
                        "preview" to stringResource(R.string.docs_reader_html_tab_preview),
                        "source" to stringResource(R.string.docs_reader_html_tab_source),
                    ),
                    selectedKey = mode,
                    onSelect = { mode = it },
                    width = null,
                    modifier = Modifier
                        .widthIn(min = 136.dp, max = 200.dp)
                        .fillMaxWidth(),
                )
            }
            if (versionIdForPreview.isNotBlank()) {
                TownCompactButton(
                    label = stringResource(
                        if (previewSession != null) {
                            R.string.docs_reader_html_signed_active
                        } else {
                            R.string.docs_reader_html_signed_btn
                        },
                    ),
                    leadingIconRes = R.drawable.ic_town_shield,
                    loading = previewLoading,
                    enabled = !previewLoading,
                    onClick = { onLoadSignedPreview(versionIdForPreview) },
                )
            }
        }

        if (!previewError.isNullOrBlank()) {
            TownNoticeBanner(message = previewError, isError = true)
        }

        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(TownTheme.shapes.control)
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
    val surfaceArgb = colors.surface.toArgb()
    val renderedHtml = remember(html, colors.isDark, colors.surface, colors.ink) {
        prepareSandboxedHtml(html, colors)
    }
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
                    setBackgroundColor(surfaceArgb)
                    configureSandboxedDocWebView(this)
                    tag = renderedHtml
                    loadDataWithBaseURL("about:blank", renderedHtml, "text/html", "utf-8", null)
                    webViewRef = this
                }
            },
            update = { view ->
                view.setBackgroundColor(surfaceArgb)
                if (view.tag != renderedHtml) {
                    view.tag = renderedHtml
                    view.loadDataWithBaseURL("about:blank", renderedHtml, "text/html", "utf-8", null)
                }
            },
            modifier = Modifier.fillMaxSize(),
        )
    }
}

private fun Color.toCssHex(): String =
    String.format(Locale.US, "#%06X", toArgb() and 0xFFFFFF)

private fun prepareSandboxedHtml(html: String, colors: TownColors): String {
    if (!colors.isDark) return html
    val bg = colors.surface.toCssHex()
    val ink = colors.ink.toCssHex()
    val muted = colors.inkMuted.toCssHex()
    val link = colors.info.toCssHex()
    val surfaceMuted = colors.muted.toCssHex()
    val border = colors.borderHairline.toCssHex()
    val darkStyle = """
        <style id="town-dark-scheme">
        :root { color-scheme: dark; }
        html, body { background-color: $bg; color: $ink; }
        a { color: $link; }
        pre, code, blockquote { background-color: $surfaceMuted; color: $ink; border-color: $border; }
        hr, table, th, td { border-color: $border; }
        small, figcaption { color: $muted; }
        </style>
    """.trimIndent()
    val headCloseIdx = html.indexOf("</head>", ignoreCase = true)
    return if (headCloseIdx >= 0) {
        buildString(html.length + darkStyle.length) {
            append(html, 0, headCloseIdx)
            append(darkStyle)
            append(html, headCloseIdx, html.length)
        }
    } else {
        "$darkStyle\n$html"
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
                    .clip(TownTheme.shapes.card)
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
    val defaultSourceLabel = stringResource(R.string.docs_version_source_file)
    val defaultTriggerLabel = stringResource(R.string.docs_history_trigger_checkpoint)

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.docs_versions_sheet_title),
        contentPadding = PaddingValues(vertical = 12.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 520.dp)
                .verticalScroll(rememberScrollState()),
        ) {
            Text(
                text = stringResource(R.string.docs_versions_section, versions.size),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
            )
            if (versions.isEmpty()) {
                Text(
                    text = stringResource(R.string.docs_versions_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                )
            } else {
                versions.forEachIndexed { idx, ver ->
                    val isViewing = viewingVersionId == ver.id
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(if (isViewing) colors.selectedRow else Color.Transparent)
                            .padding(horizontal = 20.dp, vertical = 10.dp),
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
                                ver.source.ifBlank { defaultSourceLabel },
                                formatAttachmentSize(ver.sizeBytes),
                            )
                            Text(
                                text = if (ts.isNotBlank()) "$meta · $ts" else meta,
                                style = TownTheme.typography.badge.tabular().copy(fontWeight = FontWeight.Normal),
                                color = colors.inkMuted,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        if (isViewing) {
                            TownBadge(
                                label = stringResource(R.string.docs_version_viewing_badge),
                                dotColor = colors.infoDot,
                            )
                        } else {
                            TownCompactButton(
                                label = stringResource(R.string.docs_version_view_btn),
                                loading = loadingVersionId == ver.id,
                                enabled = loadingVersionId == null,
                                onClick = { onViewVersion(ver) },
                            )
                        }
                    }
                    if (idx < versions.lastIndex) {
                        TownHairline(startInset = 20.dp, endInset = 20.dp)
                    }
                }
            }

            Spacer(Modifier.height(8.dp))
            TownHairline(color = colors.borderHairline)
            Spacer(Modifier.height(8.dp))

            Text(
                text = stringResource(R.string.docs_history_section, history.size),
                style = TownTheme.typography.eyebrow,
                color = colors.inkMuted,
                modifier = Modifier.padding(horizontal = 20.dp, vertical = 6.dp),
            )
            if (history.isEmpty()) {
                Text(
                    text = stringResource(R.string.docs_history_empty),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                    modifier = Modifier.padding(horizontal = 20.dp, vertical = 8.dp),
                )
            } else {
                history.forEachIndexed { idx, entry ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 20.dp, vertical = 10.dp),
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
                                    entry.trigger.ifBlank { defaultTriggerLabel },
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
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        TownCompactButton(
                            label = stringResource(R.string.docs_history_restore_btn),
                            loading = restoringHistoryId == entry.id,
                            enabled = restoringHistoryId == null,
                            onClick = { onRequestRestore(entry) },
                        )
                    }
                    if (idx < history.lastIndex) {
                        TownHairline(startInset = 20.dp, endInset = 20.dp)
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
    val justNowLabel = stringResource(R.string.common_just_now)
    var composerDraft by remember { mutableStateOf("") }
    var replyingThreadId by remember { mutableStateOf<String?>(null) }

    val activeReplyThread = threads.firstOrNull { it.id == replyingThreadId }
    val activeReplyAuthor = activeReplyThread?.let { thread ->
        thread.comments.firstOrNull()?.author?.let { it.displayName.ifBlank { it.id } }
            ?: thread.createdBy.displayName.ifBlank { thread.createdBy.id }
    }?.takeIf { it.isNotBlank() } ?: activeReplyThread?.id.orEmpty()

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.docs_comments_sheet_title, threads.size),
        contentPadding = PaddingValues(vertical = 12.dp),
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 360.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                if (threads.isEmpty()) {
                    Text(
                        text = stringResource(R.string.docs_comments_empty),
                        style = TownTheme.typography.meta,
                        color = colors.inkMuted,
                        modifier = Modifier.padding(horizontal = 20.dp, vertical = 12.dp),
                    )
                } else {
                    threads.forEachIndexed { threadIdx, thread ->
                        val isReplyingToThis = activeReplyThread?.id == thread.id
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(if (isReplyingToThis) colors.selectedRow else Color.Transparent)
                                .padding(horizontal = 20.dp, vertical = 10.dp),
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
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    TownCompactButton(
                                        label = stringResource(R.string.docs_comments_reply_btn),
                                        primary = isReplyingToThis,
                                        enabled = !busy,
                                        onClick = {
                                            replyingThreadId = if (isReplyingToThis) null else thread.id
                                        },
                                    )
                                    TownCompactButton(
                                        label = stringResource(
                                            if (thread.resolved) {
                                                R.string.docs_comments_reopen_btn
                                            } else {
                                                R.string.docs_comments_resolve_btn
                                            },
                                        ),
                                        enabled = !busy,
                                        onClick = { onSetResolved(thread.id, !thread.resolved) },
                                    )
                                }
                            }

                            thread.comments.forEachIndexed { idx, cm ->
                                if (idx > 0) {
                                    TownHairline(startInset = 12.dp, color = colors.dividerInset)
                                }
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
                        }
                        if (threadIdx < threads.lastIndex) {
                            TownHairline(color = colors.borderHairline)
                        }
                    }
                }
            }

            TownHairline(color = colors.borderHairline)

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 20.dp, end = 20.dp, top = 10.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (activeReplyThread != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(TownTheme.shapes.control)
                            .background(colors.muted)
                            .padding(start = 12.dp, end = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Text(
                            text = stringResource(R.string.docs_comments_replying_to, activeReplyAuthor),
                            style = TownTheme.typography.badge,
                            color = colors.inkSecondary,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        TownCompactIconButton(
                            iconRes = R.drawable.ic_town_close,
                            contentDescription = stringResource(R.string.docs_comments_cancel_reply_a11y),
                            iconSize = 14.dp,
                            tint = colors.inkMuted,
                            onClick = { replyingThreadId = null },
                        )
                    }
                }

                TownTextField(
                    value = composerDraft,
                    onValueChange = { composerDraft = it },
                    placeholder = stringResource(
                        if (activeReplyThread != null) {
                            R.string.docs_comments_reply_placeholder
                        } else {
                            R.string.docs_comments_new_placeholder
                        },
                    ),
                    singleLine = false,
                    maxLines = 3,
                )
                TownPrimaryButton(
                    label = stringResource(
                        if (activeReplyThread != null) {
                            R.string.docs_comments_reply_btn
                        } else {
                            R.string.docs_comments_post_btn
                        },
                    ),
                    enabled = composerDraft.isNotBlank() && !busy,
                    loading = busy,
                    onClick = {
                        val text = composerDraft.trim()
                        val targetThread = activeReplyThread
                        if (targetThread != null) {
                            onReplyThread(targetThread.id, text) {
                                composerDraft = ""
                                replyingThreadId = null
                            }
                        } else {
                            onCreateThread(text) {
                                composerDraft = ""
                            }
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}
