package dev.oldwinter.lingerx.ui.components

import android.view.ViewGroup
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.BuiltInJuryPresetIds
import dev.oldwinter.lingerx.core.HtmlFragmentSandboxPolicy
import dev.oldwinter.lingerx.core.JuryRunnerUiState
import dev.oldwinter.lingerx.core.JuryVerdictCardDto
import dev.oldwinter.lingerx.core.MAX_JURY_TOPIC_RUNES
import dev.oldwinter.lingerx.core.MailCanvasDetector
import dev.oldwinter.lingerx.core.MailCanvasInlineRef
import dev.oldwinter.lingerx.core.MailCanvasStateDto
import dev.oldwinter.lingerx.core.MailCanvasUiState
import dev.oldwinter.lingerx.core.MessageDto
import dev.oldwinter.lingerx.core.extractJuryVerdictCardFromHtml
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular
import java.io.ByteArrayInputStream
import java.util.Locale

data class HtmlPreviewTarget(
    val title: String,
    val html: String,
)

/**
 * Renders inline decision surfaces embedded in a chat message:
 * - Native collapsible Jury Verdict cards extracted from `html_fragment` segments
 * - Sandboxed HTML fragment summary cards (tap to open [HtmlFragmentPreviewSheet])
 * - Mail Canvas draft cards from `mail_canvas` segments or `.mail.md` / mail attachments
 */
@Composable
fun MessageDecisionSurfaces(
    message: MessageDto,
    onOpenMailCanvas: (documentId: String) -> Unit,
    onOpenHtmlPreview: (HtmlPreviewTarget) -> Unit,
    modifier: Modifier = Modifier,
) {
    val segments = message.segments.orEmpty()
    val mailAttachments = remember(message.attachments) {
        message.attachments.mapNotNull { MailCanvasDetector.fromAttachment(it) }
    }
    val hasSurfaces = remember(segments, mailAttachments) {
        mailAttachments.isNotEmpty() || segments.any {
            (it.type == "html_fragment" && !it.html.isNullOrBlank()) ||
                it.type.equals("mail_canvas", ignoreCase = true)
        }
    }
    if (!hasSurfaces) return

    val defaultWidgetTitle = stringResource(R.string.decisions_html_widget_title)
    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        segments.forEachIndexed { idx, seg ->
            val html = seg.html
            if (seg.type == "html_fragment" && !html.isNullOrBlank()) {
                val verdict = remember(message.id, idx, html) { extractJuryVerdictCardFromHtml(html) }
                if (verdict != null) {
                    JuryVerdictCardView(
                        card = verdict,
                        keySeed = "${message.id}_$idx",
                    )
                } else {
                    val title = seg.content.trim().ifEmpty { defaultWidgetTitle }
                    HtmlFragmentInlineCard(
                        title = title,
                        onPreview = { onOpenHtmlPreview(HtmlPreviewTarget(title = title, html = html)) },
                    )
                }
            } else {
                MailCanvasDetector.fromSegment(seg)?.let { mailRef ->
                    MailCanvasInlineCard(
                        ref = mailRef,
                        onOpen = { onOpenMailCanvas(mailRef.documentId) },
                    )
                }
            }
        }
        mailAttachments.forEach { mailRef ->
            MailCanvasInlineCard(
                ref = mailRef,
                onOpen = { onOpenMailCanvas(mailRef.documentId) },
            )
        }
    }
}

// --- Mail Canvas inline card + Review Sheet ---

@Composable
fun MailCanvasInlineCard(
    ref: MailCanvasInlineRef,
    onOpen: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .clickable(role = Role.Button, onClick = onOpen)
            .padding(horizontal = 11.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_compose,
                contentDescription = null,
                size = 16.dp,
                tint = colors.ink,
            )
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = ref.title.ifBlank { stringResource(R.string.decisions_mail_draft_fallback) },
                style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = ref.subtitle.ifBlank { stringResource(R.string.decisions_mail_canvas_title) },
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Box(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .clip(TownTheme.shapes.control)
                .background(colors.muted)
                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = stringResource(R.string.decisions_mail_open_btn),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
            )
        }
    }
}

