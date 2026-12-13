package dev.oldwinter.lingerx.core

import java.time.Instant
import java.time.ZoneOffset
import java.time.ZonedDateTime
import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.acos
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Pure astronomical, coordinate, local-clock, and 3D orthographic spherical projection
 * math for the World Radio globe and station instrument panel.
 * Runs 100% offline with zero Android framework dependencies.
 */
object WorldRadioAstronomy {

    private const val DEG_TO_RAD = PI / 180.0
    private const val RAD_TO_DEG = 180.0 / PI
    private const val EARTH_AXIAL_TILT_DEG = 23.44

    data class SolarSubsolarPoint(
        val latDeg: Double,
        val lonDeg: Double,
    )

    data class OrthographicPoint(
        val x: Float,
        val y: Float,
        val z: Float,
        val visible: Boolean,
    )

    /**
     * Computes the subsolar point (latitude & longitude where the sun is directly overhead)
     * for [epochMillis] UTC.
     */
    fun subsolarPoint(epochMillis: Long): SolarSubsolarPoint {
        val utc = ZonedDateTime.ofInstant(Instant.ofEpochMilli(epochMillis), ZoneOffset.UTC)
        val dayOfYear = utc.dayOfYear.toDouble()
        val utcHours = utc.hour + utc.minute / 60.0 + utc.second / 3600.0

        // Solar declination approximation accurate within ~0.5 deg across the calendar year.
        val seasonalAngle = 2.0 * PI * (dayOfYear - 81.0) / 365.2422
        val declinationDeg = EARTH_AXIAL_TILT_DEG * sin(seasonalAngle)

        // Greenwich Hour Angle -> subsolar longitude (0 deg at 12:00 UTC, moves west 15 deg/hr).
        val lonDeg = wrapLongitude(-(utcHours - 12.0) * 15.0)
        return SolarSubsolarPoint(
            latDeg = declinationDeg,
            lonDeg = lonDeg,
        )
    }

    /**
     * Returns cosine of the solar zenith angle at ([latDeg], [lonDeg]) for [sun].
     * > 0 means sunlit daylight; ~0 is the terminator; < -0.1045 is civil night.
     */
    fun solarElevationCos(latDeg: Double, lonDeg: Double, sun: SolarSubsolarPoint): Double {
        val latR = latDeg * DEG_TO_RAD
        val sunLatR = sun.latDeg * DEG_TO_RAD
        val deltaLonR = (lonDeg - sun.lonDeg) * DEG_TO_RAD
        return sin(latR) * sin(sunLatR) + cos(latR) * cos(sunLatR) * cos(deltaLonR)
    }

    /** Reports whether ([latDeg], [lonDeg]) is currently on the night side of the solar terminator. */
    fun isLocalNight(latDeg: Double, lonDeg: Double, epochMillis: Long): Boolean {
        val sun = subsolarPoint(epochMillis)
        return solarElevationCos(latDeg, lonDeg, sun) < -0.05
    }

    /**
     * Estimates civil timezone offset in minutes strictly offline from station longitude
     * (15 degrees per hour, clamped to UTC-12..UTC+14).
     */
    fun estimateOffsetMinutesFromLon(lonDeg: Double): Int {
        val wrapped = wrapLongitude(lonDeg)
        val hours = (wrapped / 15.0).roundToInt().coerceIn(-12, 14)
        return hours * 60
    }

    /** Formats offline local station time (`HH:mm`) computed from station longitude. */
    fun formatStationLocalTime(lonDeg: Double, epochMillis: Long): String {
        val offsetMin = estimateOffsetMinutesFromLon(lonDeg)
        val local = Instant.ofEpochMilli(epochMillis).atOffset(ZoneOffset.ofTotalSeconds(offsetMin * 60))
        return String.format(Locale.US, "%02d:%02d", local.hour, local.minute)
    }

    /** Formats offline UTC offset label (`UTC+09`, `UTC-05`, `UTC+00`). */
    fun formatUtcOffsetLabel(lonDeg: Double): String {
        val hours = estimateOffsetMinutesFromLon(lonDeg) / 60
        return if (hours >= 0) {
            String.format(Locale.US, "UTC+%02d", hours)
        } else {
            String.format(Locale.US, "UTC-%02d", abs(hours))
        }
    }

    /** Formats crisp tabular geographic coordinates (`35.68°N · 139.65°E`). */
    fun formatCoordinates(latDeg: Double, lonDeg: Double): String {
        val latHem = if (latDeg >= 0.0) "N" else "S"
        val lonHem = if (lonDeg >= 0.0) "E" else "W"
        return String.format(
            Locale.US,
            "%.2f\u00B0%s \u00B7 %.2f\u00B0%s",
            abs(latDeg).coerceAtMost(90.0),
            latHem,
            abs(wrapLongitude(lonDeg)).coerceAtMost(180.0),
            lonHem,
        )
    }

