package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ExperimentalFeatureId
import dev.oldwinter.lingerx.ui.components.LocalExperimentalFeatures
import dev.oldwinter.lingerx.ui.components.LocalModes
import dev.oldwinter.lingerx.ui.components.TownCompactButton
import dev.oldwinter.lingerx.ui.components.TownHairline
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Settings -> Experimental features sub-screen.
 * Displays account-scoped opt-in switches for Android-applicable Labs features,
 * grouped into Previews and Diagnostics with a one-tap "Disable all" + Undo toast.
 */
@Composable
fun SettingsLabsScreen(
    onBack: () -> Unit,
    onShowUndoToast: (message: String, actionLabel: String, onAction: () -> Unit) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val labs = LocalExperimentalFeatures.current
    val modes = LocalModes.current
    val simple = modes?.session?.simple == true

    val undoLabel = stringResource(R.string.labs_undo)
    val disabledOneFmt = stringResource(R.string.labs_disabled_one_toast)
    val disabledAllFmt = stringResource(R.string.labs_disabled_all_toast)

    SettingsDepthScaffold(
        title = stringResource(R.string.labs_title),
        subtitle = stringResource(R.string.labs_subtitle),
        onBack = onBack,
        modifier = modifier,
    ) {
        SettingsDepthCard(
            verticalPadding = 12.dp,
            spacing = 10.dp,
        ) {
            Text(
                text = stringResource(R.string.labs_intro),
                style = TownTheme.typography.meta,
                color = colors.inkMuted,
            )
            if (simple) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(TownTheme.shapes.control)
                        .background(colors.muted)
                        .border(0.75.dp, colors.borderHairline, TownTheme.shapes.control)
                        .padding(horizontal = 10.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        text = stringResource(R.string.labs_simple_mode_notice),
                        style = TownTheme.typography.badge.copy(fontWeight = FontWeight.Normal),
                        color = colors.inkMuted,
                    )
                }
            }
            TownCompactButton(
                label = stringResource(R.string.labs_disable_all),
                enabled = (labs?.enabledCount ?: 0) > 0,
                fillWidth = true,
                onClick = {
                    val session = labs ?: return@TownCompactButton
                    val previous = session.disableAll()
                    if (previous.isEmpty()) return@TownCompactButton
                    val toastText = if (previous.size == 1) {
                        disabledOneFmt
                    } else {
                        disabledAllFmt.format(previous.size)
                    }
                    onShowUndoToast(toastText, undoLabel) {
                        session.restore(previous)
                    }
                },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        SettingsDepthEyebrow(stringResource(R.string.labs_section_previews))
        SettingsDepthCard(verticalPadding = 8.dp, spacing = 4.dp) {
            val previewItems = listOf(
                Triple(
                    ExperimentalFeatureId.TEAR_OFF_PINNED_CARDS,
                    R.string.labs_feature_tear_off_title,
                    R.string.labs_feature_tear_off_desc,
                ),
                Triple(
                    ExperimentalFeatureId.LOCAL_JURY,
                    R.string.labs_feature_local_jury_title,
                    R.string.labs_feature_local_jury_desc,
                ),
                Triple(
                    ExperimentalFeatureId.VOICE_COMPANION_BOT_FM,
                    R.string.labs_feature_briefing_title,
                    R.string.labs_feature_briefing_desc,
                ),
            )
            previewItems.forEachIndexed { index, (featureId, titleRes, descRes) ->
                if (index > 0) TownHairline()
                SettingsDepthToggleRow(
                    label = stringResource(titleRes),
                    subtitle = stringResource(descRes),
                    checked = labs?.isRawEnabled(featureId) == true,
                    enabled = labs != null,
                    onCheckedChange = { next -> labs?.setEnabled(featureId, next) },
                )
            }
        }

        SettingsDepthEyebrow(stringResource(R.string.labs_section_diagnostics))
        SettingsDepthCard(verticalPadding = 8.dp, spacing = 4.dp) {
            SettingsDepthToggleRow(
                label = stringResource(R.string.labs_feature_instant_replay_title),
                subtitle = stringResource(R.string.labs_feature_instant_replay_desc),
                checked = labs?.isRawEnabled(ExperimentalFeatureId.INSTANT_REPLAY) == true,
                enabled = labs != null,
                onCheckedChange = { next ->
                    labs?.setEnabled(ExperimentalFeatureId.INSTANT_REPLAY, next)
                },
            )
        }
    }
}