@Composable
fun MailCanvasReviewSheet(
    uiState: MailCanvasUiState,
    onRetry: () -> Unit,
    onArmSend: (String) -> Unit,
    onDisarmSend: () -> Unit,
    onConfirmSend: () -> Unit,
    onDecline: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.decisions_mail_canvas_title),
        subtitle = uiState.mail?.subject?.takeIf { it.isNotBlank() },
        centerHeader = true,
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            if (!uiState.error.isNullOrBlank()) {
                DecisionAlertBanner(text = uiState.error, isDanger = true)
                if (uiState.mail == null && !uiState.loading) {
                    TownSecondaryButton(
                        label = stringResource(R.string.decisions_mail_retry),
                        onClick = onRetry,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            if (uiState.loading && uiState.mail == null) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(120.dp),
                    contentAlignment = Alignment.Center,
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp, color = colors.ink)
                }
                return@Column
            }

            val mail = uiState.mail ?: return@Column
            MailCanvasBodyContent(
                documentId = uiState.documentId,
                mail = mail,
                busy = uiState.busy,
                armedKey = uiState.sendArmedKey,
                onArmSend = onArmSend,
                onDisarmSend = onDisarmSend,
                onConfirmSend = onConfirmSend,
                onDecline = onDecline,
            )
        }
    }
}