    /** Wraps any longitude angle into (-180.0, 180.0]. */
    fun wrapLongitude(lonDeg: Double): Double {
        var wrapped = ((lonDeg + 180.0) % 360.0 + 360.0) % 360.0 - 180.0
        if (wrapped == -180.0 && lonDeg > 0.0) wrapped = 180.0
        return wrapped
    }

    /** Clamps latitude safely into [-78.0, 78.0] for comfortable orthographic pole rotation. */
    fun clampGlobeLat(latDeg: Double): Double = latDeg.coerceIn(-78.0, 78.0)

    /**
     * Great-circle angular separation in degrees between two spherical coordinates.
     */
    fun angularDistanceDeg(lat1Deg: Double, lon1Deg: Double, lat2Deg: Double, lon2Deg: Double): Double {
        val phi1 = lat1Deg * DEG_TO_RAD
        val phi2 = lat2Deg * DEG_TO_RAD
        val dPhi = (lat2Deg - lat1Deg) * DEG_TO_RAD
        val dLambda = (lon2Deg - lon1Deg) * DEG_TO_RAD
        val a = sin(dPhi / 2.0) * sin(dPhi / 2.0) +
            cos(phi1) * cos(phi2) * sin(dLambda / 2.0) * sin(dLambda / 2.0)
        val c = 2.0 * atan2(sqrt(a.coerceIn(0.0, 1.0)), sqrt((1.0 - a).coerceIn(0.0, 1.0)))
        return c * RAD_TO_DEG
    }

    /**
     * Orthographic 3D projection of ([latDeg], [lonDeg]) onto a unit sphere centered at
     * ([centerLatDeg], [centerLonDeg]).
     * Screen coords: +x right, +y down (negated spherical y), +z toward viewer.
     */
    fun projectOrthographic(
        latDeg: Double,
        lonDeg: Double,
        centerLatDeg: Double,
        centerLonDeg: Double,
    ): OrthographicPoint {
        val phi = latDeg * DEG_TO_RAD
        val phi0 = centerLatDeg * DEG_TO_RAD
        val dLambda = (lonDeg - centerLonDeg) * DEG_TO_RAD

        val cosPhi = cos(phi)
        val sinPhi = sin(phi)
        val cosPhi0 = cos(phi0)
        val sinPhi0 = sin(phi0)
        val cosDL = cos(dLambda)
        val sinDL = sin(dLambda)

        val x = cosPhi * sinDL
        val yNorth = cosPhi0 * sinPhi - sinPhi0 * cosPhi * cosDL
        val z = sinPhi0 * sinPhi + cosPhi0 * cosPhi * cosDL
        return OrthographicPoint(
            x = x.toFloat(),
            y = (-yNorth).toFloat(),
            z = z.toFloat(),
            visible = z >= 0.0,
        )
    }

    /**
     * Maps normalized orthographic screen point (nx, ny) inside unit circle back to
     * geographic (latDeg, lonDeg) for terminator shading and globe taps.
     */
    fun inverseOrthographic(
        nx: Double,
        nyDown: Double,
        centerLatDeg: Double,
        centerLonDeg: Double,
    ): Pair<Double, Double>? {
        val x = nx
        val y = -nyDown
        val rhoSq = x * x + y * y
        if (rhoSq > 1.0) return null
        val rho = sqrt(rhoSq)
        if (rho < 1e-6) return centerLatDeg to wrapLongitude(centerLonDeg)

        val c = asin(rho.coerceIn(0.0, 1.0))
        val sinC = sin(c)
        val cosC = cos(c)
        val phi0 = centerLatDeg * DEG_TO_RAD
        val sinPhi0 = sin(phi0)
        val cosPhi0 = cos(phi0)

        val phi = asin((cosC * sinPhi0 + (y * sinC * cosPhi0) / rho).coerceIn(-1.0, 1.0))
        val lambda = centerLonDeg * DEG_TO_RAD + atan2(
            x * sinC,
            rho * cosPhi0 * cosC - y * sinPhi0 * sinC,
        )
        return (phi * RAD_TO_DEG) to wrapLongitude(lambda * RAD_TO_DEG)
    }

    /**
     * Computes a synthetic shortwave frequency readout (in MHz, 3.00–29.99 MHz) mapped
     * deterministically from longitude for the Braun analog tuning scale aesthetic.
     */
    fun shortwaveFrequencyMhz(lonDeg: Double): Double {
        val norm = (wrapLongitude(lonDeg) + 180.0) / 360.0 // 0..1
        return 3.20 + norm * 24.80
    }

