package dev.oldwinter.lingerx.ui.components

import androidx.annotation.DrawableRes
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.SheetState
import androidx.compose.material3.Text
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.ui.theme.TownColors
import dev.oldwinter.lingerx.ui.theme.TownTheme
import dev.oldwinter.lingerx.ui.theme.tabular

/**
 * Architectural Town bottom sheet wrapping Material 3 ModalBottomSheet with warm paper surface,
 * 24dp top corners, crisp 34x3.5dp grabber handle, 42% black scrim, optional title header,
 * and clean edge-to-edge navigation-bar + IME inset handling.
 */
@Composable
fun TownModalSheet(
    onDismissRequest: () -> Unit,
    modifier: Modifier = Modifier,
    title: String? = null,
    subtitle: String? = null,
    sheetState: SheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
    trailingHeader: (@Composable () -> Unit)? = null,
    centerHeader: Boolean = false,
    contentPadding: PaddingValues = PaddingValues(horizontal = 20.dp, vertical = 14.dp),
    scrollable: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = TownTheme.colors
    ModalBottomSheet(
        onDismissRequest = onDismissRequest,
        modifier = modifier.statusBarsPadding(),
        sheetState = sheetState,
        sheetMaxWidth = TownTheme.adaptive.sheetMaxWidth,
        shape = TownTheme.shapes.sheet,
        containerColor = colors.surface,
        contentColor = colors.ink,
        tonalElevation = 0.dp,
        scrimColor = colors.scrim,
        contentWindowInsets = { WindowInsets(0, 0, 0, 0) },
        dragHandle = {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 10.dp, bottom = 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Box(
                    modifier = Modifier
                        .size(width = 36.dp, height = 4.dp)
                        .clip(CircleShape)
                        .background(colors.borderStrong),
                )
            }
        },
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding(),
        ) {
            if (!title.isNullOrBlank()) {
                if (centerHeader) {
                    val slotClearance = if (trailingHeader != null) TownTheme.spacing.touchTarget else 0.dp
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = TownTheme.spacing.touchTarget)
                            .padding(horizontal = 16.dp, vertical = 6.dp),
                    ) {
                        Column(
                            modifier = Modifier
                                .align(Alignment.Center)
                                .fillMaxWidth()
                                .padding(horizontal = slotClearance),
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = title,
                                style = TownTheme.typography.subScreenTitle,
                                color = colors.ink,
                                textAlign = TextAlign.Center,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!subtitle.isNullOrBlank()) {
                                Text(
                                    text = subtitle,
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    textAlign = TextAlign.Center,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (trailingHeader != null) {
                            Box(modifier = Modifier.align(Alignment.CenterEnd)) {
                                trailingHeader()
                            }
                        }
                    }
                } else {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 20.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = title,
                                style = TownTheme.typography.subScreenTitle,
                                color = colors.ink,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            if (!subtitle.isNullOrBlank()) {
                                Text(
                                    text = subtitle,
                                    style = TownTheme.typography.meta,
                                    color = colors.inkMuted,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }
                        if (trailingHeader != null) {
                            trailingHeader()
                        }
                    }
                }
                TownHairline(color = colors.borderHairline)
            }

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(if (scrollable) Modifier.verticalScroll(rememberScrollState()) else Modifier)
                    .padding(contentPadding),
                content = content,
            )
        }
    }
}

/**
 * Warm architectural input field (48dp min height, 10dp radius, muted surface,
 * 1dp ink border on focus / 0.75dp hairline unfocused, optional password masking,
 * keyboard configuration, and optional trailing clear button).
 */
