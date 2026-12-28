package dev.oldwinter.lingerx.core

import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import java.io.IOException
import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.NetworkInterface
import java.net.URI
import java.util.Locale

/** Structured reason why a World Radio network request or redirect was blocked fail-closed. */
enum class WorldRadioBlockReason {
    SSRF_BLOCKED,
    AIR_GAPPED,
    TOO_MANY_REDIRECTS,
}

/** Fail-closed transport exception thrown when a World Radio URL, redirect, DNS answer, or Air-Gap check blocks I/O. */
class WorldRadioBlockedException(
    val reason: WorldRadioBlockReason,
    message: String,
    cause: Throwable? = null,
) : IOException(message, cause)

/**
 * SSRF, IMDS, credential, redirect, DNS-resolution, and length guard for World Radio
 * stream URLs on Android, aligned with Go `mobile/internal/config` and
 * `apps/computer/local-daemon/internal/worldradio/ssrf.go`.
 *
 * URL validation helpers (`validateStreamUrl`, `resolveRedirectUrl`, `isPublicHostSyntax`)
 * perform purely syntactic checks with zero DNS lookups so they are deterministic and safe
 * under Air-Gapped Mode; connect-time IP checks (`validateResolvedAddresses`) enforce the
 * same public-IP CIDR policy against resolved [InetAddress] records.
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
        if (trimmed.any { it.code < 0x20 || it.code == 0x7f || it.isWhitespace() || it == '\\' }) return null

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

    /**
     * Resolves an HTTP redirect `Location` header against [baseUrl] using OkHttp's WHATWG/RFC
     * [okhttp3.HttpUrl.resolve] (preserving significant empty path segments such as `/a//b/`,
     * query-only `?query`, fragment-only `#frag`, and empty-path bases) and validates that the
     * resolved target is a safe public `https://` URL.
     */
    fun resolveRedirectUrl(baseUrl: String, locationHeader: String): String? {
        val validBase = validateHttpsStreamUrl(baseUrl) ?: return null
        val trimmedLocation = locationHeader.trim(' ')
        if (trimmedLocation.isEmpty()) return null
        if (trimmedLocation.toByteArray(Charsets.UTF_8).size > MAX_STREAM_URL_BYTES) return null
        if (trimmedLocation.any { it.code < 0x20 || it.code == 0x7f || it.isWhitespace() || it == '\\' }) {
            return null
        }

        // Pre-validate explicit-authority redirects before HttpUrl canonicalization so non-canonical
        // numeric IP forms (e.g. octal/hex/shortened IPv4) or embedded userinfo cannot slip through.
        if (trimmedLocation.startsWith("//")) {
            validateHttpsStreamUrl("https:$trimmedLocation") ?: return null
        } else if (hasExplicitScheme(trimmedLocation)) {
            validateHttpsStreamUrl(trimmedLocation) ?: return null
        }

        val baseHttpUrl = validBase.toHttpUrlOrNull() ?: return null
        val resolved = baseHttpUrl.resolve(trimmedLocation)?.toString() ?: return null
        return validateHttpsStreamUrl(resolved)
    }

    private fun hasExplicitScheme(location: String): Boolean {
        val colon = location.indexOf(':')
        if (colon <= 0) return false
        for (i in 0 until colon) {
            val ch = location[i]
            if (ch == '/' || ch == '?' || ch == '#') return false
        }
        return true
    }

    /**
     * Validates DNS-resolved IP addresses fail-closed before connecting a socket:
     * - Rejects when [airGapped] is true, [hostname] is non-public, or [addresses] is empty.
     * - Rejects the lookup if ANY returned IP is non-public, with one narrow exception matching
     *   Desktop `worldradio/ssrf.go`: DNS-resolved `198.18.0.0/15` TUN Fake-IPs for public domain
     *   names ONLY when this device currently has an UP non-loopback `198.18.0.0/15` interface.
     * - Returns IPv4 addresses ahead of IPv6 addresses (stable order within each family).
     */
    fun validateResolvedAddresses(
        hostname: String,
        addresses: List<InetAddress>,
        airGapped: Boolean = false,
        hasActiveTunFakeIp: () -> Boolean = ::hasActiveTunFakeIpInterface,
    ): List<InetAddress> {
        if (airGapped) {
            throw WorldRadioBlockedException(
                WorldRadioBlockReason.AIR_GAPPED,
                "World Radio network resolution blocked while Air-Gap mode is active.",
            )
        }
        if (!isPublicHostSyntax(hostname)) {
            throw WorldRadioBlockedException(
                WorldRadioBlockReason.SSRF_BLOCKED,
                "Blocked DNS resolution for non-public World Radio host.",
            )
        }
        if (addresses.isEmpty()) {
            throw WorldRadioBlockedException(
                WorldRadioBlockReason.SSRF_BLOCKED,
                "No IP addresses resolved for World Radio host.",
            )
        }

        val literal = isIpLiteral(hostname)
        var checkedTun = false
        var tunActive = false
        fun isTunActive(): Boolean {
            if (!checkedTun) {
                checkedTun = true
                tunActive = runCatching { hasActiveTunFakeIp() }.getOrDefault(false)
            }
            return tunActive
        }

        val ipv4 = ArrayList<InetAddress>(addresses.size)
        val ipv6 = ArrayList<InetAddress>(addresses.size)
        for (addr in addresses) {
            val allowed = isPublicInetAddress(addr) ||
                (!literal && isTunFakeIpAddress(addr) && isTunActive())
            if (!allowed) {
                throw WorldRadioBlockedException(
                    WorldRadioBlockReason.SSRF_BLOCKED,
                    "World Radio stream target resolved to a disallowed non-public IP address.",
                )
            }
            if (addr is Inet4Address || addr.address.size == 4) {
                ipv4.add(addr)
            } else {
                ipv6.add(addr)
            }
        }
        return when {
            ipv6.isEmpty() -> ipv4
            ipv4.isEmpty() -> ipv6
            else -> ipv4 + ipv6
        }
    }

    /** Returns true iff [address] is a globally routable public IPv4 or unzoned IPv6 address. */
    fun isPublicInetAddress(address: InetAddress): Boolean {
        if (address is Inet6Address && (address.scopeId != 0 || address.scopedInterface != null)) {
            return false
        }
        val raw = address.address
        return when (raw.size) {
            4 -> isPublicIpv4(IntArray(4) { raw[it].toInt() and 0xff })
            16 -> isPublicIpv6(raw)
            else -> false
        }
    }

    /** Returns true iff [address] falls inside RFC 2544 `198.18.0.0/15` (TUN Fake-IP pool). */
    fun isTunFakeIpAddress(address: InetAddress): Boolean {
        if (address is Inet6Address && (address.scopeId != 0 || address.scopedInterface != null)) {
            return false
        }
        val raw = address.address
        return when (raw.size) {
            4 -> {
                val a = raw[0].toInt() and 0xff
                val b = raw[1].toInt() and 0xff
                a == 198 && (b == 18 || b == 19)
            }
            16 -> {
                val isIpv4Mapped = (0 until 10).all { raw[it].toInt() == 0 } &&
                    (raw[10].toInt() and 0xff) == 0xff &&
                    (raw[11].toInt() and 0xff) == 0xff
                if (!isIpv4Mapped) {
                    false
                } else {
                    val a = raw[12].toInt() and 0xff
                    val b = raw[13].toInt() and 0xff
                    a == 198 && (b == 18 || b == 19)
                }
            }
            else -> false
        }
    }

    /** Reports whether this device has an UP, non-loopback interface holding a `198.18.0.0/15` address. */
    fun hasActiveTunFakeIpInterface(): Boolean = runCatching {
        val ifaces = NetworkInterface.getNetworkInterfaces() ?: return@runCatching false
        while (ifaces.hasMoreElements()) {
            val iface = ifaces.nextElement()
            if (!iface.isUp || iface.isLoopback) continue
            val addrs = iface.inetAddresses
            while (addrs.hasMoreElements()) {
                if (isTunFakeIpAddress(addrs.nextElement())) return@runCatching true
            }
        }
        false
    }.getOrDefault(false)

    internal fun isIpLiteral(rawHost: String): Boolean {
        val normalized = normalizeHost(rawHost)
        if (normalized.isEmpty()) return false
        return parseCanonicalIpv4(normalized) != null ||
            parseIpv6(normalized) != null ||
            isNonCanonicalNumericHost(normalized)
    }

    internal fun isPublicHostSyntax(rawHost: String): Boolean {
        val trimmed = rawHost.trim()
        if (trimmed.isEmpty()) return false
        if (trimmed.any { it.code <= 0x20 || it.code == 0x7f }) return false
        if (trimmed.contains('%') || trimmed.contains('\\')) return false
        if (trimmed.endsWith("..")) return false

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
        if (normalized.length > 253 || !normalized.contains('.')) return false
        val labels = normalized.split('.')
        if (labels.any { label ->
                label.isEmpty() ||
                    label.length > 63 ||
                    label.first() == '-' ||
                    label.last() == '-' ||
                    !label.all { ch -> ch in 'a'..'z' || ch in '0'..'9' || ch == '-' }
            }
        ) {
            return false
        }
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
            normalized == "invalid" ||
            normalized.endsWith(".localhost") ||
            normalized.endsWith(".local") ||
            normalized.endsWith(".internal") ||
            normalized.endsWith(".home.arpa") ||
            normalized.endsWith(".invalid") ||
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