    /**
     * Lightweight, accurate world continental & major-island coastline polylines
     * (latDeg to lonDeg pairs) rendered natively on Compose Canvas with zero network tiles.
     */
    val WORLD_COASTLINES: List<List<Pair<Float, Float>>> = listOf(
        // North America
        listOf(
            70f to -160f, 70f to -130f, 68f to -105f, 64f to -82f, 58f to -64f,
            52f to -56f, 45f to -64f, 41f to -70f, 35f to -75f, 25f to -80f,
            29f to -85f, 29f to -95f, 22f to -97f, 16f to -95f, 10f to -84f,
            8f to -78f, 15f to -88f, 19f to -104f, 24f to -110f, 32f to -117f,
            38f to -123f, 48f to -125f, 58f to -136f, 61f to -150f, 56f to -162f,
            64f to -166f, 70f to -160f,
        ),
        // Greenland
        listOf(
            82f to -35f, 77f to -18f, 70f to -22f, 60f to -44f, 66f to -54f,
            76f to -68f, 82f to -52f, 82f to -35f,
        ),
        // South America
        listOf(
            11f to -75f, 10f to -62f, 4f to -51f, -5f to -35f, -15f to -39f,
            -23f to -43f, -34f to -53f, -42f to -64f, -55f to -68f, -52f to -74f,
            -40f to -74f, -20f to -70f, -5f to -81f, 3f to -78f, 11f to -75f,
        ),
        // Europe + Scandinavia
        listOf(
            36f to -9f, 43f to -9f, 44f to -2f, 48f to -5f, 51f to 2f,
            54f to 8f, 57f to 10f, 59f to 5f, 63f to 8f, 70f to 20f,
            70f to 30f, 65f to 25f, 60f to 22f, 59f to 28f, 54f to 18f,
            54f to 14f, 45f to 14f, 40f to 18f, 38f to 15f, 44f to 9f,
            43f to 3f, 36f to -5f, 36f to -9f,
        ),
        // UK & Ireland
        listOf(50f to -5f, 52f to -4f, 55f to -5f, 58f to -3f, 55f to -1f, 51f to 1f, 50f to -5f),
        listOf(52f to -10f, 55f to -8f, 54f to -6f, 52f to -7f, 52f to -10f),
        // Iceland
        listOf(64f to -22f, 66f to -23f, 66f to -14f, 64f to -14f, 63.5f to -19f, 64f to -22f),
        // Africa
        listOf(
            36f to -6f, 37f to 10f, 32f to 15f, 31f to 32f, 22f to 37f,
            12f to 44f, 11f to 51f, 2f to 45f, -10f to 40f, -25f to 33f,
            -34f to 25f, -34f to 18f, -22f to 14f, -6f to 12f, 4f to 9f,
            5f to -4f, 6f to -11f, 15f to -17f, 24f to -16f, 35f to -6f,
        ),
        // Madagascar
        listOf(-12f to 49f, -18f to 49f, -25f to 47f, -25f to 44f, -16f to 45f, -12f to 49f),
        // Asia (mainland)
        listOf(
            41f to 29f, 42f to 41f, 47f to 48f, 60f to 60f, 70f to 70f,
            73f to 105f, 70f to 140f, 66f to 170f, 59f to 163f, 52f to 141f,
            43f to 132f, 35f to 129f, 38f to 126f, 40f to 121f, 31f to 122f,
            22f to 114f, 20f to 106f, 12f to 109f, 10f to 105f, 13f to 100f,
            2f to 103f, 7f to 99f, 16f to 97f, 22f to 90f, 16f to 81f,
            8f to 77f, 21f to 72f, 25f to 66f, 26f to 56f, 30f to 48f,
            24f to 51f, 22f to 59f, 13f to 45f, 28f to 35f, 36f to 36f,
            37f to 27f, 41f to 29f,
        ),
        // Japan (Honshu / Hokkaido / Kyushu simplified arc)
        listOf(31f to 130f, 34f to 135f, 36f to 140f, 41f to 141f, 44f to 145f, 42f to 140f, 36f to 136f, 33f to 130f, 31f to 130f),
        // Taiwan & Philippines
        listOf(25f to 121.5f, 22f to 120.8f, 23f to 120.1f, 25f to 121.5f),
        listOf(18f to 121f, 14f to 122f, 8f to 126f, 7f to 122f, 14f to 120f, 18f to 121f),
        // Indonesia (Sumatra + Java + Borneo)
        listOf(5f to 95f, -5f to 105f, -8f to 114f, -7f to 107f, 1f to 99f, 5f to 95f),
        listOf(6f to 117f, 1f to 118f, -3f to 115f, -2f to 110f, 2f to 109f, 6f to 117f),
        // Australia
        listOf(
            -12f to 131f, -12f to 136f, -15f to 136f, -12f to 142f, -20f to 149f,
            -28f to 153f, -37f to 150f, -38f to 141f, -32f to 133f, -35f to 117f,
            -27f to 114f, -20f to 119f, -15f to 124f, -12f to 131f,
        ),
        // New Zealand
        listOf(-35f to 173f, -38f to 178f, -41f to 175f, -46f to 167f, -43f to 170f, -37f to 174f, -35f to 173f),
    )
}