@Composable
fun TownTextField(
    value: String,
    onValueChange: (String) -> Unit,
    modifier: Modifier = Modifier,
    label: String? = null,
    placeholder: String = "",
    singleLine: Boolean = true,
    maxLines: Int = if (singleLine) 1 else 4,
    enabled: Boolean = true,
    isError: Boolean = false,
    isPassword: Boolean = false,
    showClearButton: Boolean = true,
    keyboardOptions: KeyboardOptions = KeyboardOptions.Default,
    keyboardActions: KeyboardActions = KeyboardActions.Default,
    @DrawableRes leadingIconRes: Int? = null,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    var focused by remember { mutableStateOf(false) }
    var passwordVisible by remember(isPassword) { mutableStateOf(false) }

    val reduceMotion = TownTheme.powerState.reduceMotion
    val targetBorderColor = when {
        isError -> colors.danger
        focused -> colors.ink
        else -> colors.borderHairline
    }
    val borderColor = if (reduceMotion) {
        targetBorderColor
    } else {
        animateColorAsState(
            targetValue = targetBorderColor,
            animationSpec = tween(durationMillis = 120),
            label = "town_text_field_border",
        ).value
    }
    val borderWidth = if (focused || isError) 1.dp else 0.75.dp
    val fieldShape = TownTheme.shapes.control
    val showClear = showClearButton && enabled && value.isNotEmpty()
    val hasTrailingControl = showClear || isPassword

    Column(modifier = modifier.fillMaxWidth()) {
        if (!label.isNullOrBlank()) {
            Text(
                text = label,
                style = TownTheme.typography.eyebrow,
                color = if (isError) colors.danger else colors.inkMuted,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(bottom = 6.dp),
            )
        }

        // Keep vertical padding on the input slot rather than around the 44dp trailing icons
        // so typing the first character never causes a +16dp vertical layout jump.
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 48.dp)
                .clip(fieldShape)
                .background(colors.muted)
                .border(borderWidth, borderColor, fieldShape)
                .padding(
                    start = 14.dp,
                    end = if (hasTrailingControl) 4.dp else 14.dp,
                    top = 2.dp,
                    bottom = 2.dp,
                ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (leadingIconRes != null) {
                TownIcon(
                    resId = leadingIconRes,
                    contentDescription = null,
                    size = 16.dp,
                    tint = if (focused) colors.ink else colors.inkMuted,
                    modifier = Modifier.padding(end = 4.dp),
                )
            }

            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                enabled = enabled,
                singleLine = singleLine,
                maxLines = maxLines,
                textStyle = TownTheme.typography.body.copy(
                    color = if (enabled) colors.ink else colors.inkMuted,
                ),
                cursorBrush = SolidColor(colors.focus),
                visualTransformation = if (isPassword && !passwordVisible) {
                    PasswordVisualTransformation()
                } else {
                    VisualTransformation.None
                },
                keyboardOptions = keyboardOptions,
                keyboardActions = keyboardActions,
                modifier = Modifier
                    .weight(1f)
                    .padding(vertical = 8.dp)
                    .onFocusChanged { focused = it.isFocused },
                decorationBox = { innerTextField ->
                    Box(contentAlignment = Alignment.CenterStart) {
                        if (value.isEmpty() && placeholder.isNotEmpty()) {
                            Text(
                                text = placeholder,
                                style = TownTheme.typography.body,
                                color = colors.inkSubtle,
                                maxLines = if (singleLine) 1 else maxLines,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        innerTextField()
                    }
                },
            )

            if (isPassword) {
                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .clickable(role = Role.Button) {
                            haptics?.tick()
                            passwordVisible = !passwordVisible
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = if (passwordVisible) R.drawable.ic_town_eye_off else R.drawable.ic_town_eye,
                        contentDescription = stringResource(
                            if (passwordVisible) R.string.common_hide_password else R.string.common_show_password,
                        ),
                        size = 16.dp,
                        tint = colors.inkMuted,
                    )
                }
            }

            if (showClear) {
                Box(
                    modifier = Modifier
                        .size(TownTheme.spacing.touchTarget)
                        .clip(CircleShape)
                        .clickable(role = Role.Button) {
                            haptics?.tick()
                            onValueChange("")
                        },
                    contentAlignment = Alignment.Center,
                ) {
                    TownIcon(
                        resId = R.drawable.ic_town_close,
                        contentDescription = stringResource(R.string.common_clear),
                        size = 15.dp,
                        tint = colors.inkMuted,
                    )
                }
            }
        }
    }
}

