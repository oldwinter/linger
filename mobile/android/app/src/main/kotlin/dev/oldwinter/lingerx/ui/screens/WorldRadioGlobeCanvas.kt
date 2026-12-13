package dev.oldwinter.lingerx.ui.screens

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import dev.oldwinter.lingerx.core.WorldRadioAstronomy
import dev.oldwinter.lingerx.core.WorldRadioGlobeTheme
import dev.oldwinter.lingerx.core.WorldRadioStation
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.hypot
import kotlin.math.sin

/**
 * Calibrated Braun T3 x Radio Garden x Japanese Atlas palette for each of the 3 curated globe themes.
 * Strictly avoids neon/purple gradients; leans on mineral ink, warm brass, architectural frost, and paper.
 */
@Immutable
data class WorldRadioPalette(
    val theme: WorldRadioGlobeTheme,
    val isDarkSurface: Boolean,
    val screenBg: Color,
    val cardBg: Color,
    val cardBgMuted: Color,
    val borderHairline: Color,
    val borderStrong: Color,
    val ink: Color,
    val inkSecondary: Color,
    val inkMuted: Color,
    val accent: Color,
    val onAccent: Color,
    val globeOcean: Color,
    val globeOceanEdge: Color,
    val globeRim: Color,
    val graticule: Color,
    val coastline: Color,
    val dotMatrixLand: Color,
    val nightShade: Color,
    val terminatorLine: Color,
    val stationDot: Color,
    val stationFavDot: Color,
    val activeBeacon: Color,
    val reticle: Color,
    val dialNeedle: Color,
    val swatchFill: Color,
    val swatchRing: Color,
)

fun worldRadioPaletteFor(theme: WorldRadioGlobeTheme): WorldRadioPalette = when (theme) {
    WorldRadioGlobeTheme.NOCTURNE_BRASS -> WorldRadioPalette(
        theme = theme,
        isDarkSurface = true,
        screenBg = Color(0xFF0A0B0E),
        cardBg = Color(0xFF121419),
        cardBgMuted = Color(0xFF191C23),
        borderHairline = Color(0xFF272B34),
        borderStrong = Color(0xFF3E4452),
        ink = Color(0xFFF3EFE6),
        inkSecondary = Color(0xFFC8C2B5),
        inkMuted = Color(0xFF8E8A80),
        accent = Color(0xFFD99B43),
        onAccent = Color(0xFF0E0C08),
        globeOcean = Color(0xFF12161E),
        globeOceanEdge = Color(0xFF090B0F),
        globeRim = Color(0xFF4F4432),
        graticule = Color(0xFF252A34),
        coastline = Color(0xFFB5945E),
        dotMatrixLand = Color(0xFF6B5A3D),
        nightShade = Color(0x7804060A),
        terminatorLine = Color(0x88D99B43),
        stationDot = Color(0xB8E6CFA6),
        stationFavDot = Color(0xFFE5A94C),
        activeBeacon = Color(0xFFF2B657),
        reticle = Color(0xFFDFB468),
        dialNeedle = Color(0xFFD96B27),
        swatchFill = Color(0xFF151820),
        swatchRing = Color(0xFFD99B43),
    )

    WorldRadioGlobeTheme.DOTSCAPE_GLASS -> WorldRadioPalette(
        theme = theme,
        isDarkSurface = true,
        screenBg = Color(0xFF0B1014),
        cardBg = Color(0xFF121920),
        cardBgMuted = Color(0xFF18222B),
        borderHairline = Color(0xFF25333E),
        borderStrong = Color(0xFF394F5E),
        ink = Color(0xFFEAF3F6),
        inkSecondary = Color(0xFFB5CBD4),
        inkMuted = Color(0xFF7D97A3),
        accent = Color(0xFF5ECAB2),
        onAccent = Color(0xFF071310),
        globeOcean = Color(0xFF111B23),
        globeOceanEdge = Color(0xFF080E13),
        globeRim = Color(0xFF3B5A68),
        graticule = Color(0xFF1F303B),
        coastline = Color(0xFF78AAB8),
        dotMatrixLand = Color(0xFF4C7B88),
        nightShade = Color(0x74040A0E),
        terminatorLine = Color(0x805ECAB2),
        stationDot = Color(0xB89ED5DC),
        stationFavDot = Color(0xFF5ECAB2),
        activeBeacon = Color(0xFF7AE5CE),
        reticle = Color(0xFF9BD5E0),
        dialNeedle = Color(0xFF4CC9B0),
        swatchFill = Color(0xFF15242E),
        swatchRing = Color(0xFF5ECAB2),
    )

    WorldRadioGlobeTheme.PORCELAIN_INK -> WorldRadioPalette(
        theme = theme,
        isDarkSurface = false,
        screenBg = Color(0xFFF5F3EC),
        cardBg = Color(0xFFFDFCF8),
        cardBgMuted = Color(0xFFECE9DF),
        borderHairline = Color(0xFFDBD7CB),
        borderStrong = Color(0xFFB8B2A2),
        ink = Color(0xFF1A1A16),
        inkSecondary = Color(0xFF44423A),
        inkMuted = Color(0xFF737065),
        accent = Color(0xFFC8431B),
        onAccent = Color(0xFFFFFFFF),
        globeOcean = Color(0xFFECE8DD),
        globeOceanEdge = Color(0xFFDFDACE),
        globeRim = Color(0xFF9C9686),
        graticule = Color(0xFFCCC7B9),
        coastline = Color(0xFF38362F),
        dotMatrixLand = Color(0xFF757063),
        nightShade = Color(0x361B2332),
        terminatorLine = Color(0x888F6A3C),
        stationDot = Color(0xC03D3B34),
        stationFavDot = Color(0xFFC8431B),
        activeBeacon = Color(0xFFC8431B),
        reticle = Color(0xFF1A1A16),
        dialNeedle = Color(0xFFC8431B),
        swatchFill = Color(0xFFF5F3EC),
        swatchRing = Color(0xFFC8431B),
    )
}

