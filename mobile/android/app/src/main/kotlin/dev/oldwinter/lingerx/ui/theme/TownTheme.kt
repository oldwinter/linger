package dev.oldwinter.lingerx.ui.theme

import android.view.View
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.ripple.RippleAlpha
import androidx.compose.material3.LocalRippleConfiguration
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RippleConfiguration
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedback
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.AndroidHapticDriver
import dev.oldwinter.lingerx.core.DevicePowerState
import dev.oldwinter.lingerx.core.TownHapticEvent
import dev.oldwinter.lingerx.core.UxPreferencesState
import dev.oldwinter.lingerx.core.UxPreferencesStore

/**
 * Fixed Town colors keep Light paper and Dark graphite consistent across devices.
 * Wallpaper-derived Material You colors would change text and status contrast.
 */
@Immutable
data class TownColors(
    val isDark: Boolean,
    val canvasFlush: Color,
    val canvasChat: Color,
    val canvas: Color,
    val sidebar: Color,
    val selectedRow: Color,
    val surface: Color,
    val surfaceElevated: Color,
    val muted: Color,
    val mutedHover: Color,
    val ink: Color,
    val inkSecondary: Color,
    val inkMuted: Color,
    val inkSubtle: Color,
    val onPrimary: Color,
    val onFill: Color,
    val bubblePeer: Color,
    val bubbleOwn: Color,
    val bubbleOwnInk: Color,
    val mentionOwnBg: Color,
    val mentionOwnInk: Color,
    val borderHairline: Color,
    val borderStrong: Color,
    val dividerInset: Color,
    val scrim: Color,
    val unread: Color,
    val danger: Color,
    val dangerDot: Color,
    val dangerSoft: Color,
    val warn: Color,
    val warnText: Color,
    val warnSoft: Color,
    val ok: Color,
    val successText: Color,
    val successDot: Color,
    val successSoft: Color,
    val info: Color,
    val infoDot: Color,
    val onPrimarySuccessDot: Color,
    val onPrimaryInfoDot: Color,
    val onPrimaryWarnDot: Color,
    val onPrimaryDangerDot: Color,
    val voiceEnd: Color,
    val swipePin: Color,
    val swipeRead: Color,
    val swipeDanger: Color,
    val swipeOk: Color,
    val codePlateBg: Color,
    val codePlateHeader: Color,
    val codePlateBorder: Color,
    val codePlateInk: Color,
    val codePlateMuted: Color,
    val diffAdd: Color,
    val diffAddBg: Color,
    val diffDel: Color,
    val diffDelBg: Color,
    val diffHunk: Color,
    val viewfinderTop: Color,
    val viewfinderMid: Color,
    val viewfinderBot: Color,
    val viewfinderInk: Color,
    val dockGlass: Color,
    val focus: Color = ink,
    val attentionSurface: Color = if (isDark) Color(0xFF252B35) else Color(0xFFE9EEF6),
    val voiceAction: Color = Color(0xFFFF7262),
    val composerSurface: Color = if (isDark) surfaceElevated else surface,
    val composerBorder: Color = if (isDark) Color(0xFF2D303A) else Color(0xFFDFDFD6),
    val composerActionBg: Color = if (isDark) Color(0xFF23262F) else Color(0xFFF2F2EC),
    val composerSendBg: Color = if (isDark) focus else ink,
    val composerSendInk: Color = onPrimary,
    val needsYouBg: Color = warnSoft,
    val needsYouInk: Color = warnText,
    val needsYouBorder: Color = if (isDark) Color(0x47F5BD66) else Color(0x3DC77B00),
    val bubbleOwnBorder: Color = if (isDark) Color(0x12FFFFFF) else Color(0x141A1A16),
    val rowPressed: Color = if (isDark) surfaceElevated else selectedRow,
)

