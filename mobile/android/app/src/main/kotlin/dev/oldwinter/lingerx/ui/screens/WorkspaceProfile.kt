package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.AttachmentImageLoader
import dev.oldwinter.lingerx.core.CoreScopeDto
import dev.oldwinter.lingerx.core.LibraryScopeDto
import dev.oldwinter.lingerx.core.settingsActor
import dev.oldwinter.lingerx.ui.components.TownActorAvatar
import dev.oldwinter.lingerx.ui.components.TownAgentAvatar
import dev.oldwinter.lingerx.ui.components.TownIcon
import dev.oldwinter.lingerx.ui.theme.TownTheme

@Composable
internal fun SettingsProfile(core: CoreScopeDto, library: LibraryScopeDto) {
    val config = LocalConfiguration.current
    if (config.screenHeightDp < 580 || config.fontScale > 1.25f) return
    val colors = TownTheme.colors
    BoxWithConstraints(Modifier.fillMaxWidth()) {
        if (maxWidth < 300.dp) return@BoxWithConstraints
        val actor = core.settingsActor()
        val name = actor?.displayName ?: stringResource(
            if (core.demoMode) R.string.graphite_demo_profile else R.string.graphite_guest,
        )
        val portrait = actor?.let { library.actorAvatars[it.id]?.imageUrl }
            ?.takeIf { it.isNotBlank() }?.let { AttachmentImageLoader.cached(it, 256) }
        Image(
            painterResource(R.drawable.profile_background), contentDescription = null,
            Modifier.fillMaxWidth().height(88.dp).clip(TownTheme.shapes.card), contentScale = ContentScale.Crop,
        )
        Row(
            Modifier.padding(start = 12.dp, top = 65.dp).fillMaxWidth().semantics(mergeDescendants = true) {},
            verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Box(Modifier.background(colors.canvas, TownTheme.shapes.card).padding(3.dp)
                .size(54.dp).clip(TownTheme.shapes.avatar).background(colors.attentionSurface),
                contentAlignment = Alignment.Center) {
                when {
                    portrait != null -> Image(portrait, null, Modifier.size(54.dp), contentScale = ContentScale.Crop)
                    actor != null -> TownActorAvatar(ActorRefDto(actor.id, actor.tenantId, actor.kind, name),
                        actorAvatars = emptyMap(), size = 54.dp)
                    else -> TownIcon(R.drawable.ic_graphite_person, null, 26.dp, colors.inkSecondary)
                }
            }
            Text(name, Modifier.padding(bottom = 6.dp), style = TownTheme.typography.subScreenTitle,
                color = colors.ink, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
    }
}

@Composable
internal fun ConnectionSummary(
    title: String,
    subtitle: String,
    status: String,
    dot: Color,
    onOpen: () -> Unit,
    route: @Composable () -> Unit,
) {
    val colors = TownTheme.colors
    Row(
        Modifier.fillMaxWidth().clip(TownTheme.shapes.card).background(colors.surface)
            .clickable(role = Role.Button, onClick = onOpen)
            .semantics { stateDescription = status }
            .padding(horizontal = 15.dp, vertical = 18.dp),
        horizontalArrangement = Arrangement.spacedBy(14.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        TownIcon(R.drawable.ic_graphite_monitor, null, 38.dp, colors.inkSecondary)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Text(title, style = TownTheme.typography.subScreenTitle, color = colors.ink,
                maxLines = 2, overflow = TextOverflow.Ellipsis)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(7.dp)) {
                Box(Modifier.size(8.dp).background(dot, CircleShape))
                Text(subtitle, style = TownTheme.typography.meta, color = colors.inkSecondary)
            }
            route()
        }
        SettingsChevron()
    }
}

@Composable
internal fun HelperFaces(core: CoreScopeDto, library: LibraryScopeDto) {
    val tenant = core.tenantId ?: core.activeHost?.tenantId
    if (tenant.isNullOrBlank() || core.biometricLocked) return
    if (LocalConfiguration.current.fontScale > 1.3f || LocalConfiguration.current.screenWidthDp < 350) return
    val agents = library.agents.map { it.actor }.filter {
        it.kind == "agent" && it.id.isNotBlank() && it.tenantId == tenant
    }.distinctBy { it.id }.take(3)
    Row(horizontalArrangement = Arrangement.spacedBy((-5).dp)) {
        for (agent in agents) {
            val avatar = library.actorAvatars[agent.id] ?: continue
            if (avatar.kind == "image") continue
            TownAgentAvatar(avatar, agent.id, null, size = 28.dp,
                modifier = Modifier.background(TownTheme.colors.canvasFlush, TownTheme.shapes.control).padding(2.dp))
        }
    }
}

@Composable
internal fun WorkspaceRow(
    icon: Int,
    title: String,
    onClick: () -> Unit,
    detail: String? = null,
    tint: Color = TownTheme.colors.inkSecondary,
    caption: String? = null,
    selected: Boolean = false,
    trailing: @Composable () -> Unit = {},
) {
    val colors = TownTheme.colors
    Row(
        Modifier.fillMaxWidth().heightIn(min = 54.dp).clip(TownTheme.shapes.control)
            .background(if (selected) colors.selectedRow else Color.Transparent)
            .clickable(role = Role.Button, onClick = onClick).padding(vertical = 9.dp, horizontal = 4.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically,
    ) {
        TownIcon(icon, null, 21.dp, tint)
        val stack = LocalConfiguration.current.run { screenWidthDp < 340 || fontScale > 1.18f }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(title, style = TownTheme.typography.rowTitle, color = colors.ink)
            if (caption != null) Text(caption, style = TownTheme.typography.meta, color = colors.inkMuted)
            if (detail != null && stack) Text(detail, style = TownTheme.typography.meta, color = colors.inkMuted)
        }
        trailing()
        if (detail != null && !stack) Text(detail, style = TownTheme.typography.meta, color = colors.inkMuted)
        SettingsChevron()
    }
}