@Composable
private fun MailCanvasBodyContent(
    documentId: String,
    mail: MailCanvasStateDto,
    busy: Boolean,
    armedKey: String?,
    onArmSend: (String) -> Unit,
    onDisarmSend: () -> Unit,
    onConfirmSend: () -> Unit,
    onDecline: () -> Unit,
) {
    val colors = TownTheme.colors
    val confirmKey = "$documentId\u0000${mail.sourceDigest}\u0000${mail.status}"
    val isArmed = armedKey == confirmKey && !busy && mail.canSendOrDecline && !mail.isSending

    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = mail.target.ifBlank { stringResource(R.string.decisions_mail_draft_fallback) },
            style = TownTheme.typography.eyebrow,
            color = colors.inkMuted,
        )
        MailCanvasStatusBadge(status = mail.status)
    }

    Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Text(
            text = mail.subject.ifBlank { stringResource(R.string.decisions_mail_draft_fallback) },
            style = TownTheme.typography.cardTitle,
            color = colors.ink,
        )
        if (mail.to.isNotBlank()) {
            Text(
                text = stringResource(R.string.decisions_mail_to, mail.to),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }
        if (mail.cc.isNotBlank()) {
            Text(
                text = stringResource(R.string.decisions_mail_cc, mail.cc),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
        }
    }

    if (mail.body.isNotBlank()) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .background(colors.muted)
                .padding(12.dp),
        ) {
            Text(
                text = mail.body,
                style = TownTheme.typography.body.copy(fontSize = 13.5.sp, lineHeight = 20.sp),
                color = colors.ink,
            )
        }
    }

    if (!mail.error.isNullOrBlank()) {
        DecisionAlertBanner(text = mail.error, isDanger = true)
    }

    if (mail.sourceDigest.isNotBlank()) {
        val shortDigest = if (mail.sourceDigest.length > 22) {
            mail.sourceDigest.take(22) + "..."
        } else {
            mail.sourceDigest
        }
        Text(
            text = stringResource(R.string.decisions_mail_digest, shortDigest),
            style = TownTheme.typography.code.copy(fontSize = 10.5.sp),
            color = colors.inkSubtle,
        )
    }

    if (mail.canSendOrDecline) {
        if (isArmed) {
            val confirmMsg = if (mail.to.isNotBlank()) {
                stringResource(R.string.decisions_mail_send_confirm_to, mail.to)
            } else {
                stringResource(R.string.decisions_mail_send_confirm_generic)
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.warnSoft)
                    .border(1.dp, colors.warn.copy(alpha = 0.42f), RoundedCornerShape(12.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    text = confirmMsg,
                    style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                    color = colors.ink,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    TownSecondaryButton(
                        label = stringResource(R.string.decisions_cancel),
                        enabled = !busy,
                        onClick = onDisarmSend,
                    )
                    TownPrimaryButton(
                        label = stringResource(R.string.decisions_mail_confirm_send),
                        enabled = !busy,
                        loading = busy,
                        onClick = onConfirmSend,
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        } else {
            val sendLabel = when {
                busy || mail.isSending -> stringResource(R.string.decisions_mail_sending)
                mail.isSentOrFailed -> stringResource(R.string.decisions_mail_send_again)
                else -> stringResource(R.string.decisions_mail_send)
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                TownSecondaryButton(
                    label = stringResource(R.string.decisions_mail_dont_send),
                    enabled = !busy && !mail.isSending,
                    onClick = onDecline,
                    modifier = Modifier.weight(1f),
                )
                TownPrimaryButton(
                    label = sendLabel,
                    enabled = !busy && !mail.isSending,
                    loading = busy || mail.isSending,
                    onClick = { onArmSend(confirmKey) },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun MailCanvasStatusBadge(status: String) {
    val colors = TownTheme.colors
    val (res, dot) = when (status.trim().lowercase(Locale.ROOT)) {
        "sent" -> R.string.decisions_mail_status_sent to colors.successDot
        "declined" -> R.string.decisions_mail_status_declined to colors.dangerDot
        "failed" -> R.string.decisions_mail_status_failed to colors.dangerDot
        "sending" -> R.string.decisions_mail_status_sending to colors.warn
        else -> R.string.decisions_mail_status_draft to colors.infoDot
    }
    TownBadge(label = stringResource(res), dotColor = dot)
}

// --- Sandboxed html_fragment inline card + WebView Preview Sheet ---

@Composable
fun HtmlFragmentInlineCard(
    title: String,
    onPreview: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val shape = TownTheme.shapes.card
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .clickable(role = Role.Button, onClick = onPreview)
            .padding(horizontal = 11.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(32.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = R.drawable.ic_town_globe,
                contentDescription = null,
                size = 16.dp,
                tint = colors.inkMuted,
            )
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title.ifBlank { stringResource(R.string.decisions_html_widget_title) },
                style = TownTheme.typography.rowTitle.copy(fontSize = 13.5.sp),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = stringResource(R.string.decisions_html_widget_subtitle),
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Box(
            modifier = Modifier
                .heightIn(min = 32.dp)
                .clip(TownTheme.shapes.control)
                .background(colors.muted)
                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control)
                .padding(horizontal = 10.dp, vertical = 6.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = stringResource(R.string.decisions_html_preview_btn),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
            )
        }
    }
}

/**
 * Sandboxed `html_fragment` preview sheet backed by Android WebView with:
 * - JavaScript disabled (`javaScriptEnabled = false`)
 * - File & content access disabled (`allowFileAccess = false`, `allowContentAccess = false`)
 * - Network blocked (`blockNetworkLoads = true`, `shouldInterceptRequest` blocks all non-data/non-about:blank URLs)
 * - Top-level navigation blocked (`shouldOverrideUrlLoading` blocks every URL except empty/`about:blank`)
 */
@Composable
fun HtmlFragmentPreviewSheet(
    target: HtmlPreviewTarget,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val configuration = LocalConfiguration.current
    val previewHeight = (configuration.screenHeightDp.dp * 0.55f).coerceIn(240.dp, 520.dp)
    val surfaceArgb = colors.surface.toArgb()
    val themedHtml = remember(target.html, colors.isDark, colors.surface, colors.ink, colors.info) {
        applyHtmlThemeFallback(
            html = target.html,
            isDark = colors.isDark,
            surface = colors.surface,
            ink = colors.ink,
            link = colors.info,
        )
    }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }

    DisposableEffect(target) {
        onDispose {
            webViewRef?.apply {
                stopLoading()
                loadUrl("about:blank")
                destroy()
            }
            webViewRef = null
        }
    }

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = target.title.ifBlank { stringResource(R.string.decisions_html_preview_title) },
        subtitle = stringResource(R.string.decisions_html_sandbox_notice),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 10.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 240.dp, max = 520.dp)
                .height(previewHeight)
                .clip(TownTheme.shapes.card)
                .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
                .background(colors.surface),
        ) {
            AndroidView(
                factory = { context ->
                    WebView(context).apply {
                        layoutParams = ViewGroup.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT,
                        )
                        setBackgroundColor(surfaceArgb)
                        configureSandboxedHtmlWebView(this)
                        tag = themedHtml
                        loadDataWithBaseURL("about:blank", themedHtml, "text/html", "utf-8", null)
                        webViewRef = this
                    }
                },
                update = { view ->
                    view.setBackgroundColor(surfaceArgb)
                    if (view.tag != themedHtml) {
                        view.tag = themedHtml
                        view.loadDataWithBaseURL("about:blank", themedHtml, "text/html", "utf-8", null)
                    }
                },
                modifier = Modifier.fillMaxSize(),
            )
        }
    }
}

private fun Color.toCssHex(): String = String.format(Locale.ROOT, "#%06X", toArgb() and 0xFFFFFF)

private fun applyHtmlThemeFallback(
    html: String,
    isDark: Boolean,
    surface: Color,
    ink: Color,
    link: Color,
): String {
    if (!isDark) return html
    val css = "<style>" +
        ":where(html,body){color-scheme:dark;background-color:${surface.toCssHex()};color:${ink.toCssHex()};}" +
        ":where(a){color:${link.toCssHex()};}" +
        "</style>"
    val headMatch = Regex("<head[^>]*>", RegexOption.IGNORE_CASE).find(html)
    return if (headMatch != null) {
        val insertAt = headMatch.range.last + 1
        html.substring(0, insertAt) + css + html.substring(insertAt)
    } else {
        css + html
    }
}

private fun configureSandboxedHtmlWebView(webView: WebView) {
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

// --- Native Collapsible Jury Verdict Card & /jury Runner Sheet ---

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun JuryVerdictCardView(
    card: JuryVerdictCardDto,
    keySeed: String,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var expanded by remember(keySeed, card.debateId) { mutableStateOf(!card.detailsCollapsedByDefault) }

    val (verdictLabelRes, verdictDot) = when (card.verdictLabel.trim().lowercase(Locale.ROOT)) {
        "consensus" -> R.string.decisions_jury_verdict_consensus to colors.successDot
        "split" -> R.string.decisions_jury_verdict_split to colors.dangerDot
        else -> R.string.decisions_jury_verdict_caution to colors.warn
    }

    val shape = TownTheme.shapes.card
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .border(0.75.dp, colors.borderHairline, shape)
            .padding(12.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Header: verdict lamp badge + compact tally
        FlowRow(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            TownBadge(label = stringResource(verdictLabelRes), dotColor = verdictDot)
            Text(
                text = stringResource(
                    R.string.decisions_jury_tally_summary,
                    card.tallies.support,
                    card.tallies.caution,
                    card.tallies.oppose,
                    card.tallies.abstain,
                    card.totalTokens,
                ),
                style = TownTheme.typography.badge.tabular(),
                color = colors.inkMuted,
                maxLines = 1,
            )
        }

        // Topic & synthesis summary
        Text(
            text = card.topic,
            style = TownTheme.typography.cardTitle.copy(fontSize = 14.5.sp),
            color = colors.ink,
            maxLines = 3,
            overflow = TextOverflow.Ellipsis,
        )
        if (card.summary.isNotBlank()) {
            Text(
                text = card.summary,
                style = TownTheme.typography.meta.copy(fontSize = 13.sp),
                color = colors.inkMuted,
            )
        }

        // Optional Airlock redaction badge (neutral TownBadge + semantic 6dp dot)
        val redacted = card.airlockRedactedCount ?: 0
        if (redacted > 0) {
            TownBadge(
                label = stringResource(R.string.decisions_jury_airlock_redacted_badge, redacted),
                dotColor = colors.successDot,
            )
        }

        // Juror vote lamp pills
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            card.jurors.forEach { juror ->
                val lampColor = juryLampColor(juror.light)
                Row(
                    modifier = Modifier
                        .clip(TownTheme.shapes.pill)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.pill)
                        .padding(horizontal = 9.dp, vertical = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(lampColor),
                    )
                    Text(
                        text = juror.name,
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.ink,
                        maxLines = 1,
                    )
                    Text(
                        text = juryStanceLabel(juror.stance),
                        style = TownTheme.typography.badge.copy(fontSize = 10.5.sp),
                        color = colors.inkMuted,
                        maxLines = 1,
                    )
                    if (juror.provider.equals("cloud", ignoreCase = true)) {
                        Text(
                            text = stringResource(R.string.decisions_jury_provider_cloud),
                            style = TownTheme.typography.badge.copy(fontSize = 10.sp, fontWeight = FontWeight.SemiBold),
                            color = colors.info,
                            maxLines = 1,
                        )
                    }
                }
            }
        }

        // Collapsible breakdown toggle (>= 44dp touch target)
        val toggleLabel = stringResource(
            if (expanded) R.string.decisions_jury_collapse_details else R.string.decisions_jury_expand_details,
            card.roundsCompleted,
        )
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = TownTheme.spacing.touchTarget)
                .clip(RoundedCornerShape(10.dp))
                .background(colors.muted)
                .clickable(role = Role.Button) {
                    haptics?.tick()
                    expanded = !expanded
                }
                .padding(horizontal = 10.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = toggleLabel,
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
            )
            TownIcon(
                resId = R.drawable.ic_town_chevron_down,
                contentDescription = null,
                size = 14.dp,
                tint = colors.inkMuted,
                modifier = Modifier.rotate(if (expanded) 180f else 0f),
            )
        }

        AnimatedVisibility(visible = expanded) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                card.jurors.forEach { juror ->
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.muted)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                                modifier = Modifier.weight(1f),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(juryLampColor(juror.light)),
                                )
                                Text(
                                    text = juror.name,
                                    style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                                    color = colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Text(
                                text = "${juryProviderLabel(juror.provider)} · ${juror.latencyMs}ms",
                                style = TownTheme.typography.badge.tabular().copy(fontSize = 10.5.sp),
                                color = colors.inkSubtle,
                            )
                        }
                        if (juror.headline.isNotBlank()) {
                            Text(
                                text = juror.headline,
                                style = TownTheme.typography.meta,
                                color = colors.inkMuted,
                            )
                        }
                    }
                }

                if (card.consensus.isNotEmpty()) {
                    Text(
                        text = stringResource(R.string.decisions_jury_section_consensus),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.successText,
                    )
                    card.consensus.forEach { item ->
                        Text(text = "• $item", style = TownTheme.typography.meta, color = colors.ink)
                    }
                }

                if (card.divergences.isNotEmpty()) {
                    val jurorNames = remember(card.jurors) {
                        card.jurors.associate { it.personaId to it.name.ifBlank { it.personaId } }
                    }
                    Text(
                        text = stringResource(R.string.decisions_jury_section_divergences),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.warnText,
                    )
                    card.divergences.forEach { div ->
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(9.dp))
                                .background(colors.warnSoft)
                                .padding(horizontal = 9.dp, vertical = 7.dp),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = div.topic,
                                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                                color = colors.ink,
                            )
                            div.positions.forEach { pos ->
                                val speaker = jurorNames[pos.personaId] ?: pos.personaId
                                Text(
                                    text = "$speaker: ${pos.stance}",
                                    style = TownTheme.typography.badge,
                                    color = colors.inkMuted,
                                )
                            }
                        }
                    }
                }

                if (card.recommendedNextSteps.isNotEmpty()) {
                    Text(
                        text = stringResource(R.string.decisions_jury_section_next_steps),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                        color = colors.inkMuted,
                    )
                    card.recommendedNextSteps.forEachIndexed { idx, step ->
                        Text(
                            text = "${idx + 1}. $step",
                            style = TownTheme.typography.meta,
                            color = colors.ink,
                        )
                    }
                }

                Text(
                    text = stringResource(
                        R.string.decisions_jury_guard_card_footnote,
                        juryModeLabel(card.juryMode),
                        card.memoryGuard.effectiveConcurrency,
                        "${card.memoryGuard.estimatedKvDeltaMib.toInt()} MiB",
                    ),
                    style = TownTheme.typography.badge.tabular().copy(fontSize = 10.5.sp),
                    color = colors.inkSubtle,
                )
            }
        }
    }
}