val TownLightColors = TownColors(
    isDark = false,
    canvasFlush = Color(0xFFFDFDFC),
    canvasChat = Color(0xFFFFFFFF),
    canvas = Color(0xFFF7F7F3),
    sidebar = Color(0xFFF3F3EE),
    selectedRow = Color(0xFFF0F0EA),
    surface = Color(0xFFFFFFFF),
    surfaceElevated = Color(0xFFFFFFFF),
    muted = Color(0xFFF0F0EA),
    mutedHover = Color(0xFFEAEAE3),
    ink = Color(0xFF1A1A16),
    inkSecondary = Color(0xFF414038),
    inkMuted = Color(0xFF66655B),
    inkSubtle = Color(0xFF7A796E),
    onPrimary = Color(0xFFFFFFFF),
    onFill = Color(0xFFFFFFFF),
    bubblePeer = Color(0xFFF2F2EC),
    bubbleOwn = Color(0xFFEFEEE8),
    bubbleOwnInk = Color(0xFF1A1A16),
    mentionOwnBg = Color(0x141A1A16),
    mentionOwnInk = Color(0xFF1A1A16),
    borderHairline = Color(0xFFE6E6DF),
    borderStrong = Color(0xFFD5D5CC),
    dividerInset = Color(0xFFECECE6),
    scrim = Color(0x6B000000),
    unread = Color(0xFFC6370C),
    danger = Color(0xFFB8320A),
    dangerDot = Color(0xFFC6370C),
    dangerSoft = Color(0x14C6370C),
    warn = Color(0xFFC77B00),
    warnText = Color(0xFF8F5400),
    warnSoft = Color(0x1CC77B00),
    ok = Color(0xFF3D7D63),
    successText = Color(0xFF3A6622),
    successDot = Color(0xFF437128),
    successSoft = Color(0x1A437128),
    info = Color(0xFF0969B8),
    infoDot = Color(0xFF0975CE),
    onPrimarySuccessDot = Color(0xFF7BC45A),
    onPrimaryInfoDot = Color(0xFF58B2FA),
    onPrimaryWarnDot = Color(0xFFFAB22E),
    onPrimaryDangerDot = Color(0xFFF06542),
    voiceEnd = Color(0xFFD42734),
    swipePin = Color(0xFF4A644E),
    swipeRead = Color(0xFF356B70),
    swipeDanger = Color(0xFFB8320A),
    swipeOk = Color(0xFF3D7D63),
    codePlateBg = Color(0xFF1B1B18),
    codePlateHeader = Color(0xFF23231F),
    codePlateBorder = Color(0xFF2E2E2A),
    codePlateInk = Color(0xFFECEBE5),
    codePlateMuted = Color(0xFFA3A29A),
    diffAdd = Color(0xFF75BE55),
    diffAddBg = Color(0x2675BE55),
    diffDel = Color(0xFFF06542),
    diffDelBg = Color(0x26F06542),
    diffHunk = Color(0xFF58B2FA),
    viewfinderTop = Color(0xFF161613),
    viewfinderMid = Color(0xFF1F1E1A),
    viewfinderBot = Color(0xFF131310),
    viewfinderInk = Color(0xFFF9F9F4),
    dockGlass = Color(0xE8FBFBF8),
    composerSurface = Color(0xFFFFFFFF),
    composerBorder = Color(0xFFDFDFD6),
    composerActionBg = Color(0xFFF2F2EC),
    composerSendBg = Color(0xFF1A1A16),
    composerSendInk = Color(0xFFFFFFFF),
    needsYouBg = Color(0x1CC77B00),
    needsYouInk = Color(0xFF8F5400),
    needsYouBorder = Color(0x3DC77B00),
    bubbleOwnBorder = Color(0x141A1A16),
    rowPressed = Color(0xFFF0F0EA),
)

