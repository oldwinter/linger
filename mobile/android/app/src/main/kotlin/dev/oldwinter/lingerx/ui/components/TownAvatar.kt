package dev.oldwinter.lingerx.ui.components

import androidx.annotation.DrawableRes
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.oldwinter.lingerx.R
import dev.oldwinter.lingerx.core.ActorRefDto
import dev.oldwinter.lingerx.core.AttachmentImageLoader
import dev.oldwinter.lingerx.core.ResolvedAvatarDto
import dev.oldwinter.lingerx.core.RoomListItemDto
import dev.oldwinter.lingerx.ui.theme.TownNaturePalette
import dev.oldwinter.lingerx.ui.theme.TownTheme

/**
 * Canonical 24-figure gallery matching apps/web/src/features/rooms/members/agent-avatar.ts
 * and mobile/corebridge/avatars.go verbatim (order is hash-significant).
 */
data class CanonicalAvatarEntry(
    val figure: String,
    @param:DrawableRes val drawableRes: Int,
    val defaultBg: Color,
)

object TownAvatars {
    val gallery: List<CanonicalAvatarEntry> = listOf(
        CanonicalAvatarEntry("panther", R.drawable.avatar_panther, Color(0xFF3B6969)),
        CanonicalAvatarEntry("pelican", R.drawable.avatar_pelican, Color(0xFF3D618B)),
        CanonicalAvatarEntry("chameleon", R.drawable.avatar_chameleon, Color(0xFFAC5E4F)),
        CanonicalAvatarEntry("dandelion", R.drawable.avatar_dandelion, Color(0xFF5A7D7B)),
        CanonicalAvatarEntry("hermit_crab", R.drawable.avatar_hermit_crab, Color(0xFFBA8C3E)),
        CanonicalAvatarEntry("polar_bear", R.drawable.avatar_polar_bear, Color(0xFFBA4734)),
        CanonicalAvatarEntry("giraffe", R.drawable.avatar_giraffe, Color(0xFF4E6488)),
        CanonicalAvatarEntry("fox", R.drawable.avatar_fox, Color(0xFF356B70)),
        CanonicalAvatarEntry("stingray", R.drawable.avatar_stingray, Color(0xFF35558A)),
        CanonicalAvatarEntry("kiwi", R.drawable.avatar_kiwi, Color(0xFF415E4A)),
        CanonicalAvatarEntry("lavender", R.drawable.avatar_lavender, Color(0xFF576C88)),
        CanonicalAvatarEntry("moose", R.drawable.avatar_moose, Color(0xFF3C5C44)),
        CanonicalAvatarEntry("axolotl", R.drawable.avatar_axolotl, Color(0xFF4B6188)),
        CanonicalAvatarEntry("crane", R.drawable.avatar_crane, Color(0xFF744C3B)),
        CanonicalAvatarEntry("narwhal", R.drawable.avatar_narwhal, Color(0xFF317277)),
        CanonicalAvatarEntry("cotton_boll", R.drawable.avatar_cotton_boll, Color(0xFF69898C)),
        CanonicalAvatarEntry("octopus", R.drawable.avatar_octopus, Color(0xFF7C4B56)),
        CanonicalAvatarEntry("pitcher_plant", R.drawable.avatar_pitcher_plant, Color(0xFF8B4543)),
        CanonicalAvatarEntry("zebra", R.drawable.avatar_zebra, Color(0xFFD2A356)),
        CanonicalAvatarEntry("whale", R.drawable.avatar_whale, Color(0xFF216A7A)),
        CanonicalAvatarEntry("broccoli", R.drawable.avatar_broccoli, Color(0xFFA6483D)),
        CanonicalAvatarEntry("meerkat", R.drawable.avatar_meerkat, Color(0xFF4D747B)),
        CanonicalAvatarEntry("starfish", R.drawable.avatar_starfish, Color(0xFF3A629A)),
        CanonicalAvatarEntry("frog", R.drawable.avatar_frog, Color(0xFF4A644E)),
    )