/**
 * Interactive 3D orthographic Canvas globe with:
 * - Drag-to-spin spherical projection (`cos`/`sin`) + smooth fly-to animations
 * - 15-degree graticule & simplified real continental coastlines
 * - Real-time solar day/night terminator shaded from UTC subsolar position
 * - Station beacons + 44dp central thin circular magnetic reticle
 * - Lifecycle-aware animation loop (strictly pauses when backgrounded or disposed)
 */
@Composable
fun WorldRadioGlobeCanvas(
    stations: List<WorldRadioStation>,
    activeStation: WorldRadioStation?,
    favoriteUuids: Set<String>,
    palette: WorldRadioPalette,
    centerLatDeg: Double,
    centerLonDeg: Double,
    isPlaying: Boolean,
    onCenterChanged: (latDeg: Double, lonDeg: Double, userDragging: Boolean) -> Unit,
    onDragFinished: (latDeg: Double, lonDeg: Double) -> Unit,
    onStationTapped: (WorldRadioStation) -> Unit,
    modifier: Modifier = Modifier,
) {
    val lifecycleOwner = LocalLifecycleOwner.current
    val coroutineScope = rememberCoroutineScope()

    val latestStations by rememberUpdatedState(stations)
    val latestOnCenterChanged by rememberUpdatedState(onCenterChanged)
    val latestOnDragFinished by rememberUpdatedState(onDragFinished)
    val latestOnStationTapped by rememberUpdatedState(onStationTapped)

    var isDragging by remember { mutableStateOf(false) }
    val animLat = remember { Animatable(centerLatDeg.toFloat()) }
    val animLon = remember { Animatable(centerLonDeg.toFloat()) }

    // Smoothly fly to external coordinate changes (Roam Next, dial scrub, country lock).
    LaunchedEffect(centerLatDeg, centerLonDeg, isDragging) {
        if (isDragging) return@LaunchedEffect
        val targetLat = WorldRadioAstronomy.clampGlobeLat(centerLatDeg).toFloat()
        val curLon = animLon.value.toDouble()
        val shortestDeltaLon = WorldRadioAstronomy.wrapLongitude(centerLonDeg - curLon)
        val targetLon = (curLon + shortestDeltaLon).toFloat()

        launch {
            if (kotlin.math.abs(animLat.value - targetLat) > 0.05f) {
                animLat.animateTo(
                    targetValue = targetLat,
                    animationSpec = tween(durationMillis = 480, easing = FastOutSlowInEasing),
                )
            }
        }
        launch {
            if (kotlin.math.abs(shortestDeltaLon) > 0.05) {
                animLon.animateTo(
                    targetValue = targetLon,
                    animationSpec = tween(durationMillis = 480, easing = FastOutSlowInEasing),
                )
            }
        }
    }

    // Lifecycle-strict animation clock: pauses completely when screen leaves composition or backgrounds.
    var pulsePhase by remember { mutableFloatStateOf(0f) }
    var solarEpochMs by remember { mutableLongStateOf(System.currentTimeMillis()) }

    LaunchedEffect(lifecycleOwner, isPlaying) {
        lifecycleOwner.lifecycle.repeatOnLifecycle(Lifecycle.State.RESUMED) {
            solarEpochMs = System.currentTimeMillis()
            var ticks = 0
            while (isActive) {
                if (isPlaying) {
                    pulsePhase = (pulsePhase + 0.035f) % 1f
                    delay(33L)
                    ticks += 1
                    if (ticks % 1800 == 0) {
                        solarEpochMs = System.currentTimeMillis()
                    }
                } else {
                    pulsePhase = 0f
                    delay(30_000L)
                    solarEpochMs = System.currentTimeMillis()
                }
            }
        }
    }

    val sunPoint = remember(solarEpochMs) { WorldRadioAstronomy.subsolarPoint(solarEpochMs) }

    Box(modifier = modifier) {
        Canvas(
            modifier = Modifier
                .fillMaxSize()
                .pointerInput(Unit) {
                    detectDragGestures(
                        onDragStart = { isDragging = true },
                        onDragEnd = {
                            isDragging = false
                            val finalLat = WorldRadioAstronomy.clampGlobeLat(animLat.value.toDouble())
                            val finalLon = WorldRadioAstronomy.wrapLongitude(animLon.value.toDouble())
                            latestOnDragFinished(finalLat, finalLon)
                        },
                        onDragCancel = {
                            isDragging = false
                        },
                        onDrag = { change, dragAmount ->
                            change.consume()
                            val radiusPx = (minOf(size.width, size.height) * 0.45f).coerceAtLeast(100f)
                            val degPerPx = 68f / radiusPx
                            val nextLat = WorldRadioAstronomy.clampGlobeLat(
                                animLat.value.toDouble() + dragAmount.y * degPerPx,
                            )
                            val nextLon = WorldRadioAstronomy.wrapLongitude(
                                animLon.value.toDouble() - dragAmount.x * degPerPx,
                            )
                            coroutineScope.launch {
                                animLat.snapTo(nextLat.toFloat())
                                animLon.snapTo(nextLon.toFloat())
                            }
                            latestOnCenterChanged(nextLat, nextLon, true)
                        },
                    )
                }
                .pointerInput(Unit) {
                    detectTapGestures { tapOffset ->
                        val cx = size.width / 2f
                        val cy = size.height / 2f
                        val radius = minOf(size.width, size.height) * 0.45f
                        if (radius <= 0f) return@detectTapGestures
                        val curLat = animLat.value.toDouble()
                        val curLon = WorldRadioAstronomy.wrapLongitude(animLon.value.toDouble())

                        // Hit-test visible station beacons first (within 26dp touch slop).
                        val hitSlopPx = 26.dp.toPx()
                        var bestStation: WorldRadioStation? = null
                        var bestPxDist = hitSlopPx
                        for (st in latestStations) {
                            val pt = WorldRadioAstronomy.projectOrthographic(st.lat, st.lon, curLat, curLon)
                            if (!pt.visible) continue
                            val sx = cx + pt.x * radius
                            val sy = cy + pt.y * radius
                            val d = hypot(tapOffset.x - sx, tapOffset.y - sy)
                            if (d < bestPxDist) {
                                bestPxDist = d
                                bestStation = st
                            }
                        }
                        if (bestStation != null) {
                            latestOnStationTapped(bestStation)
                            return@detectTapGestures
                        }

                        // Otherwise fly globe smoothly toward tapped geographic coordinate.
                        val nx = ((tapOffset.x - cx) / radius).toDouble()
                        val ny = ((tapOffset.y - cy) / radius).toDouble()
                        val geo = WorldRadioAstronomy.inverseOrthographic(nx, ny, curLat, curLon)
                        if (geo != null) {
                            latestOnCenterChanged(geo.first, geo.second, false)
                            latestOnDragFinished(geo.first, geo.second)
                        }
                    }
                },
        ) {
            val radius = minOf(size.width, size.height) * 0.45f
            if (radius <= 16f) return@Canvas
            val center = Offset(size.width / 2f, size.height / 2f)
            val curLat = animLat.value.toDouble()
            val curLon = WorldRadioAstronomy.wrapLongitude(animLon.value.toDouble())

            val sphereClip = Path().apply {
                addOval(
                    androidx.compose.ui.geometry.Rect(
                        center.x - radius,
                        center.y - radius,
                        center.x + radius,
                        center.y + radius,
                    ),
                )
            }

            // 1. Matte architectural globe body
            drawCircle(
                brush = Brush.radialGradient(
                    colors = listOf(palette.globeOcean, palette.globeOceanEdge),
                    center = Offset(center.x - radius * 0.18f, center.y - radius * 0.22f),
                    radius = radius * 1.28f,
                ),
                radius = radius,
                center = center,
            )

            clipPath(sphereClip) {
                // 2. 15-degree graticule (parallels & meridians)
                drawGraticule(center, radius, curLat, curLon, palette.graticule)

                // 3. Real continental coastlines (+ dot-matrix texture for Dotscape Glass)
                drawCoastlines(
                    center = center,
                    radius = radius,
                    centerLat = curLat,
                    centerLon = curLon,
                    palette = palette,
                    dotscapeStyle = palette.theme == WorldRadioGlobeTheme.DOTSCAPE_GLASS,
                )

                // 4. Real-time solar day/night terminator veil & twilight contour
                drawSolarTerminator(
                    center = center,
                    radius = radius,
                    centerLat = curLat,
                    centerLon = curLon,
                    sun = sunPoint,
                    nightColor = palette.nightShade,
                    terminatorLineColor = palette.terminatorLine,
                )

                // 5. Station beacons
                drawStationBeacons(
                    center = center,
                    radius = radius,
                    centerLat = curLat,
                    centerLon = curLon,
                    stations = stations,
                    activeStation = activeStation,
                    favoriteUuids = favoriteUuids,
                    palette = palette,
                    pulsePhase = pulsePhase,
                    isPlaying = isPlaying,
                )
            }

            // 6. Crisp hairline outer horizon ring
            drawCircle(
                color = palette.globeRim,
                radius = radius,
                center = center,
                style = Stroke(width = 1.dp.toPx()),
            )

            // 7. Central 44dp thin circular magnetic reticle with cardinal ticks
            drawMagneticReticle(center = center, reticleColor = palette.reticle)
        }
    }
}