// Aligned to Web Matte Graphite 5-level surface ladder (#07080A -> #0D0E11 ->
// #121316 -> #191B20 -> #1F2229); OLED Pure Black lives in OledThemePolicy.
val TownDarkColors = TownColors(
    isDark = true,
    canvasFlush = Color(0xFF07080A),
    canvasChat = Color(0xFF07080A),
    canvas = Color(0xFF07080A),
    sidebar = Color(0xFF0D0E11),
    selectedRow = Color(0xFF1F2229),
    surface = Color(0xFF121316),
    surfaceElevated = Color(0xFF191B20),
    muted = Color(0xFF1F2229),
    mutedHover = Color(0xFF282C35),
    ink = Color(0xFFF5F5F7),
    inkSecondary = Color(0xFFC7CAD1),
    inkMuted = Color(0xFFA6AAB4),
    inkSubtle = Color(0xFF999FA9),
    onPrimary = Color(0xFF07080A),
    onFill = Color(0xFFFFFFFF),
    bubblePeer = Color(0xFF191B20),
    bubbleOwn = Color(0xFF272A32),
    bubbleOwnInk = Color(0xFFF5F5F7),
    mentionOwnBg = Color(0x22FFFFFF),
    mentionOwnInk = Color(0xFFF5F5F7),
    borderHairline = Color(0xFF23252C),
    borderStrong = Color(0xFF363942),
    dividerInset = Color(0xFF202228),
    scrim = Color(0x8C000000),
    unread = Color(0xFFFF6363),
    danger = Color(0xFFFF8585),
    dangerDot = Color(0xFFFF8585),
    dangerSoft = Color(0x24FF8585),
    warn = Color(0xFFF5BD66),
    warnText = Color(0xFFF5BD66),
    warnSoft = Color(0x24F5BD66),
    ok = Color(0xFF5ED9AC),
    successText = Color(0xFF5ED9AC),
    successDot = Color(0xFF34D399),
    successSoft = Color(0x245ED9AC),
    info = Color(0xFF86BAFF),
    infoDot = Color(0xFF86BAFF),
    onPrimarySuccessDot = Color(0xFF167354),
    onPrimaryInfoDot = Color(0xFF0969B8),
    onPrimaryWarnDot = Color(0xFF8F5400),
    onPrimaryDangerDot = Color(0xFFB62F44),
    voiceEnd = Color(0xFFD42734),
    swipePin = Color(0xFF434756),
    swipeRead = Color(0xFF295980),
    swipeDanger = Color(0xFFA72C42),
    swipeOk = Color(0xFF20634E),
    codePlateBg = Color(0xFF0D0E11),
    codePlateHeader = Color(0xFF191B20),
    codePlateBorder = Color(0xFF23252C),
    codePlateInk = Color(0xFFF5F5F7),
    codePlateMuted = Color(0xFFA6AAB4),
    diffAdd = Color(0xFF5ED9AC),
    diffAddBg = Color(0x245ED9AC),
    diffDel = Color(0xFFFF8585),
    diffDelBg = Color(0x24FF8585),
    diffHunk = Color(0xFF86BAFF),
    viewfinderTop = Color(0xFF07080A),
    viewfinderMid = Color(0xFF191B20),
    viewfinderBot = Color(0xFF0D0E11),
    viewfinderInk = Color(0xFFF5F5F7),
    dockGlass = Color(0xEE121316),
    focus = Color(0xFFFF6363),
    composerSurface = Color(0xFF191B20),
    composerBorder = Color(0xFF2D303A),
    composerActionBg = Color(0xFF23262F),
    composerSendBg = Color(0xFFFF6363),
    composerSendInk = Color(0xFF07080A),
    needsYouBg = Color(0x24F5BD66),
    needsYouInk = Color(0xFFF5BD66),
    needsYouBorder = Color(0x47F5BD66),
    bubbleOwnBorder = Color(0x12FFFFFF),
    rowPressed = Color(0xFF191B20),
)

/**
 * All 11 botanical entity swatches from DESIGN.md section 2.5 (including Butter).
 * Used for human initial tiles, tags, and entity accents.
 */
object TownNaturePalette {
    val Sun = Color(0xFFC85028)
    val Lichen = Color(0xFF6C781E)
    val Rain = Color(0xFF3A7E85)
    val Butter = Color(0xFF857200)
    val Lake = Color(0xFF3D7D63)
    val Bubblegum = Color(0xFFC4406D)
    val Grass = Color(0xFF497A4D)
    val Lavender = Color(0xFF7F5D99)
    val Acorn = Color(0xFF966718)
    val Bluebell = Color(0xFF4D6FA8)
    val Fawn = Color(0xFF8C5F57)

    val HumanTileSwatches: List<Color> = listOf(Lake, Bluebell, Acorn, Grass, Fawn)
}