/**
 * Primary ink action button (44dp min height, 10dp radius, optional spinner, tactile confirm).
 */
@Composable
fun TownPrimaryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
    @DrawableRes leadingIconRes: Int? = null,
    horizontalPadding: Dp = 16.dp,
    maxLines: Int = 1,
) {
    val colors = TownTheme.colors
    TownSheetButton(
        label = label,
        onClick = onClick,
        containerColor = if (enabled || loading) colors.ink else colors.ink.copy(alpha = 0.42f),
        contentColor = colors.onPrimary,
        borderColor = Color.Transparent,
        enabled = enabled,
        loading = loading,
        leadingIconRes = leadingIconRes,
        horizontalPadding = horizontalPadding,
        maxLines = maxLines,
        modifier = modifier,
    )
}

/**
 * Quiet secondary muted action button (44dp min height, 10dp radius, hairline border, tactile confirm).
 */
@Composable
fun TownSecondaryButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
    @DrawableRes leadingIconRes: Int? = null,
    horizontalPadding: Dp = 16.dp,
    maxLines: Int = 1,
) {
    val colors = TownTheme.colors
    TownSheetButton(
        label = label,
        onClick = onClick,
        containerColor = colors.muted,
        contentColor = if (enabled || loading) colors.ink else colors.inkSubtle,
        borderColor = colors.borderHairline,
        enabled = enabled,
        loading = loading,
        leadingIconRes = leadingIconRes,
        horizontalPadding = horizontalPadding,
        maxLines = maxLines,
        modifier = modifier,
    )
}

/**
 * Restrained destructive action button (44dp min height, 10dp radius, soft danger surface, tactile confirm).
 */
@Composable
fun TownDestructiveButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
    @DrawableRes leadingIconRes: Int? = null,
    horizontalPadding: Dp = 16.dp,
    maxLines: Int = 1,
) {
    val colors = TownTheme.colors
    TownSheetButton(
        label = label,
        onClick = onClick,
        containerColor = colors.dangerSoft,
        contentColor = if (enabled || loading) colors.danger else colors.danger.copy(alpha = 0.48f),
        borderColor = colors.danger.copy(alpha = 0.20f),
        enabled = enabled,
        loading = loading,
        leadingIconRes = leadingIconRes,
        horizontalPadding = horizontalPadding,
        maxLines = maxLines,
        modifier = modifier,
    )
}

internal fun solidDestructiveButtonColors(colors: TownColors): Pair<Color, Color> =
    if (colors.isDark) {
        // #FF8585 background with #07080A ink (~8.2:1 WCAG AAA contrast)
        colors.danger to colors.onPrimary
    } else {
        // #B8320A background with #FFFFFF ink (~6.3:1 WCAG AA+ contrast)
        colors.danger to colors.onFill
    }

/**
 * High-contrast solid destructive action button (44dp min height, 10dp radius, tactile confirm).
 * Designed for final confirmation inside tinted danger callouts so label contrast remains >= 6:1
 * in both light and dark themes.
 */
@Composable
fun TownSolidDestructiveButton(
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
    loading: Boolean = false,
    @DrawableRes leadingIconRes: Int? = null,
    horizontalPadding: Dp = 16.dp,
    maxLines: Int = 1,
) {
    val (solidContainer, solidContent) = solidDestructiveButtonColors(TownTheme.colors)
    TownSheetButton(
        label = label,
        onClick = onClick,
        containerColor = if (enabled || loading) solidContainer else solidContainer.copy(alpha = 0.42f),
        contentColor = solidContent,
        borderColor = Color.Transparent,
        enabled = enabled,
        loading = loading,
        leadingIconRes = leadingIconRes,
        horizontalPadding = horizontalPadding,
        maxLines = maxLines,
        modifier = modifier,
    )
}