private fun DrawScope.drawGraticule(
    center: Offset,
    radius: Float,
    centerLat: Double,
    centerLon: Double,
    color: Color,
) {
    val strokeW = 0.6.dp.toPx()

    // Latitude parallels every 15 deg (-75..75)
    for (lat in -75..75 step 15) {
        val isEquator = lat == 0
        val path = Path()
        var penDown = false
        var lon = -180
        while (lon <= 180) {
            val pt = WorldRadioAstronomy.projectOrthographic(lat.toDouble(), lon.toDouble(), centerLat, centerLon)
            if (pt.visible) {
                val sx = center.x + pt.x * radius
                val sy = center.y + pt.y * radius
                if (!penDown) {
                    path.moveTo(sx, sy)
                    penDown = true
                } else {
                    path.lineTo(sx, sy)
                }
            } else {
                penDown = false
            }
            lon += 6
        }
        drawPath(
            path = path,
            color = if (isEquator) color.copy(alpha = 0.85f) else color.copy(alpha = 0.55f),
            style = Stroke(width = if (isEquator) strokeW * 1.4f else strokeW),
        )
    }

    // Longitude meridians every 15 deg (-165..180)
    for (lon in -165..180 step 15) {
        val isPrime = lon == 0
        val path = Path()
        var penDown = false
        var lat = -84
        while (lat <= 84) {
            val pt = WorldRadioAstronomy.projectOrthographic(lat.toDouble(), lon.toDouble(), centerLat, centerLon)
            if (pt.visible) {
                val sx = center.x + pt.x * radius
                val sy = center.y + pt.y * radius
                if (!penDown) {
                    path.moveTo(sx, sy)
                    penDown = true
                } else {
                    path.lineTo(sx, sy)
                }
            } else {
                penDown = false
            }
            lat += 6
        }
        drawPath(
            path = path,
            color = if (isPrime) color.copy(alpha = 0.8f) else color.copy(alpha = 0.5f),
            style = Stroke(width = if (isPrime) strokeW * 1.3f else strokeW),
        )
    }
}

