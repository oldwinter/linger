package dev.oldwinter.lingerx.core

import java.net.URI
import java.util.Locale

/**
 * Pure offline SSRF, IMDS, credential, scheme, and length guard for World Radio
 * stream URLs on Android, aligned with Go `mobile/internal/config` and
 * `apps/computer/local-daemon/internal/worldradio/ssrf.go`.
 *
 * Performs purely syntactic host/IP validation with zero DNS lookups so it is
 * safe under Air-Gapped Mode and deterministic in JVM unit tests.
 */
object WorldRadioUrlGuard {
    const val MAX_STREAM_URL_BYTES: Int = 2048

    private val METADATA_HOSTS = setOf(
        "metadata.google.internal",
        "metadata.goog",
        "instance-data.ec2.internal",
        "metadata.azure.internal",
        "metadata.aws.internal",
    )

    fun isSafeHttpsStreamUrl(raw: String): Boolean = validateHttpsStreamUrl(raw) != null

    fun isSafeStreamUrl(raw: String, requireHttps: Boolean = true): Boolean =
        validateStreamUrl(raw, requireHttps) != null

    fun validateHttpsStreamUrl(raw: String): String? = validateStreamUrl(raw, requireHttps = true)

    fun validateStreamUrl(raw: String, requireHttps: Boolean = true): String? {
        val trimmed = raw.trim(' ')
        if (trimmed.isEmpty()) return null
        if (trimmed.toByteArray(Charsets.UTF_8).size > MAX_STREAM_URL_BYTES) return null
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it.isWhitespace() }) return null

        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return null
        }

        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (requireHttps) {
            if (scheme != "https") return null
        } else if (scheme != "https" && scheme != "http") {
            return null
        }

        val rawAuthority = uri.rawAuthority ?: return null
        if (rawAuthority.isEmpty()) return null
        if (uri.rawUserInfo != null || rawAuthority.contains('@')) return null
        if (rawAuthority.contains('%') || rawAuthority.contains('\\')) return null

        val rawHost = extractAndValidateAuthorityHost(rawAuthority) ?: return null
        if (!isPublicHostSyntax(rawHost)) return null

        val canonical = scheme + trimmed.substring(scheme.length)
        if (canonical.toByteArray(Charsets.UTF_8).size > MAX_STREAM_URL_BYTES) return null
        return canonical
    }

    internal fun isPublicHostSyntax(rawHost: String): Boolean {
        val trimmed = rawHost.trim()
        if (trimmed.isEmpty()) return false
        if (trimmed.any { it.code <= 0x20 || it.code == 0x7f }) return false
        if (trimmed.contains('%') || trimmed.contains('\\')) return false

        val normalized = normalizeHost(trimmed)
        if (normalized.isEmpty()) return false
        if (isMetadataHostname(normalized)) return false

        parseCanonicalIpv4(normalized)?.let { ipv4 ->
            return isPublicIpv4(ipv4)
        }
        parseIpv6(normalized)?.let { ipv6 ->
            return isPublicIpv6(ipv6)
        }

        if (normalized.contains(':') || normalized.contains('[') || normalized.contains(']')) {
            return false
        }
        if (isNonCanonicalNumericHost(normalized)) return false
        if (isLocalOrInternalHostname(normalized)) return false
        if (!normalized.contains('.')) return false
        if (normalized.split('.').any { it.isEmpty() }) return false
        return true
    }

    internal fun extractAndValidateAuthorityHost(rawAuthority: String): String? {
        if (rawAuthority.startsWith("[")) {
            val closeIdx = rawAuthority.indexOf(']')
            if (closeIdx <= 1) return null
            val host = rawAuthority.substring(1, closeIdx)
            val rest = rawAuthority.substring(closeIdx + 1)
            if (rest.isNotEmpty()) {
                if (!rest.startsWith(":") || !isValidPort(rest.substring(1))) return null
            }
            return host
        }
        if (rawAuthority.contains('[') || rawAuthority.contains(']')) return null
        val firstColon = rawAuthority.indexOf(':')
        if (firstColon < 0) return rawAuthority
        if (rawAuthority.indexOf(':', firstColon + 1) >= 0) return null
        val portStr = rawAuthority.substring(firstColon + 1)
        if (!isValidPort(portStr)) return null
        return rawAuthority.substring(0, firstColon)
    }

    private fun isValidPort(rawPort: String): Boolean {
        if (rawPort.isEmpty() || rawPort.length > 5 || !rawPort.all { it in '0'..'9' }) return false
        val port = rawPort.toIntOrNull() ?: return false
        return port in 1..65535
    }

    private fun normalizeHost(host: String): String {
        var s = host.trim()
        if (s.length >= 2 && s.startsWith("[") && s.endsWith("]")) {
            s = s.substring(1, s.length - 1)
        }
        return s.lowercase(Locale.ROOT).trimEnd('.')
    }

    private fun isMetadataHostname(normalized: String): Boolean =
        normalized in METADATA_HOSTS || normalized.endsWith(".metadata.goog")

    private fun isLocalOrInternalHostname(normalized: String): Boolean =
        normalized.isEmpty() ||
            normalized == "localhost" ||
            normalized.endsWith(".localhost") ||
            normalized.endsWith(".local") ||
            normalized.endsWith(".internal") ||
            normalized.endsWith(".home.arpa") ||
            isMetadataHostname(normalized)

    private fun isNonCanonicalNumericHost(normalized: String): Boolean {
        if (normalized.isEmpty()) return false
        val parts = normalized.split('.')
        if (parts.isEmpty() || parts.size > 4) return false
        return parts.all { isNumericIpLabel(it) }
    }

    private fun isNumericIpLabel(label: String): Boolean {
        if (label.isEmpty()) return false
        if (label.startsWith("0x")) {
            if (label.length == 2) return false
            for (i in 2 until label.length) {
                val c = label[i]
                if (c !in '0'..'9' && c !in 'a'..'f') return false
            }
            return true
        }
        return label.all { it in '0'..'9' }
    }

    private fun parseCanonicalIpv4(host: String): IntArray? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val octets = IntArray(4)
        for (i in 0 until 4) {
            val part = parts[i]
            if (part.isEmpty() || part.length > 3) return null
            if (part.length > 1 && part[0] == '0') return null
            if (!part.all { it in '0'..'9' }) return null
            val v = part.toIntOrNull() ?: return null
            if (v !in 0..255) return null
            octets[i] = v
        }
        return octets
    }

    private fun parseIpv6(host: String): ByteArray? {
        if (!host.contains(':')) return null
        if (host.contains('%')) return null

        val doubleColonIdx = host.indexOf("::")
        if (doubleColonIdx >= 0 && host.indexOf("::", doubleColonIdx + 2) >= 0) {
            return null
        }

        val leftParts = if (doubleColonIdx >= 0) {
            val left = host.substring(0, doubleColonIdx)
            if (left.isEmpty()) emptyList() else left.split(':')
        } else {
            host.split(':')
        }
        val rightParts = if (doubleColonIdx >= 0) {
            val right = host.substring(doubleColonIdx + 2)
            if (right.isEmpty()) emptyList() else right.split(':')
        } else {
            emptyList()
        }

        val leftGroups = parseIpv6Groups(leftParts, allowTrailingIpv4 = doubleColonIdx < 0) ?: return null
        val rightGroups = parseIpv6Groups(rightParts, allowTrailingIpv4 = true) ?: return null

        val totalGroups = leftGroups.size + rightGroups.size
        if (doubleColonIdx >= 0) {
            if (totalGroups > 7) return null
        } else {
            if (totalGroups != 8) return null
        }

        val missing = 8 - totalGroups
        val out = ByteArray(16)
        var pos = 0
        for (g in leftGroups) {
            out[pos++] = ((g ushr 8) and 0xff).toByte()
            out[pos++] = (g and 0xff).toByte()
        }
        pos += missing * 2
        for (g in rightGroups) {
            out[pos++] = ((g ushr 8) and 0xff).toByte()
            out[pos++] = (g and 0xff).toByte()
        }
        return out
    }

    private fun parseIpv6Groups(parts: List<String>, allowTrailingIpv4: Boolean): List<Int>? {
        val groups = ArrayList<Int>(parts.size + 1)
        for (i in parts.indices) {
            val part = parts[i]
            if (part.isEmpty()) return null
            if (part.contains('.')) {
                if (!allowTrailingIpv4 || i != parts.lastIndex) return null
                val ipv4 = parseCanonicalIpv4(part) ?: return null
                groups.add((ipv4[0] shl 8) or ipv4[1])
                groups.add((ipv4[2] shl 8) or ipv4[3])
            } else {
                if (part.length > 4) return null
                val v = part.toIntOrNull(16) ?: return null
                if (v !in 0..0xffff) return null
                groups.add(v)
            }
        }
        return groups
    }

    private fun isPublicIpv4(octets: IntArray): Boolean {
        val a = octets[0]
        val b = octets[1]
        val c = octets[2]
        val d = octets[3]

        // 0.0.0.0/8 (unspecified / this-network)
        if (a == 0) return false
        // 10.0.0.0/8 (RFC1918)
        if (a == 10) return false
        // 100.64.0.0/10 (CGNAT / Tailscale) + 100.100.100.200 (Alibaba IMDS)
        if (a == 100 && b in 64..127) return false
        if (a == 100 && b == 100 && c == 100 && d == 200) return false
        // 127.0.0.0/8 (loopback)
        if (a == 127) return false
        // 169.254.0.0/16 (link-local / cloud IMDS)
        if (a == 169 && b == 254) return false
        // 172.16.0.0/12 (RFC1918)
        if (a == 172 && b in 16..31) return false
        // 192.0.0.0/24 (IETF protocol assignments)
        if (a == 192 && b == 0 && c == 0) return false
        // 192.0.2.0/24 (TEST-NET-1)
        if (a == 192 && b == 0 && c == 2) return false
        // 192.88.99.0/24 (6to4 relay anycast)
        if (a == 192 && b == 88 && c == 99) return false
        // 192.168.0.0/16 (RFC1918)
        if (a == 192 && b == 168) return false
        // 198.18.0.0/15 (benchmarking)
        if (a == 198 && (b == 18 || b == 19)) return false
        // 198.51.100.0/24 (TEST-NET-2)
        if (a == 198 && b == 51 && c == 100) return false
        // 203.0.113.0/24 (TEST-NET-3)
        if (a == 203 && b == 0 && c == 113) return false
        // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved & broadcast)
        if (a >= 224) return false
        return true
    }

    private fun isPublicIpv6(bytes: ByteArray): Boolean {
        if (bytes.size != 16) return false
        val b = IntArray(16) { bytes[it].toInt() and 0xff }

        // Unmap IPv4-mapped IPv6 (::ffff:a.b.c.d)
        val isIpv4Mapped = (0 until 10).all { b[it] == 0 } && b[10] == 0xff && b[11] == 0xff
        if (isIpv4Mapped) {
            return isPublicIpv4(intArrayOf(b[12], b[13], b[14], b[15]))
        }

        // Unspecified (::), Loopback (::1), and IPv4-compatible (::/96)
        if ((0 until 12).all { b[it] == 0 }) return false
        // IPv4-translated (::ffff:0:0:0/96)
        if ((0 until 8).all { b[it] == 0 } && b[8] == 0xff && b[9] == 0xff && b[10] == 0 && b[11] == 0) {
            return false
        }
        // NAT64 well-known (64:ff9b::/96)
        if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && (4 until 12).all { b[it] == 0 }) {
            return false
        }
        // NAT64 local-use (64:ff9b:1::/48)
        if (b[0] == 0x00 && b[1] == 0x64 && b[2] == 0xff && b[3] == 0x9b && b[4] == 0x00 && b[5] == 0x01) {
            return false
        }
        // Discard-only (100::/64)
        if (b[0] == 0x01 && b[1] == 0x00 && (2 until 8).all { b[it] == 0 }) return false
        // Teredo (2001::/32)
        if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x00) return false
        // Benchmarking (2001:2::/48)
        if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && b[3] == 0x02 && b[4] == 0x00 && b[5] == 0x00) {
            return false
        }
        // ORCHID (2001:10::/28) and ORCHIDv2 (2001:20::/28)
        if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x00 && ((b[3] and 0xf0) == 0x10 || (b[3] and 0xf0) == 0x20)) {
            return false
        }
        // Documentation (2001:db8::/32)
        if (b[0] == 0x20 && b[1] == 0x01 && b[2] == 0x0d && b[3] == 0xb8) return false
        // 6to4 (2002::/16)
        if (b[0] == 0x20 && b[1] == 0x02) return false
        // Documentation (3fff::/20)
        if (b[0] == 0x3f && b[1] == 0xff && (b[2] and 0xf0) == 0x00) return false
        // SRv6 (5f00::/16)
        if (b[0] == 0x5f && b[1] == 0x00) return false
        // Unique Local Address (fc00::/7, includes fd00:ec2::254 AWS IPv6 IMDS)
        if ((b[0] and 0xfe) == 0xfc) return false
        // Link-local unicast (fe80::/10)
        if (b[0] == 0xfe && (b[1] and 0xc0) == 0x80) return false
        // Deprecated site-local (fec0::/10)
        if (b[0] == 0xfe && (b[1] and 0xc0) == 0xc0) return false
        // Multicast (ff00::/8)
        if (b[0] == 0xff) return false
        return true
    }
}