/**
 * Semantic Town telemetry palette aligned verbatim with Web's visual-theme.css
 * (--telemetry-weights, --telemetry-kv, --telemetry-compute, --telemetry-wired,
 * --telemetry-apps, --telemetry-compressed, plus pinned/multimodal/voice).
 */
@Immutable
data class TownTelemetryColors(
    val pinned: Color,
    val weights: Color,
    val kv: Color,
    val compute: Color,
    val multimodal: Color,
    val voice: Color,
    val wired: Color,
    val apps: Color,
    val compressed: Color,
    val free: Color,
    val ringTrack: Color,
    val ringMuted: Color,
    val ringWarn: Color,
    val ringBad: Color,
    val ok: Color,
    val warn: Color,
    val bad: Color,
    val marker: Color,
)

fun townTelemetryColors(colors: TownColors): TownTelemetryColors = TownTelemetryColors(
    pinned = Color(0xFF509578),
    weights = Color(0xFF4E9BA2),
    kv = Color(0xFF698CC7),
    compute = Color(0xFFA17CB9),
    multimodal = Color(0xFF5E9662),
    voice = Color(0xFF839127),
    wired = Color(0xFFB07F77),
    apps = Color(0xFFB88022),
    compressed = Color(0xFFA08E00),
    free = colors.muted,
    ringTrack = colors.borderHairline,
    ringMuted = colors.inkMuted,
    ringWarn = colors.warn,
    ringBad = colors.danger,
    ok = colors.successDot,
    warn = colors.warn,
    bad = colors.danger,
    marker = colors.inkSecondary,
)

@Immutable
data class TownShapes(
    val badge: RoundedCornerShape = RoundedCornerShape(4.dp),
    val thumb: RoundedCornerShape = RoundedCornerShape(6.dp),
    val control: RoundedCornerShape = RoundedCornerShape(8.dp),
    val card: RoundedCornerShape = RoundedCornerShape(12.dp),
    val bubble: RoundedCornerShape = RoundedCornerShape(12.dp),
    val bubbleOwn: RoundedCornerShape = RoundedCornerShape(16.dp),
    val composer: RoundedCornerShape = RoundedCornerShape(16.dp),
    val composerPill: RoundedCornerShape = RoundedCornerShape(24.dp),
    val sheet: RoundedCornerShape = RoundedCornerShape(topStart = 18.dp, topEnd = 18.dp),
    val avatar: RoundedCornerShape = RoundedCornerShape(percent = 20),
    val pill: RoundedCornerShape = RoundedCornerShape(percent = 50),
)

@Immutable
data class TownSpacing(
    val unit: Dp = 4.dp,
    val pageHorizontal: Dp = 16.dp,
    val cardPadding: Dp = 14.dp,
    val sectionGap: Dp = 12.dp,
    val rowIconWell: Dp = 40.dp,
    val rowDividerWellInset: Dp = 68.dp,
    val roomDividerInset: Dp = 74.dp,
    val chatGroupedGap: Dp = 4.dp,
    val chatTurnGap: Dp = 16.dp,
    val touchTarget: Dp = 48.dp,
    val hairline: Dp = 0.5.dp,
)

/** Calibrated vertical spacing between chat items: tighter within one speaker's burst, wider across speaker turns. */
object ChatTimelineRhythm {
    val groupedGap: Dp = 4.dp
    val turnGap: Dp = 16.dp

    fun topSpacing(isFirst: Boolean, groupedWithPrevious: Boolean): Dp = when {
        isFirst -> 0.dp
        groupedWithPrevious -> groupedGap
        else -> turnGap
    }
}

private val NoFontPadding = PlatformTextStyle(includeFontPadding = false)

/**
 * Geist Variable Latin subset (SIL OFL 1.1, see DESIGN.md section 8.4) mapped to Town's
 * calibrated optical weights (400 / 470 / 580 / 640); Android API 26+ automatically falls
 * back to locale-aware Noto Sans CJK for Chinese and other non-Latin glyphs.
 */
