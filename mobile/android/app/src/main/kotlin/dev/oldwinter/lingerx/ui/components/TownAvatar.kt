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
 * Canonical 81-figure music gallery (note, beat, band x 27, interleaved) matching
 * apps/web/src/features/rooms/members/agent-avatar.ts and mobile/corebridge/avatars.go
 * verbatim (order is hash-significant).
 */
data class CanonicalAvatarEntry(
    val figure: String,
    @param:DrawableRes val drawableRes: Int,
    val defaultBg: Color,
) {
    val family: String get() = figure.substringBefore('_')
}

object TownAvatars {
    val gallery: List<CanonicalAvatarEntry> = listOf(
        CanonicalAvatarEntry("note_01", R.drawable.avatar_note_01, Color(0xFFDA785A)),
        CanonicalAvatarEntry("beat_01", R.drawable.avatar_beat_01, Color(0xFFDA785A)),
        CanonicalAvatarEntry("band_01", R.drawable.avatar_band_01, Color(0xFFDA785A)),
        CanonicalAvatarEntry("note_02", R.drawable.avatar_note_02, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("beat_02", R.drawable.avatar_beat_02, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("band_02", R.drawable.avatar_band_02, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("note_03", R.drawable.avatar_note_03, Color(0xFF2B476F)),
        CanonicalAvatarEntry("beat_03", R.drawable.avatar_beat_03, Color(0xFF2B476F)),
        CanonicalAvatarEntry("band_03", R.drawable.avatar_band_03, Color(0xFF5673B0)),
        CanonicalAvatarEntry("note_04", R.drawable.avatar_note_04, Color(0xFF698470)),
        CanonicalAvatarEntry("beat_04", R.drawable.avatar_beat_04, Color(0xFF698470)),
        CanonicalAvatarEntry("band_04", R.drawable.avatar_band_04, Color(0xFF698470)),
        CanonicalAvatarEntry("note_05", R.drawable.avatar_note_05, Color(0xFFFAEAD7)),
        CanonicalAvatarEntry("beat_05", R.drawable.avatar_beat_05, Color(0xFFFAEAD7)),
        CanonicalAvatarEntry("band_05", R.drawable.avatar_band_05, Color(0xFFFAEAD7)),
        CanonicalAvatarEntry("note_06", R.drawable.avatar_note_06, Color(0xFF97A593)),
        CanonicalAvatarEntry("beat_06", R.drawable.avatar_beat_06, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("band_06", R.drawable.avatar_band_06, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("note_07", R.drawable.avatar_note_07, Color(0xFF5673B0)),
        CanonicalAvatarEntry("beat_07", R.drawable.avatar_beat_07, Color(0xFF5673B0)),
        CanonicalAvatarEntry("band_07", R.drawable.avatar_band_07, Color(0xFF5673B0)),
        CanonicalAvatarEntry("note_08", R.drawable.avatar_note_08, Color(0xFF393A45)),
        CanonicalAvatarEntry("beat_08", R.drawable.avatar_beat_08, Color(0xFF393A45)),
        CanonicalAvatarEntry("band_08", R.drawable.avatar_band_08, Color(0xFF393A45)),
        CanonicalAvatarEntry("note_09", R.drawable.avatar_note_09, Color(0xFFF8BA4F)),
        CanonicalAvatarEntry("beat_09", R.drawable.avatar_beat_09, Color(0xFFF8BA4F)),
        CanonicalAvatarEntry("band_09", R.drawable.avatar_band_09, Color(0xFFF8BA4F)),
        CanonicalAvatarEntry("note_10", R.drawable.avatar_note_10, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("beat_10", R.drawable.avatar_beat_10, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("band_10", R.drawable.avatar_band_10, Color(0xFFFAEAD7)),
        CanonicalAvatarEntry("note_11", R.drawable.avatar_note_11, Color(0xFFDA775A)),
        CanonicalAvatarEntry("beat_11", R.drawable.avatar_beat_11, Color(0xFFDA785A)),
        CanonicalAvatarEntry("band_11", R.drawable.avatar_band_11, Color(0xFFDA785A)),
        CanonicalAvatarEntry("note_12", R.drawable.avatar_note_12, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("beat_12", R.drawable.avatar_beat_12, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("band_12", R.drawable.avatar_band_12, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("note_13", R.drawable.avatar_note_13, Color(0xFFFAD183)),
        CanonicalAvatarEntry("beat_13", R.drawable.avatar_beat_13, Color(0xFFF8BA4F)),
        CanonicalAvatarEntry("band_13", R.drawable.avatar_band_13, Color(0xFFF8BA4F)),
        CanonicalAvatarEntry("note_14", R.drawable.avatar_note_14, Color(0xFF393A44)),
        CanonicalAvatarEntry("beat_14", R.drawable.avatar_beat_14, Color(0xFF5673B0)),
        CanonicalAvatarEntry("band_14", R.drawable.avatar_band_14, Color(0xFF2B476F)),
        CanonicalAvatarEntry("note_15", R.drawable.avatar_note_15, Color(0xFFC4AEDB)),
        CanonicalAvatarEntry("beat_15", R.drawable.avatar_beat_15, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("band_15", R.drawable.avatar_band_15, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("note_16", R.drawable.avatar_note_16, Color(0xFF6B8572)),
        CanonicalAvatarEntry("beat_16", R.drawable.avatar_beat_16, Color(0xFF97A593)),
        CanonicalAvatarEntry("band_16", R.drawable.avatar_band_16, Color(0xFF97A593)),
        CanonicalAvatarEntry("note_17", R.drawable.avatar_note_17, Color(0xFF6E89B1)),
        CanonicalAvatarEntry("beat_17", R.drawable.avatar_beat_17, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("band_17", R.drawable.avatar_band_17, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("note_18", R.drawable.avatar_note_18, Color(0xFFDC785B)),
        CanonicalAvatarEntry("beat_18", R.drawable.avatar_beat_18, Color(0xFFDA785A)),
        CanonicalAvatarEntry("band_18", R.drawable.avatar_band_18, Color(0xFFDA785A)),
        CanonicalAvatarEntry("note_19", R.drawable.avatar_note_19, Color(0xFFC4AEDB)),
        CanonicalAvatarEntry("beat_19", R.drawable.avatar_beat_19, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("band_19", R.drawable.avatar_band_19, Color(0xFFC5AFDC)),
        CanonicalAvatarEntry("note_20", R.drawable.avatar_note_20, Color(0xFF2C4870)),
        CanonicalAvatarEntry("beat_20", R.drawable.avatar_beat_20, Color(0xFF2B476F)),
        CanonicalAvatarEntry("band_20", R.drawable.avatar_band_20, Color(0xFF5673B0)),
        CanonicalAvatarEntry("note_21", R.drawable.avatar_note_21, Color(0xFF6A8571)),
        CanonicalAvatarEntry("beat_21", R.drawable.avatar_beat_21, Color(0xFF698470)),
        CanonicalAvatarEntry("band_21", R.drawable.avatar_band_21, Color(0xFF698470)),
        CanonicalAvatarEntry("note_22", R.drawable.avatar_note_22, Color(0xFFFBEBD7)),
        CanonicalAvatarEntry("beat_22", R.drawable.avatar_beat_22, Color(0xFFFAEAD7)),
        CanonicalAvatarEntry("band_22", R.drawable.avatar_band_22, Color(0xFFFAEAD7)),
        CanonicalAvatarEntry("note_23", R.drawable.avatar_note_23, Color(0xFF96A492)),
        CanonicalAvatarEntry("beat_23", R.drawable.avatar_beat_23, Color(0xFF97A593)),
        CanonicalAvatarEntry("band_23", R.drawable.avatar_band_23, Color(0xFFDA785A)),
        CanonicalAvatarEntry("note_24", R.drawable.avatar_note_24, Color(0xFF5573B1)),
        CanonicalAvatarEntry("beat_24", R.drawable.avatar_beat_24, Color(0xFF5673B0)),
        CanonicalAvatarEntry("band_24", R.drawable.avatar_band_24, Color(0xFF6C86AF)),
        CanonicalAvatarEntry("note_25", R.drawable.avatar_note_25, Color(0xFFC6AFDD)),
        CanonicalAvatarEntry("beat_25", R.drawable.avatar_beat_25, Color(0xFF2B476F)),
        CanonicalAvatarEntry("band_25", R.drawable.avatar_band_25, Color(0xFF698470)),
        CanonicalAvatarEntry("note_26", R.drawable.avatar_note_26, Color(0xFF373943)),
        CanonicalAvatarEntry("beat_26", R.drawable.avatar_beat_26, Color(0xFFDA785A)),
        CanonicalAvatarEntry("band_26", R.drawable.avatar_band_26, Color(0xFFDA785A)),
        CanonicalAvatarEntry("note_27", R.drawable.avatar_note_27, Color(0xFFF7BA50)),
        CanonicalAvatarEntry("beat_27", R.drawable.avatar_beat_27, Color(0xFF698470)),
        CanonicalAvatarEntry("band_27", R.drawable.avatar_band_27, Color(0xFF5673B0)),
    )

    /** Curated unique background swatches drawn from the 81 music figures. */
    val paletteSwatches: List<Color> = listOf(
        Color(0xFFDA785A),
        Color(0xFFF8BA4F),
        Color(0xFFFAD183),
        Color(0xFFFAEAD7),
        Color(0xFF97A593),
        Color(0xFF698470),
        Color(0xFF6C86AF),
        Color(0xFF5673B0),
        Color(0xFF2B476F),
        Color(0xFFC5AFDC),
        Color(0xFF393A45),
    )

    private val starterFigures: Set<String> = setOf("beat_27", "note_14")

    /**
     * Read-time upgrade table matching apps/teamhub/migrations/00970_migrate_agent_avatars_to_music.sql
     * so cached or older-server animal keys render cleanly on their music character's drawn background.
     */
    private val legacyAnimalMap: Map<String, String> = mapOf(
        "panther" to "band_04",
        "pelican" to "note_03",
        "chameleon" to "note_11",
        "dandelion" to "note_16",
        "hermit_crab" to "note_27",
        "polar_bear" to "note_18",
        "giraffe" to "band_14",
        "fox" to "beat_27",
        "stingray" to "note_20",
        "kiwi" to "beat_04",
        "lavender" to "beat_06",
        "moose" to "beat_21",
        "axolotl" to "beat_03",
        "crane" to "note_14",
        "narwhal" to "band_25",
        "cotton_boll" to "note_21",
        "octopus" to "note_08",
        "pitcher_plant" to "beat_01",
        "zebra" to "note_13",
        "whale" to "band_06",
        "broccoli" to "note_01",
        "meerkat" to "band_21",
        "starfish" to "band_03",
        "frog" to "note_04",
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

    fun entryFromSeed(seed: String): CanonicalAvatarEntry {
        var idx = (hash31(seed.ifBlank { "agent" }) % gallery.size.toUInt()).toInt()
        repeat(gallery.size) {
            val candidate = gallery[idx]
            if (candidate.figure !in starterFigures) {
                return candidate
            }
            idx = (idx + 1) % gallery.size
        }
        return gallery.first()
    }

    fun resolveEntry(resolved: ResolvedAvatarDto?, fallbackSeed: String): Pair<CanonicalAvatarEntry, Color> {
        if (resolved == null) {
            val entry = entryFromSeed(fallbackSeed)
            return entry to entry.defaultBg
        }
        val direct = byDrawableName[resolved.drawable] ?: byFigure[resolved.figure]
        if (direct != null) {
            val bg = parseHexColorOrNull(resolved.bgHex) ?: direct.defaultBg
            return direct to bg
        }
        val legacyFigure = legacyAnimalMap[resolved.figure.trim()]
            ?: legacyAnimalMap[resolved.drawable.trim().removePrefix("avatar_")]
        if (legacyFigure != null) {
            val upgraded = byFigure.getValue(legacyFigure)
            val bg = if (resolved.kind.equals("image", ignoreCase = true)) {
                parseHexColorOrNull(resolved.bgHex) ?: upgraded.defaultBg
            } else {
                upgraded.defaultBg
            }
            return upgraded to bg
        }
        val fallback = entryFromSeed(fallbackSeed)
        val bg = if (resolved.kind.equals("image", ignoreCase = true)) {
            parseHexColorOrNull(resolved.bgHex) ?: fallback.defaultBg
        } else {
            fallback.defaultBg
        }
        return fallback to bg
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
                    contentScale = ContentScale.Fit,
                    alignment = Alignment.Center,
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
        val shape = if (cornerRadius != null) RoundedCornerShape(cornerRadius) else TownTheme.shapes.avatar
        Box(modifier = modifier.size(size)) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clip(shape)
                    .background(TownAvatars.humanColor(actor.id.ifBlank { actor.displayName })),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = TownAvatars.initials(actor.displayName),
                    color = TownTheme.colors.onFill,
                    fontSize = (size.value * 0.36f).sp,
                    fontWeight = FontWeight.Medium,
                )
            }
            PresenceDotOverlay(presence = presence, cutoutColor = cutoutColor)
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
 * Renders a single rounded-square agent avatar for direct rooms, a non-overlapping diagonal
 * pair for 2-member rooms, or a clean 2x2 grid mosaic for 3-4+ member rooms (with +N overflow).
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
                presence = presence,
                cutoutColor = cutoutColor,
                modifier = modifier,
            )
        }

        members.size == 2 -> {
            // Non-overlapping diagonal pair per DESIGN.md section 5.5
            val mini = (size - 6.dp) / 2f
            Box(modifier = modifier.size(size)) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(TownTheme.shapes.avatar)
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
                    TownActorAvatar(
                        actor = members[1],
                        actorAvatars = actorAvatars,
                        size = mini,
                        cornerRadius = 5.dp,
                        modifier = Modifier.align(Alignment.BottomEnd),
                    )
                }
                PresenceDotOverlay(presence = presence, cutoutColor = cutoutColor)
            }
        }

        else -> {
            val overflowCount = (members.size - 3).takeIf { members.size > 4 }
            val shown = members.take(if (overflowCount != null) 3 else 4)
            Box(modifier = modifier.size(size)) {
                Column(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(TownTheme.shapes.avatar)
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
                        when {
                            overflowCount != null -> {
                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .fillMaxSize()
                                        .clip(RoundedCornerShape(4.dp))
                                        .background(colors.mutedHover),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "+${overflowCount.coerceAtMost(9)}",
                                        color = colors.inkSecondary,
                                        fontSize = 8.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                    )
                                }
                            }
                            shown.size > 3 -> {
                                MosaicCell(shown[3], actorAvatars, Modifier.weight(1f).fillMaxSize())
                            }
                            else -> {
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
                color = TownTheme.colors.onFill,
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
                    contentScale = ContentScale.Fit,
                    alignment = Alignment.Center,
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