    private val byFigure: Map<String, CanonicalAvatarEntry> = gallery.associateBy { it.figure }
    private val byDrawableName: Map<String, CanonicalAvatarEntry> = gallery.associateBy { "avatar_${it.figure}" }

    fun hash31(seed: String): UInt {
        var h = 0u
        for (ch in seed) {
            h = h * 31u + ch.code.toUInt()
        }
        return h
    }

    fun resolveEntry(resolved: ResolvedAvatarDto?, fallbackSeed: String): Pair<CanonicalAvatarEntry, Color> {
        val entry = when {
            resolved == null -> gallery[(hash31(fallbackSeed.ifBlank { "agent" }) % gallery.size.toUInt()).toInt()]
            byDrawableName.containsKey(resolved.drawable) -> byDrawableName.getValue(resolved.drawable)
            byFigure.containsKey(resolved.figure) -> byFigure.getValue(resolved.figure)
            else -> gallery[(hash31(fallbackSeed.ifBlank { "agent" }) % gallery.size.toUInt()).toInt()]
        }
        val bg = parseHexColorOrNull(resolved?.bgHex) ?: entry.defaultBg
        return entry to bg
    }

    fun humanColor(seed: String): Color {
        val list = TownNaturePalette.HumanTileSwatches
        return list[(hash31(seed.ifBlank { "user" }) % list.size.toUInt()).toInt()]
    }

    fun initials(name: String): String {
        val parts = name.trim().split(Regex("\\s+")).filter { it.isNotEmpty() }
        return when {
            parts.isEmpty() -> "?"
            parts.size == 1 -> parts[0].take(2).uppercase()
            else -> "${parts.first().first()}${parts.last().first()}".uppercase()
        }
    }

    private fun parseHexColorOrNull(raw: String?): Color? {
        if (raw.isNullOrBlank()) return null
        val hex = raw.trim().removePrefix("#")
        if (hex.length != 6) return null
        val rgb = hex.toLongOrNull(16) ?: return null
        return Color(0xFF000000L or rgb)
    }
}

enum class AvatarPresence {
    NONE,
    WORKING,
    WARNING,
    DANGER,
}

private const val AGENT_AVATAR_IMAGE_MAX_SIDE = 256

@Composable
private fun rememberAgentAvatarBitmap(resolved: ResolvedAvatarDto?): ImageBitmap? {
    val imageUrl = resolved
        ?.takeIf { it.kind.equals("image", ignoreCase = true) }
        ?.imageUrl
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
    var bitmap by remember(imageUrl) {
        mutableStateOf(
            imageUrl?.let { AttachmentImageLoader.cached(it, AGENT_AVATAR_IMAGE_MAX_SIDE) },
        )
    }
    LaunchedEffect(imageUrl) {
        if (imageUrl == null) {
            bitmap = null
            return@LaunchedEffect
        }
        val cached = AttachmentImageLoader.cached(imageUrl, AGENT_AVATAR_IMAGE_MAX_SIDE)
        if (cached != null) {
            bitmap = cached
            return@LaunchedEffect
        }
        AttachmentImageLoader.load(url = imageUrl, maxSide = AGENT_AVATAR_IMAGE_MAX_SIDE)
            .onSuccess { loaded -> bitmap = loaded }
            .onFailure { bitmap = null }
    }
    return bitmap
}