@OptIn(ExperimentalTextApi::class)
val GeistSansFamily: FontFamily = FontFamily(
    Font(
        resId = R.font.geist_variable,
        weight = FontWeight.Normal,
        variationSettings = FontVariation.Settings(FontVariation.weight(400)),
    ),
    Font(
        resId = R.font.geist_variable,
        weight = FontWeight.Medium,
        variationSettings = FontVariation.Settings(FontVariation.weight(470)),
    ),
    Font(
        resId = R.font.geist_variable,
        weight = FontWeight.SemiBold,
        variationSettings = FontVariation.Settings(FontVariation.weight(580)),
    ),
    Font(
        resId = R.font.geist_variable,
        weight = FontWeight.Bold,
        variationSettings = FontVariation.Settings(FontVariation.weight(640)),
    ),
)

@Immutable
data class TownTypography(
    val sansFamily: FontFamily = GeistSansFamily,
    val monoFamily: FontFamily = FontFamily.Monospace,
    val rootHeader: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.SemiBold,
        fontSize = 24.sp,
        lineHeight = 30.sp,
        letterSpacing = (-0.45).sp,
        platformStyle = NoFontPadding,
    ),
    val subScreenTitle: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.SemiBold,
        fontSize = 16.5.sp,
        lineHeight = 21.sp,
        letterSpacing = (-0.25).sp,
        platformStyle = NoFontPadding,
    ),
    val cardTitle: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.SemiBold,
        fontSize = 15.5.sp,
        lineHeight = 20.sp,
        letterSpacing = (-0.22).sp,
        platformStyle = NoFontPadding,
    ),
    val rowTitle: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Medium,
        fontSize = 15.sp,
        lineHeight = 20.sp,
        letterSpacing = (-0.15).sp,
        platformStyle = NoFontPadding,
    ),
    val body: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Normal,
        fontSize = 14.5.sp,
        lineHeight = 21.5.sp,
        platformStyle = NoFontPadding,
    ),
    val button: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Medium,
        fontSize = 13.sp,
        lineHeight = 16.sp,
        letterSpacing = (-0.05).sp,
        platformStyle = NoFontPadding,
    ),
    val meta: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Normal,
        fontSize = 12.5.sp,
        lineHeight = 17.sp,
        platformStyle = NoFontPadding,
    ),
    val eyebrow: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Medium,
        fontSize = 12.sp,
        lineHeight = 16.sp,
        letterSpacing = 0.1.sp,
        platformStyle = NoFontPadding,
    ),
    val badge: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Medium,
        fontSize = 11.5.sp,
        lineHeight = 15.sp,
        platformStyle = NoFontPadding,
    ),
    val navLabel: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Medium,
        fontSize = 10.sp,
        lineHeight = 12.sp,
        platformStyle = NoFontPadding,
    ),
    val voiceCaptionLive: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Medium,
        fontSize = 21.sp,
        lineHeight = 30.sp,
        letterSpacing = (-0.35).sp,
        platformStyle = NoFontPadding,
    ),
    val voiceCaptionPrev: TextStyle = TextStyle(
        fontFamily = GeistSansFamily,
        fontWeight = FontWeight.Normal,
        fontSize = 15.sp,
        lineHeight = 22.sp,
        platformStyle = NoFontPadding,
    ),
    val code: TextStyle = TextStyle(
        fontFamily = FontFamily.Monospace,
        fontWeight = FontWeight.Normal,
        fontSize = 11.5.sp,
        lineHeight = 17.sp,
        fontFeatureSettings = "tnum",
        platformStyle = NoFontPadding,
    ),
)

/** Returns a copy of this TextStyle with tabular numerals enabled for timestamps and counts. */
fun TextStyle.tabular(): TextStyle = copy(fontFeatureSettings = "tnum")

/**
 * Tactile feedback wrapper governed by the user's haptics preference, rich haptics
 * toggle, and OS power-save state. Quietly no-ops when suppressed so callers can
 * trigger semantic choreography unconditionally.
 */