@Composable
fun JurySlashQuickBar(
    topic: String,
    onOpenJury: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .clip(TownTheme.shapes.card)
            .background(colors.muted)
            .border(0.75.dp, colors.borderHairline, TownTheme.shapes.card)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
            Text(
                text = stringResource(R.string.decisions_jury_slash_banner_title),
                style = TownTheme.typography.meta.copy(fontWeight = FontWeight.SemiBold),
                color = colors.ink,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = topic.ifBlank { stringResource(R.string.decisions_jury_slash_banner_sub) },
                style = TownTheme.typography.badge,
                color = colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        TownPrimaryButton(
            label = stringResource(R.string.decisions_jury_open_runner_btn),
            leadingIconRes = R.drawable.ic_town_sparkles,
            onClick = onOpenJury,
        )
    }
}

@Composable
fun JuryRunnerSheet(
    uiState: JuryRunnerUiState,
    nativeCoreActive: Boolean,
    onTopicChange: (String) -> Unit,
    onContextChange: (String) -> Unit,
    onHybridChange: (Boolean) -> Unit,
    onTogglePreset: (String) -> Unit,
    onRunDebate: (topicRequiredErr: String, topicTooLongErr: String, minJurorsErr: String) -> Unit,
    onPostVerdict: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val topicReqErr = stringResource(R.string.decisions_jury_err_topic_required)
    val topicLongErr = stringResource(R.string.decisions_jury_err_topic_too_long, MAX_JURY_TOPIC_RUNES)
    val minJurorsErr = stringResource(R.string.decisions_jury_err_min_jurors)

    TownModalSheet(
        onDismissRequest = onDismiss,
        title = stringResource(R.string.decisions_jury_sheet_title),
        subtitle = stringResource(R.string.decisions_jury_sheet_sub),
        contentPadding = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState()),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val guard = uiState.guard
            if (guard != null) {
                val hostGb = (guard.hostTotalMemoryBytes / (1024L * 1024L * 1024L)).toInt()
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(if (guard.constrained24Gb) colors.warnSoft else colors.muted)
                        .border(
                            0.75.dp,
                            if (guard.constrained24Gb) colors.warn.copy(alpha = 0.35f) else colors.borderHairline,
                            RoundedCornerShape(10.dp),
                        )
                        .padding(10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        TownBadge(
                            label = stringResource(R.string.decisions_jury_guard_badge, hostGb),
                            dotColor = if (guard.constrained24Gb) colors.warn else colors.infoDot,
                        )
                        Text(
                            text = stringResource(
                                R.string.decisions_jury_guard_active_ratio,
                                guard.activeDebates,
                                guard.maxActiveDebates,
                                guard.maxConcurrency,
                            ),
                            style = TownTheme.typography.badge.tabular(),
                            color = colors.inkMuted,
                        )
                    }
                    if (guard.constrained24Gb) {
                        Text(
                            text = stringResource(
                                R.string.decisions_jury_guard_24gb_hint,
                                "${guard.estimatedKvBudgetCeilingMib.toInt()} MiB",
                            ),
                            style = TownTheme.typography.badge,
                            color = colors.inkMuted,
                        )
                    }
                }
            } else if (uiState.guardLoading) {
                Text(
                    text = stringResource(R.string.decisions_jury_guard_loading),
                    style = TownTheme.typography.meta,
                    color = colors.inkMuted,
                )
            }

            if (!uiState.error.isNullOrBlank()) {
                DecisionAlertBanner(text = uiState.error, isDanger = true)
            }

            TownTextField(
                value = uiState.topic,
                onValueChange = onTopicChange,
                label = stringResource(R.string.decisions_jury_topic_label),
                placeholder = stringResource(R.string.decisions_jury_topic_placeholder),
                enabled = !uiState.running && !uiState.posting,
                singleLine = false,
                maxLines = 3,
            )

            TownTextField(
                value = uiState.contextNote,
                onValueChange = onContextChange,
                label = stringResource(R.string.decisions_jury_context_label),
                placeholder = stringResource(R.string.decisions_jury_context_placeholder),
                enabled = !uiState.running && !uiState.posting,
                singleLine = false,
                maxLines = 2,
            )

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.decisions_jury_mode_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                TownSegmentedPill(
                    options = listOf(
                        "local" to stringResource(R.string.decisions_jury_mode_single_local),
                        "hybrid" to stringResource(R.string.decisions_jury_mode_hybrid_cloud),
                    ),
                    selectedKey = if (uiState.hybridMode) "hybrid" else "local",
                    onSelect = { if (!uiState.running && !uiState.posting) onHybridChange(it == "hybrid") },
                    width = null,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = stringResource(R.string.decisions_jury_jurors_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                BuiltInJuryPresetIds.chunked(2).forEach { rowItems ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        rowItems.forEach { presetId ->
                            val active = presetId in uiState.selectedPresets
                            val chipShape = RoundedCornerShape(10.dp)
                            Row(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = TownTheme.spacing.touchTarget)
                                    .clip(chipShape)
                                    .background(if (active) colors.ink else colors.muted)
                                    .border(
                                        0.75.dp,
                                        if (active) colors.ink else colors.borderHairline,
                                        chipShape,
                                    )
                                    .clickable(
                                        enabled = !uiState.running && !uiState.posting,
                                        role = Role.Checkbox,
                                    ) {
                                        haptics?.tick()
                                        onTogglePreset(presetId)
                                    }
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterHorizontally),
                            ) {
                                if (active) {
                                    TownIcon(
                                        resId = R.drawable.ic_town_check,
                                        contentDescription = null,
                                        size = 13.dp,
                                        tint = colors.onPrimary,
                                    )
                                }
                                Text(
                                    text = juryPresetLabel(presetId),
                                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.SemiBold),
                                    color = if (active) colors.onPrimary else colors.ink,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                    }
                }
                if (uiState.minJurorHint) {
                    Text(
                        text = minJurorsErr,
                        style = TownTheme.typography.badge,
                        color = colors.warnText,
                    )
                }
            }

            if (!nativeCoreActive) {
                TownNoticeBanner(
                    message = stringResource(R.string.decisions_jury_requires_host_note),
                    isError = false,
                    isWarning = false,
                )
            }

            TownPrimaryButton(
                label = stringResource(
                    if (uiState.running) R.string.decisions_jury_running_btn else R.string.decisions_jury_run_btn,
                ),
                enabled = nativeCoreActive && !uiState.running && !uiState.posting,
                loading = uiState.running,
                onClick = { onRunDebate(topicReqErr, topicLongErr, minJurorsErr) },
                modifier = Modifier.fillMaxWidth(),
            )

            uiState.previewCard?.let { preview ->
                TownHairline(color = colors.borderHairline)
                Text(
                    text = stringResource(R.string.decisions_jury_preview_label),
                    style = TownTheme.typography.eyebrow,
                    color = colors.inkMuted,
                )
                JuryVerdictCardView(card = preview, keySeed = "preview_${preview.debateId}")
                TownPrimaryButton(
                    label = stringResource(
                        if (uiState.posting) R.string.decisions_jury_posting_btn else R.string.decisions_jury_post_card_btn,
                    ),
                    enabled = !uiState.posting,
                    loading = uiState.posting,
                    onClick = onPostVerdict,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            Text(
                text = stringResource(R.string.decisions_jury_single_card_footnote),
                style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                color = colors.inkSubtle,
            )
            Spacer(Modifier.height(4.dp))
        }
    }
}