private fun DrawScope.drawCoastlines(
    center: Offset,
    radius: Float,
    centerLat: Double,
    centerLon: Double,
    palette: WorldRadioPalette,
    dotscapeStyle: Boolean,
) {
    val lineWidth = if (dotscapeStyle) 0.9.dp.toPx() else 1.15.dp.toPx()
    val dotRadius = 1.4.dp.toPx()

    for (poly in WorldRadioAstronomy.WORLD_COASTLINES) {
        val path = Path()
        var penDown = false
        for ((latF, lonF) in poly) {
            val pt = WorldRadioAstronomy.projectOrthographic(latF.toDouble(), lonF.toDouble(), centerLat, centerLon)
            if (pt.visible) {
                val sx = center.x + pt.x * radius
                val sy = center.y + pt.y * radius
                if (dotscapeStyle) {
                    drawCircle(
                        color = palette.dotMatrixLand.copy(alpha = 0.55f + 0.45f * pt.z),
                        radius = dotRadius,
                        center = Offset(sx, sy),
                    )
                }
                if (!penDown) {
                    path.moveTo(sx, sy)
                    penDown = true
                } else {
                    path.lineTo(sx, sy)
                }
            } else {
                penDown = false
            }
        }
        drawPath(
            path = path,
            color = palette.coastline.copy(alpha = if (dotscapeStyle) 0.72f else 0.85f),
            style = Stroke(
                width = lineWidth,
                cap = StrokeCap.Round,
                join = StrokeJoin.Round,
            ),
        )
    }
}