@Composable
private fun TownSheetButton(
    label: String,
    onClick: () -> Unit,
    containerColor: Color,
    contentColor: Color,
    borderColor: Color,
    enabled: Boolean,
    loading: Boolean,
    @DrawableRes leadingIconRes: Int?,
    modifier: Modifier = Modifier,
    horizontalPadding: Dp = 16.dp,
    maxLines: Int = 1,
) {
    val haptics = TownTheme.haptics
    val shape = TownTheme.shapes.control
    val verticalPadding = if (maxLines > 1) 6.dp else 0.dp
    Row(
        modifier = modifier
            .heightIn(min = TownTheme.spacing.touchTarget)
            .clip(shape)
            .background(containerColor)
            .then(
                if (borderColor != Color.Transparent) {
                    Modifier.border(0.75.dp, borderColor, shape)
                } else {
                    Modifier
                },
            )
            .clickable(
                enabled = enabled && !loading,
                role = Role.Button,
                onClick = {
                    haptics?.confirm()
                    onClick()
                },
            )
            .padding(horizontal = horizontalPadding, vertical = verticalPadding),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp, Alignment.CenterHorizontally),
    ) {
        // Mirror Desktop button.tsx: prepend spinner while keeping button label visible.
        if (loading) {
            CircularProgressIndicator(
                modifier = Modifier.size(15.dp),
                strokeWidth = 1.8.dp,
                color = contentColor,
            )
        } else if (leadingIconRes != null) {
            TownIcon(
                resId = leadingIconRes,
                contentDescription = null,
                size = 16.dp,
                tint = contentColor,
            )
        }
        Text(
            text = label,
            style = TownTheme.typography.button.copy(
                fontWeight = FontWeight.SemiBold,
                fontSize = 14.sp,
                lineHeight = if (maxLines > 1) 17.sp else TownTheme.typography.button.lineHeight,
            ),
            color = contentColor,
            textAlign = TextAlign.Center,
            maxLines = maxLines,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

/**
 * Flush 50dp bottom-sheet action row with a 30dp muted icon tile, rowTitle,
 * optional subtitle, optional trailing hint text / chevron, and haptic tick.
 */
@Composable
fun TownSheetActionRow(
    @DrawableRes iconRes: Int,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    subtitle: String? = null,
    trailingText: String? = null,
    showChevron: Boolean = true,
    destructive: Boolean = false,
    enabled: Boolean = true,
    iconRotation: Float = 0f,
    subtitleMaxLines: Int = 1,
) {
    val colors = TownTheme.colors
    val haptics = TownTheme.haptics
    val iconTint = when {
        !enabled -> colors.inkSubtle
        destructive -> colors.danger
        else -> colors.ink
    }
    val labelColor = when {
        !enabled -> colors.inkSubtle
        destructive -> colors.danger
        else -> colors.ink
    }

    Row(
        modifier = modifier
            .fillMaxWidth()
            .heightIn(min = 50.dp)
            .clickable(
                enabled = enabled,
                role = Role.Button,
                onClick = {
                    haptics?.tick()
                    onClick()
                },
            )
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(30.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(if (destructive) colors.dangerSoft else colors.muted),
            contentAlignment = Alignment.Center,
        ) {
            TownIcon(
                resId = iconRes,
                contentDescription = null,
                size = 16.dp,
                tint = iconTint,
                modifier = if (iconRotation != 0f) Modifier.rotate(iconRotation) else Modifier,
            )
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(1.dp),
        ) {
            Text(
                text = label,
                style = TownTheme.typography.rowTitle,
                color = labelColor,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                    color = colors.inkMuted,
                    maxLines = subtitleMaxLines,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (!trailingText.isNullOrBlank()) {
            Text(
                text = trailingText,
                style = TownTheme.typography.badge.tabular(),
                color = colors.inkMuted,
                maxLines = 1,
            )
        }

        if (showChevron) {
            TownIcon(
                resId = R.drawable.ic_town_chevron_right,
                contentDescription = null,
                size = 15.dp,
                tint = colors.inkSubtle,
            )
        }
    }
}