@Composable
fun TownAgentAvatar(
    resolved: ResolvedAvatarDto?,
    fallbackSeed: String,
    contentDescription: String?,
    size: Dp = 42.dp,
    cornerRadius: Dp? = null,
    presence: AvatarPresence = AvatarPresence.NONE,
    cutoutColor: Color = TownTheme.colors.canvasFlush,
    modifier: Modifier = Modifier,
) {
    val (entry, bg) = TownAvatars.resolveEntry(resolved, fallbackSeed)
    val customBitmap = rememberAgentAvatarBitmap(resolved)
    val shape = if (cornerRadius != null) RoundedCornerShape(cornerRadius) else RoundedCornerShape(percent = 20)

    Box(modifier = modifier.size(size)) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .clip(shape)
                .background(bg),
            contentAlignment = Alignment.Center,
        ) {
            if (customBitmap != null) {
                // Match Web's 12% inset so the agent's primary color frames the custom image.
                Image(
                    bitmap = customBitmap,
                    contentDescription = contentDescription,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(size * 0.12f)
                        .clip(RoundedCornerShape(percent = 14)),
                )
            } else {
                Image(
                    painter = painterResource(id = entry.drawableRes),
                    contentDescription = contentDescription,
                    contentScale = ContentScale.Crop,
                    alignment = Alignment.BottomCenter,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
        PresenceDotOverlay(presence = presence, cutoutColor = cutoutColor)
    }
}

@Composable
fun TownActorAvatar(
    actor: ActorRefDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    size: Dp = 32.dp,
    cornerRadius: Dp? = null,
    presence: AvatarPresence = AvatarPresence.NONE,
    cutoutColor: Color = TownTheme.colors.canvasFlush,
    modifier: Modifier = Modifier,
) {
    if (actor.kind.equals("human", ignoreCase = true)) {
        val shape = if (cornerRadius != null) RoundedCornerShape(cornerRadius) else RoundedCornerShape(percent = 20)
        Box(
            modifier = modifier
                .size(size)
                .clip(shape)
                .background(TownAvatars.humanColor(actor.id.ifBlank { actor.displayName })),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = TownAvatars.initials(actor.displayName),
                color = Color.White,
                fontSize = (size.value * 0.36f).sp,
                fontWeight = FontWeight.Medium,
            )
        }
    } else {
        TownAgentAvatar(
            resolved = actorAvatars[actor.id],
            fallbackSeed = actor.id.ifBlank { actor.displayName },
            contentDescription = actor.displayName,
            size = size,
            cornerRadius = cornerRadius,
            presence = presence,
            cutoutColor = cutoutColor,
            modifier = modifier,
        )
    }
}

/**
 * Renders a single rounded-square agent avatar for direct rooms, a diagonal pair for
 * 2-member rooms, or a clean non-overlapping 2x2 grid mosaic for 3-4+ member rooms.
 */