@Composable
private fun juryLampColor(light: String): Color {
    val colors = TownTheme.colors
    return when (light.trim().lowercase(Locale.ROOT)) {
        "green" -> colors.successDot
        "amber" -> colors.warn
        "red" -> colors.dangerDot
        else -> colors.inkMuted
    }
}

@Composable
private fun juryStanceLabel(stance: String): String = when (stance.trim().lowercase(Locale.ROOT)) {
    "support" -> stringResource(R.string.decisions_jury_stance_support)
    "caution" -> stringResource(R.string.decisions_jury_stance_caution)
    "oppose" -> stringResource(R.string.decisions_jury_stance_oppose)
    else -> stringResource(R.string.decisions_jury_stance_abstain)
}

@Composable
private fun juryProviderLabel(provider: String): String =
    if (provider.trim().equals("cloud", ignoreCase = true)) {
        stringResource(R.string.decisions_jury_provider_cloud)
    } else {
        stringResource(R.string.decisions_jury_provider_local)
    }

@Composable
private fun juryModeLabel(mode: String): String = when (mode.trim().lowercase(Locale.ROOT)) {
    "hybrid_local_plus_cloud" -> stringResource(R.string.decisions_jury_mode_hybrid_cloud)
    "multi_local" -> stringResource(R.string.decisions_jury_mode_multi_local)
    else -> stringResource(R.string.decisions_jury_mode_single_local)
}

@Composable
private fun juryPresetLabel(presetId: String): String = when (presetId) {
    "pragmatic_architect" -> stringResource(R.string.decisions_jury_preset_architect)
    "sharp_pm" -> stringResource(R.string.decisions_jury_preset_pm)
    "paranoid_security" -> stringResource(R.string.decisions_jury_preset_security)
    "cost_controller" -> stringResource(R.string.decisions_jury_preset_cost)
    else -> presetId
}