@Stable
class TownHaptics(
    private val enabled: Boolean,
    private val platform: HapticFeedback,
    private val richEnabled: Boolean = true,
    private val isPowerSaveMode: Boolean = false,
    private val driver: AndroidHapticDriver? = null,
    private val view: View? = null,
) {
    fun perform(
        event: TownHapticEvent,
        richEnabledOverride: Boolean? = null,
        appEnabledOverride: Boolean? = null,
    ) {
        val effectiveEnabled = appEnabledOverride ?: enabled
        if (!effectiveEnabled) return
        val effectiveRich = richEnabledOverride ?: richEnabled
        val hw = driver
        if (hw != null) {
            hw.perform(
                event = event,
                appEnabled = effectiveEnabled,
                richEnabled = effectiveRich,
                isPowerSaveMode = isPowerSaveMode,
                view = view,
                composeHaptics = platform,
            )
            return
        }
        if (isPowerSaveMode && event != TownHapticEvent.DESTRUCTIVE_WARNING) return
        val fallbackType = when (event) {
            TownHapticEvent.TICK,
            TownHapticEvent.STREAM_START,
            TownHapticEvent.STREAM_COMPLETE,
            TownHapticEvent.PTT_RELEASE,
            -> HapticFeedbackType.TextHandleMove
            else -> HapticFeedbackType.LongPress
        }
        platform.performHapticFeedback(fallbackType)
    }

    fun tick() = perform(TownHapticEvent.TICK)
    fun confirm() = perform(TownHapticEvent.CONFIRM)
    fun approve() = perform(TownHapticEvent.APPROVE)
    fun reject() = perform(TownHapticEvent.REJECT)
    fun destructiveWarning() = perform(TownHapticEvent.DESTRUCTIVE_WARNING)
    fun streamStart() = perform(TownHapticEvent.STREAM_START)
    fun streamComplete() = perform(TownHapticEvent.STREAM_COMPLETE)
    fun pullSnap() = perform(TownHapticEvent.PULL_SNAP)
    fun swipeLatch() = perform(TownHapticEvent.SWIPE_LATCH)
    fun pttPress() = perform(TownHapticEvent.PTT_PRESS)
    fun pttLock() = perform(TownHapticEvent.PTT_LOCK)
    fun pttRelease() = perform(TownHapticEvent.PTT_RELEASE)
    fun qrSuccess() = perform(TownHapticEvent.QR_SUCCESS)
    fun errorBump() = perform(TownHapticEvent.ERROR_BUMP)
}

val LocalTownColors = staticCompositionLocalOf { TownLightColors }
val LocalTownTelemetryColors = staticCompositionLocalOf { townTelemetryColors(TownLightColors) }
val LocalTownShapes = staticCompositionLocalOf { TownShapes() }
val LocalTownTypography = staticCompositionLocalOf { TownTypography() }
val LocalTownSpacing = staticCompositionLocalOf { TownSpacing() }
val LocalTownHaptics = staticCompositionLocalOf<TownHaptics?> { null }
val LocalTownAdaptive = staticCompositionLocalOf { TownAdaptiveLayout.CompactDefault }
val LocalTownPowerState = staticCompositionLocalOf { DevicePowerState() }
val LocalTownUxPrefs = staticCompositionLocalOf { UxPreferencesState() }
val LocalTownUxPrefsStore = staticCompositionLocalOf<UxPreferencesStore?> { null }

object TownTheme {
    val colors: TownColors
        @Composable
        @ReadOnlyComposable
        get() = LocalTownColors.current

    val telemetry: TownTelemetryColors
        @Composable
        @ReadOnlyComposable
        get() = LocalTownTelemetryColors.current

    val shapes: TownShapes
        @Composable
        @ReadOnlyComposable
        get() = LocalTownShapes.current

    val typography: TownTypography
        @Composable
        @ReadOnlyComposable
        get() = LocalTownTypography.current

    val spacing: TownSpacing
        @Composable
        @ReadOnlyComposable
        get() = LocalTownSpacing.current

    val haptics: TownHaptics?
        @Composable
        @ReadOnlyComposable
        get() = LocalTownHaptics.current

    val adaptive: TownAdaptiveLayout
        @Composable
        @ReadOnlyComposable
        get() = LocalTownAdaptive.current

    val posture: DisplayPostureState
        @Composable
        @ReadOnlyComposable
        get() = LocalDisplayPosture.current

    val powerState: DevicePowerState
        @Composable
        @ReadOnlyComposable
        get() = LocalTownPowerState.current