private fun DrawScope.drawSolarTerminator(
    center: Offset,
    radius: Float,
    centerLat: Double,
    centerLon: Double,
    sun: WorldRadioAstronomy.SolarSubsolarPoint,
    nightColor: Color,
    terminatorLineColor: Color,
) {
    // Sample lightweight 22x22 clipped night-veil cells + exact twilight contour arc (90 deg from subsolar point).
    val steps = 20
    val stepNorm = 2.0 / steps
    val cellPx = (radius * stepNorm).toFloat() + 1.2f
    for (ix in 0 until steps) {
        val nx = -1.0 + (ix + 0.5) * stepNorm
        for (iy in 0 until steps) {
            val ny = -1.0 + (iy + 0.5) * stepNorm
            if (nx * nx + ny * ny > 1.04) continue
            val geo = WorldRadioAstronomy.inverseOrthographic(nx, ny, centerLat, centerLon) ?: continue
            val elevCos = WorldRadioAstronomy.solarElevationCos(geo.first, geo.second, sun)
            if (elevCos < 0.0) {
                val darkness = ((-elevCos) / 0.26).coerceIn(0.18, 1.0).toFloat()
                val left = center.x + (nx * radius).toFloat() - cellPx / 2f
                val top = center.y + (ny * radius).toFloat() - cellPx / 2f
                drawRect(
                    color = nightColor.copy(alpha = nightColor.alpha * darkness),
                    topLeft = Offset(left, top),
                    size = androidx.compose.ui.geometry.Size(cellPx, cellPx),
                )
            }
        }
    }

    // Crisp twilight great-circle terminator line (all points 90 deg from subsolar point).
    val sunLatR = sun.latDeg * PI / 180.0
    val sunLonR = sun.lonDeg * PI / 180.0
    val sx = cos(sunLatR) * cos(sunLonR)
    val sy = cos(sunLatR) * sin(sunLonR)
    val sz = sin(sunLatR)

    // Construct orthonormal basis (u, v) in plane perpendicular to sun vector S.
    val refX = if (kotlin.math.abs(sz) < 0.9) 0.0 else 1.0
    val refY = 0.0
    val refZ = if (kotlin.math.abs(sz) < 0.9) 1.0 else 0.0
    var ux = refY * sz - refZ * sy
    var uy = refZ * sx - refX * sz
    var uz = refX * sy - refY * sx
    val uLen = kotlin.math.sqrt(ux * ux + uy * uy + uz * uz).coerceAtLeast(1e-6)
    ux /= uLen; uy /= uLen; uz /= uLen

    val vx = sy * uz - sz * uy
    val vy = sz * ux - sx * uz
    val vz = sx * uy - sy * ux

    val terminatorPath = Path()
    var penDown = false
    val segments = 72
    for (i in 0..segments) {
        val theta = (2.0 * PI * i) / segments
        val cosT = cos(theta)
        val sinT = sin(theta)
        val px = ux * cosT + vx * sinT
        val py = uy * cosT + vy * sinT
        val pz = uz * cosT + vz * sinT
        val latDeg = kotlin.math.asin(pz.coerceIn(-1.0, 1.0)) * 180.0 / PI
        val lonDeg = kotlin.math.atan2(py, px) * 180.0 / PI
        val pt = WorldRadioAstronomy.projectOrthographic(latDeg, lonDeg, centerLat, centerLon)
        if (pt.visible) {
            val screenX = center.x + pt.x * radius
            val screenY = center.y + pt.y * radius
            if (!penDown) {
                terminatorPath.moveTo(screenX, screenY)
                penDown = true
            } else {
                terminatorPath.lineTo(screenX, screenY)
            }
        } else {
            penDown = false
        }
    }
    drawPath(
        path = terminatorPath,
        color = terminatorLineColor,
        style = Stroke(width = 1.dp.toPx(), cap = StrokeCap.Round),
    )
}