@Composable
fun TownRoomAvatar(
    room: RoomListItemDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    size: Dp = 44.dp,
    presence: AvatarPresence = AvatarPresence.NONE,
    cutoutColor: Color = TownTheme.colors.canvasFlush,
    modifier: Modifier = Modifier,
) {
    val colors = TownTheme.colors
    val peer = room.directPeer
    if (room.isDirect && peer != null) {
        TownActorAvatar(
            actor = peer,
            actorAvatars = actorAvatars,
            size = size,
            cornerRadius = 10.dp,
            presence = presence,
            cutoutColor = cutoutColor,
            modifier = modifier,
        )
        return
    }

    val members = room.memberPreview
    when {
        members.isEmpty() -> {
            TownAgentAvatar(
                resolved = null,
                fallbackSeed = room.id.ifBlank { room.name },
                contentDescription = room.name,
                size = size,
                cornerRadius = 10.dp,
                presence = presence,
                cutoutColor = cutoutColor,
                modifier = modifier,
            )
        }

        members.size == 1 -> {
            TownActorAvatar(
                actor = members[0],
                actorAvatars = actorAvatars,
                size = size,
                cornerRadius = 10.dp,
                presence = presence,
                cutoutColor = cutoutColor,
                modifier = modifier,
            )
        }

        members.size == 2 -> {
            val mini = (size - 4.dp) * 0.56f
            Box(modifier = modifier.size(size)) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .padding(2.dp),
                ) {
                    TownActorAvatar(
                        actor = members[0],
                        actorAvatars = actorAvatars,
                        size = mini,
                        cornerRadius = 5.dp,
                        modifier = Modifier.align(Alignment.TopStart),
                    )
                    Box(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .border(1.5.dp, colors.muted, RoundedCornerShape(6.dp))
                            .padding(1.dp),
                    ) {
                        TownActorAvatar(
                            actor = members[1],
                            actorAvatars = actorAvatars,
                            size = mini,
                            cornerRadius = 5.dp,
                        )
                    }
                }
                PresenceDotOverlay(presence = presence, cutoutColor = cutoutColor)
            }
        }

        else -> {
            val shown = members.take(4)
            Box(modifier = modifier.size(size)) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.muted)
                        .padding(2.dp),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    Row(
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        MosaicCell(shown[0], actorAvatars, Modifier.weight(1f).fillMaxSize())
                        MosaicCell(shown[1], actorAvatars, Modifier.weight(1f).fillMaxSize())
                    }
                    Row(
                        modifier = Modifier.weight(1f),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        MosaicCell(shown[2], actorAvatars, Modifier.weight(1f).fillMaxSize())
                        if (shown.size > 3) {
                            MosaicCell(shown[3], actorAvatars, Modifier.weight(1f).fillMaxSize())
                        } else {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxSize()
                                    .clip(RoundedCornerShape(4.dp))
                                    .background(colors.mutedHover),
                            )
                        }
                    }
                }
                PresenceDotOverlay(presence = presence, cutoutColor = cutoutColor)
            }
        }
    }
}

@Composable
private fun MosaicCell(
    actor: ActorRefDto,
    actorAvatars: Map<String, ResolvedAvatarDto>,
    modifier: Modifier,
) {
    if (actor.kind.equals("human", ignoreCase = true)) {
        Box(
            modifier = modifier
                .clip(RoundedCornerShape(4.dp))
                .background(TownAvatars.humanColor(actor.id.ifBlank { actor.displayName })),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = TownAvatars.initials(actor.displayName).take(1),
                color = Color.White,
                fontSize = 9.sp,
                fontWeight = FontWeight.Medium,
            )
        }
    } else {
        val resolved = actorAvatars[actor.id]
        val (entry, bg) = TownAvatars.resolveEntry(resolved, actor.id.ifBlank { actor.displayName })
        val customBitmap = rememberAgentAvatarBitmap(resolved)
        Box(
            modifier = modifier
                .clip(RoundedCornerShape(4.dp))
                .background(bg),
            contentAlignment = Alignment.Center,
        ) {
            if (customBitmap != null) {
                Image(
                    bitmap = customBitmap,
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(1.5.dp)
                        .clip(RoundedCornerShape(2.dp)),
                )
            } else {
                Image(
                    painter = painterResource(id = entry.drawableRes),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    alignment = Alignment.BottomCenter,
                    modifier = Modifier.fillMaxSize(),
                )
            }
        }
    }
}

@Composable
private fun androidx.compose.foundation.layout.BoxScope.PresenceDotOverlay(
    presence: AvatarPresence,
    cutoutColor: Color,
) {
    if (presence == AvatarPresence.NONE) return
    val dotColor = when (presence) {
        AvatarPresence.WORKING -> TownTheme.colors.successDot
        AvatarPresence.WARNING -> TownTheme.colors.warn
        AvatarPresence.DANGER -> TownTheme.colors.dangerDot
        AvatarPresence.NONE -> Color.Transparent
    }
    Box(
        modifier = Modifier
            .align(Alignment.BottomEnd)
            .offset(x = 2.dp, y = 2.dp)
            .size(11.dp)
            .clip(CircleShape)
            .background(cutoutColor)
            .padding(2.dp)
            .clip(CircleShape)
            .background(dotColor),
    )
}