    val uxPrefs: UxPreferencesState
        @Composable
        @ReadOnlyComposable
        get() = LocalTownUxPrefs.current
}

@Composable
fun TownTheme(
    darkTheme: Boolean,
    hapticsEnabled: Boolean = true,
    adaptive: TownAdaptiveLayout = TownAdaptiveLayout.CompactDefault,
    powerState: DevicePowerState = DevicePowerState(),
    uxPrefs: UxPreferencesState = UxPreferencesState(),
    uxPrefsStore: UxPreferencesStore? = null,
    content: @Composable () -> Unit,
) {
    val colors = OledThemePolicy.resolveTownColors(
        darkTheme = darkTheme,
        oledTrueBlackEnabled = uxPrefs.oledTrueBlackEnabled,
    )
    val telemetry = remember(colors) { townTelemetryColors(colors) }
    val posture = remember(adaptive) { FoldablePosturePolicy.fromAdaptiveLayout(adaptive) }
    val shapes = TownShapes()
    val typography = TownTypography()
    val spacing = TownSpacing()
    val context = LocalContext.current
    val view = LocalView.current
    val platformHaptics = LocalHapticFeedback.current
    val hapticDriver = remember(context) { AndroidHapticDriver(context) }
    val effectivePowerState = remember(powerState, uxPrefs.powerSaveMotionGuard) {
        powerState.copy(motionGuardEnabled = uxPrefs.powerSaveMotionGuard)
    }
    val suppressNonCriticalHaptics = !effectivePowerState.allowRichHaptics
    val haptics = remember(
        hapticsEnabled,
        uxPrefs.richHapticsEnabled,
        suppressNonCriticalHaptics,
        platformHaptics,
        hapticDriver,
        view,
    ) {
        TownHaptics(
            enabled = hapticsEnabled,
            platform = platformHaptics,
            richEnabled = uxPrefs.richHapticsEnabled,
            isPowerSaveMode = suppressNonCriticalHaptics,
            driver = hapticDriver,
            view = view,
        )
    }

    // Override Material 3 defaults strictly to neutral Town ink-on-paper (or pure #000000 OLED);
    // surfaceTint = Color.Transparent kills purple/blue tonal elevation wash.
    val m3Colors = OledThemePolicy.resolveMaterialColorScheme(
        darkTheme = darkTheme,
        oledTrueBlackEnabled = uxPrefs.oledTrueBlackEnabled,
        colors = colors,
    )

    val m3Shapes = Shapes(
        extraSmall = shapes.badge,
        small = shapes.thumb,
        medium = shapes.control,
        large = shapes.card,
        extraLarge = shapes.composer,
    )

    val m3Typography = Typography(
        titleLarge = typography.rootHeader,
        titleMedium = typography.subScreenTitle,
        titleSmall = typography.cardTitle,
        bodyLarge = typography.body,
        bodyMedium = typography.body,
        bodySmall = typography.meta,
        labelLarge = typography.button,
        labelMedium = typography.badge,
        labelSmall = typography.navLabel,
    )

    val quietRipple = RippleConfiguration(
        color = colors.ink,
        rippleAlpha = RippleAlpha(
            draggedAlpha = 0.08f,
            focusedAlpha = 0.08f,
            hoveredAlpha = 0.04f,
            pressedAlpha = 0.06f,
        ),
    )

    CompositionLocalProvider(
        LocalTownColors provides colors,
        LocalTownTelemetryColors provides telemetry,
        LocalTownShapes provides shapes,
        LocalTownTypography provides typography,
        LocalTownSpacing provides spacing,
        LocalTownHaptics provides haptics,
        LocalTownAdaptive provides adaptive,
        LocalDisplayPosture provides posture,
        LocalTownPowerState provides effectivePowerState,
        LocalTownUxPrefs provides uxPrefs,
        LocalTownUxPrefsStore provides uxPrefsStore,
        LocalRippleConfiguration provides quietRipple,
    ) {
        MaterialTheme(
            colorScheme = m3Colors,
            shapes = m3Shapes,
            typography = m3Typography,
            content = content,
        )
    }
}