private fun DrawScope.drawStationBeacons(
    center: Offset,
    radius: Float,
    centerLat: Double,
    centerLon: Double,
    stations: List<WorldRadioStation>,
    activeStation: WorldRadioStation?,
    favoriteUuids: Set<String>,
    palette: WorldRadioPalette,
    pulsePhase: Float,
    isPlaying: Boolean,
) {
    val baseDotPx = 2.6.dp.toPx()
    val activeDotPx = 4.6.dp.toPx()

    var activeOffset: Offset? = null
    for (st in stations) {
        val pt = WorldRadioAstronomy.projectOrthographic(st.lat, st.lon, centerLat, centerLon)
        if (!pt.visible || pt.z < 0.04f) continue
        val pos = Offset(center.x + pt.x * radius, center.y + pt.y * radius)
        val isActive = activeStation != null && st.stationUuid == activeStation.stationUuid
        if (isActive) {
            activeOffset = pos
            continue
        }
        val isFav = st.stationUuid in favoriteUuids
        val dotScale = 0.72f + 0.36f * pt.z
        drawCircle(
            color = if (isFav) palette.stationFavDot else palette.stationDot.copy(alpha = 0.45f + 0.50f * pt.z),
            radius = baseDotPx * dotScale,
            center = pos,
        )
        if (isFav) {
            drawCircle(
                color = palette.stationFavDot.copy(alpha = 0.55f),
                radius = baseDotPx * 1.9f,
                center = pos,
                style = Stroke(width = 0.8.dp.toPx()),
            )
        }
    }

    // Draw active station beacon on top with restrained signal ring.
    activeOffset?.let { pos ->
        if (isPlaying) {
            val ringRadius = activeDotPx + pulsePhase * 15.dp.toPx()
            val ringAlpha = (1f - pulsePhase).coerceIn(0f, 1f) * 0.65f
            drawCircle(
                color = palette.activeBeacon.copy(alpha = ringAlpha),
                radius = ringRadius,
                center = pos,
                style = Stroke(width = 1.1.dp.toPx()),
            )
        }
        drawCircle(
            color = palette.activeBeacon.copy(alpha = 0.28f),
            radius = activeDotPx * 2.0f,
            center = pos,
        )
        drawCircle(
            color = palette.activeBeacon,
            radius = activeDotPx,
            center = pos,
        )
        drawCircle(
            color = palette.onAccent,
            radius = activeDotPx * 0.36f,
            center = pos,
        )
    }
}

private fun DrawScope.drawMagneticReticle(
    center: Offset,
    reticleColor: Color,
) {
    val reticleRadius = 22.dp.toPx() // 44dp diameter thin circular magnetic reticle
    val strokeW = 1.dp.toPx()
    val tickLen = 5.dp.toPx()

    drawCircle(
        color = reticleColor.copy(alpha = 0.85f),
        radius = reticleRadius,
        center = center,
        style = Stroke(width = strokeW),
    )
    // Four precision cardinal hairlines outside the 44dp ring
    drawLine(
        color = reticleColor.copy(alpha = 0.75f),
        start = Offset(center.x, center.y - reticleRadius - tickLen),
        end = Offset(center.x, center.y - reticleRadius + 2.dp.toPx()),
        strokeWidth = strokeW,
    )
    drawLine(
        color = reticleColor.copy(alpha = 0.75f),
        start = Offset(center.x, center.y + reticleRadius - 2.dp.toPx()),
        end = Offset(center.x, center.y + reticleRadius + tickLen),
        strokeWidth = strokeW,
    )
    drawLine(
        color = reticleColor.copy(alpha = 0.75f),
        start = Offset(center.x - reticleRadius - tickLen, center.y),
        end = Offset(center.x - reticleRadius + 2.dp.toPx(), center.y),
        strokeWidth = strokeW,
    )
    drawLine(
        color = reticleColor.copy(alpha = 0.75f),
        start = Offset(center.x + reticleRadius - 2.dp.toPx(), center.y),
        end = Offset(center.x + reticleRadius + tickLen, center.y),
        strokeWidth = strokeW,
    )
    // Tiny center crosshair pip
    drawCircle(
        color = reticleColor.copy(alpha = 0.7f),
        radius = 1.5.dp.toPx(),
        center = center,
    )
}
