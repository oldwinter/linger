package dev.oldwinter.lingerx.core

import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.put
import java.io.ByteArrayOutputStream
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.security.MessageDigest
import java.util.Base64
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

enum class PairConfirmationMode {
    LAN,
    TAILSCALE,
    VPN,
    RELAY,
    DIRECT,
}

enum class PairIdentityKind {
    TLS_FINGERPRINT,
    RELAY_HOST_KEY,
    NONE,
}

/**
 * Validated preview of an external `lingerx://pair` / `linger://pair` deep link.
 * Held in UI state until the user explicitly confirms or cancels pairing.
 */
data class PendingPairConfirmation(
    val rawUri: String,
    val isRelayUri: Boolean,
    val hostName: String,
    val targetAddress: String,
    val mode: PairConfirmationMode,
    val identityKind: PairIdentityKind,
    val identitySummary: String,
    val secondaryEndpoint: String? = null,
    val additionalEndpoints: List<String> = emptyList(),
    val vpnEndpoints: List<String> = emptyList(),
    val secondaryIdentitySummary: String? = null,
    val tlsEnabled: Boolean = true,
) {
    /**
     * Secondary non-VPN routes shown alongside [targetAddress], deduplicated against
     * [targetAddress] and [vpnEndpoints] so every route is shown once.
     */
    fun secondaryNonVpnEndpoints(): List<String> {
        val vpnSet = vpnEndpoints.toSet()
        val candidates = buildList {
            addAll(additionalEndpoints)
            if (!secondaryEndpoint.isNullOrBlank()) add(secondaryEndpoint)
        }
        return candidates
            .filter { it.isNotBlank() && it != targetAddress && it !in vpnSet }
            .distinct()
    }

    /**
     * VPN endpoints not already displayed as [targetAddress], surfaced explicitly in the
     * confirmation UI so hybrid or multi-VPN payloads never hide dialable endpoints.
     */
    fun visibleAdditionalVpnEndpoints(): List<String> =
        vpnEndpoints
            .filter { it.isNotBlank() && it != targetAddress }
            .distinct()

    /**
     * Complete deduplicated set of endpoints surfaced in the confirmation UI.
     */
    fun allDisplayedEndpoints(): List<String> = buildList {
        if (targetAddress.isNotBlank()) add(targetAddress)
        addAll(secondaryNonVpnEndpoints())
        addAll(visibleAdditionalVpnEndpoints())
    }.distinct()
}

/**
 * Pure-Kotlin strict parser for external `lingerx://pair` and `linger://pair` URIs,
 * mirroring `mobile/internal/discovery/pair_uri.go` and `mobile/internal/deeplink/deeplink.go`.
 * Fails closed on malformed, oversized, injected, or control-character payloads.
 */
object PairUriPreviewParser {
    private const val MAX_URI_LENGTH = 4096
    private const val MAX_QUERY_PARAMS = 32
    private const val MAX_QUERY_KEY_LENGTH = 64
    private const val MAX_QUERY_VALUE_LENGTH = 2048
    private const val MAX_RELAY_DATA_QUERY_VALUE_LENGTH = MAX_URI_LENGTH
    private const val DEFAULT_COMPANION_PORT = 48210
    private val HEX_64_RE = Regex("^[0-9a-fA-F]{64}$")
    private val ID_SEGMENT_RE = Regex("^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$")
    private val RELAY_PAIRING_ROOT_ALLOWED_KEYS = setOf(
        "v",
        "name",
        "host_key",
        "invite",
        "expires_at",
        "relay",
        "relays",
        "lan",
        "vpn",
    )
    private val RELAY_ENDPOINT_ALLOWED_KEYS = setOf(
        "id",
        "url",
        "label",
        "spki_pins",
        "static_public_key",
    )
    private val SUPPORTED_NON_PAIR_HOSTS = setOf(
        "room",
        "rooms",
        "approval",
        "approvals",
        "talk",
        "briefing",
        "widget",
        "helpers",
        "helper",
    )

    fun parse(rawUri: String): PendingPairConfirmation? {
        if (rawUri.isEmpty() || rawUri.toByteArray(StandardCharsets.UTF_8).size > MAX_URI_LENGTH) return null
        if (containsUnsafeChars(rawUri)) return null
        val trimmed = rawUri.trim { it == ' ' }
        if (!hasValidBasicShape(trimmed)) return null

        val schemeSep = trimmed.indexOf("://")
        if (schemeSep <= 0) return null
        val scheme = trimmed.substring(0, schemeSep).lowercase(Locale.ROOT)
        if (scheme != "lingerx" && scheme != "linger") return null

        val afterScheme = trimmed.substring(schemeSep + 3)
        val queryIdx = afterScheme.indexOf('?')
        if (queryIdx < 0) return null

        val authorityAndPath = afterScheme.substring(0, queryIdx)
        if (authorityAndPath.contains('@') || authorityAndPath.contains(':') || authorityAndPath.contains('\\')) return null
        val slashIdx = authorityAndPath.indexOf('/')
        val hostPart = if (slashIdx >= 0) authorityAndPath.substring(0, slashIdx) else authorityAndPath
        val pathPart = if (slashIdx >= 0) authorityAndPath.substring(slashIdx) else ""
        if (!hostPart.equals("pair", ignoreCase = true)) return null
        if (pathPart.isNotEmpty() && pathPart != "/") return null

        val rawQuery = afterScheme.substring(queryIdx + 1)
        val params = parseStrictQuery(rawQuery) ?: return null
        val relayData = params["d"]
        if (relayData != null) {
            if (params.size != 1) return null
            return parseRelayPayload(trimmed, relayData)
        }
        return parseCompanionPayload(trimmed, params)
    }

    /**
     * Checks whether an incoming deep link is structurally acceptable to stash while
     * the app is booting or locked behind biometric authentication.
     */
    fun isAcceptableDeepLink(rawUri: String): Boolean {
        val trimmed = trimGoSpace(rawUri)
        if (!hasValidBasicShape(trimmed)) return false
        val schemeSep = trimmed.indexOf("://")
        if (schemeSep <= 0) return false
        val scheme = trimmed.substring(0, schemeSep).lowercase(Locale.ROOT)
        if (scheme != "lingerx" && scheme != "linger") return false
        val afterScheme = trimmed.substring(schemeSep + 3)
        val authorityAndPath = afterScheme.substringBefore('?')
        if (authorityAndPath.contains('@') || authorityAndPath.contains('\\')) return false
        val authority = authorityAndPath.substringBefore('/').lowercase(Locale.ROOT)
        if (authority.isEmpty() || authority.contains(':')) return false
        if (authority == "pair") {
            return parse(rawUri) != null
        }
        if (authority !in SUPPORTED_NON_PAIR_HOSTS) return false
        val path = authorityAndPath.substringAfter('/', "")
        val lowerPath = path.lowercase(Locale.ROOT)
        if (
            path.split('/').any { it == "." || it == ".." } ||
            lowerPath.contains("%2e") ||
            lowerPath.contains("%2f") ||
            lowerPath.contains("%5c")
        ) {
            return false
        }
        if (authority == "rooms") {
            if (path.isNotEmpty()) return false
            if (trimmed.toByteArray(StandardCharsets.UTF_8).size > MAX_URI_LENGTH) return false
            val rawQuery = afterScheme.substringAfter('?', "")
            return rawQuery.isEmpty() || isValidRoomsQuery(rawQuery)
        }
        if (authority == "room" || authority == "helper") {
            val segments = path.split('/').filter { it.isNotBlank() }
            if (segments.size != 1) return false
        }
        return true
    }

    private fun isValidRoomsQuery(rawQuery: String): Boolean {
        var seenHostId = false
        for (segment in rawQuery.split('&')) {
            if (segment.contains(';')) return false
            if (segment.isEmpty()) continue
            if (seenHostId) return false
            val eqIdx = segment.indexOf('=')
            if (eqIdx <= 0) return false
            val key = decodeStrictQueryComponent(segment.substring(0, eqIdx))?.first ?: return false
            if (key != "host_id") return false
            val (value, valueByteLen) = decodeStrictQueryComponent(segment.substring(eqIdx + 1)) ?: return false
            if (valueByteLen > MAX_QUERY_VALUE_LENGTH || containsUnsafeChars(value)) return false
            if (!ID_SEGMENT_RE.matches(trimGoSpace(value))) return false
            seenHostId = true
        }
        return true
    }

    private fun decodeStrictQueryComponent(raw: String): Pair<String, Int>? {
        val out = ByteArrayOutputStream(raw.length)
        var i = 0
        while (i < raw.length) {
            val ch = raw[i]
            when {
                ch == '+' -> {
                    out.write(' '.code)
                    i++
                }
                ch == '%' -> {
                    if (i + 2 >= raw.length) return null
                    val hi = hexNibble(raw[i + 1])
                    val lo = hexNibble(raw[i + 2])
                    if (hi < 0 || lo < 0) return null
                    out.write((hi shl 4) or lo)
                    i += 3
                }
                ch.code < 0x80 -> {
                    out.write(ch.code)
                    i++
                }
                else -> {
                    if (ch.isLowSurrogate()) return null
                    val chunk = if (ch.isHighSurrogate()) {
                        if (i + 1 >= raw.length || !raw[i + 1].isLowSurrogate()) return null
                        raw.substring(i, i + 2).also { i += 2 }
                    } else {
                        raw.substring(i, i + 1).also { i += 1 }
                    }
                    out.write(chunk.toByteArray(StandardCharsets.UTF_8))
                }
            }
        }
        val bytes = out.toByteArray()
        val decoded = runCatching {
            StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(bytes))
                .toString()
        }.getOrNull() ?: return null
        return decoded to bytes.size
    }

    private fun hexNibble(ch: Char): Int = when (ch) {
        in '0'..'9' -> ch - '0'
        in 'a'..'f' -> ch - 'a' + 10
        in 'A'..'F' -> ch - 'A' + 10
        else -> -1
    }

    internal fun trimGoSpace(raw: String): String = raw.trim(::isGoSpace)

    private fun isGoSpace(ch: Char): Boolean =
        ch == ' ' || ch in '\t'..'\r' || ch == '\u0085' || Character.isSpaceChar(ch)

    internal fun targetsCurrentHost(link: String, host: HostProfileDto?): Boolean {
        val raw = link.substringAfter('?', "")
        if (raw.isEmpty()) return true
        val params = parseStrictQuery(raw) ?: return false
        val target = params["host_id"] ?: return true
        return target.isNotBlank() && host?.matchesNotificationHost(target) == true
    }

    private fun readOptionalJsonString(obj: JsonObject, key: String): Pair<Boolean, String?> {
        val raw = obj[key] ?: return true to null
        if (raw is JsonNull) return true to null
        val prim = raw as? JsonPrimitive ?: return false to null
        if (!prim.isString) return false to null
        return true to prim.content
    }

    private fun readStrictJsonInt(obj: JsonObject, key: String): Int? {
        val raw = obj[key] as? JsonPrimitive ?: return null
        if (raw.isString) return null
        return raw.intOrNull
    }

    private fun isRetiredRelayOrigin(rawUrl: String): Boolean {
        val host = extractUrlHost(rawUrl).trimEnd('.').lowercase(Locale.ROOT)
        return host == "relay.heylinger.com" || host == "120.26.232.218"
    }

    private fun isEligibleAdvertisedRelay(id: String, url: String): Boolean {
        if (url.isEmpty() || id.startsWith("relay_official_")) return false
        if (id == "relay_companion" && !url.lowercase(Locale.ROOT).startsWith("wss://")) return false
        if (isRetiredRelayOrigin(url) && (!id.startsWith("relay_") || id == "relay_companion")) return false
        return true
    }

    /**
     * Strict RFC 8259 raw JSON validator mirroring Go's `validateStrictRelayPairingJSON`.
     * Rejects trailing tokens, exact or case-colliding duplicate keys (including Unicode
     * escapes), unknown or non-canonical keys, and non-conforming nested field types.
     */
    internal fun validateStrictRelayPairingJson(rawJson: String): Boolean =
        StrictRelayPairingJsonScanner(rawJson).validate()

    private class StrictRelayPairingJsonScanner(private val src: String) {
        private var pos: Int = 0

        fun validate(): Boolean {
            if (!parseRootObject()) return false
            skipWs()
            return pos == src.length
        }

        private fun parseRootObject(): Boolean {
            val seen = HashSet<String>(RELAY_PAIRING_ROOT_ALLOWED_KEYS.size)
            val seenFolded = HashSet<String>(RELAY_PAIRING_ROOT_ALLOWED_KEYS.size)
            return parseObject { key ->
                val folded = key.lowercase(Locale.ROOT)
                if (!seen.add(key) || !seenFolded.add(folded)) return@parseObject false
                if (key !in RELAY_PAIRING_ROOT_ALLOWED_KEYS) return@parseObject false
                when (key) {
                    "v" -> parseInteger()
                    "name", "host_key", "invite", "expires_at", "relay" -> parseStringOrNull()
                    "lan", "vpn" -> parseStringArrayOrNull()
                    "relays" -> parseRelayArrayOrNull()
                    else -> false
                }
            }
        }

        private fun parseRelayArrayOrNull(): Boolean {
            skipWs()
            if (consumeNull()) return true
            return parseArray { parseRelayObject() }
        }

        private fun parseRelayObject(): Boolean {
            val seen = HashSet<String>(RELAY_ENDPOINT_ALLOWED_KEYS.size)
            val seenFolded = HashSet<String>(RELAY_ENDPOINT_ALLOWED_KEYS.size)
            return parseObject { key ->
                val folded = key.lowercase(Locale.ROOT)
                if (!seen.add(key) || !seenFolded.add(folded)) return@parseObject false
                if (key !in RELAY_ENDPOINT_ALLOWED_KEYS) return@parseObject false
                when (key) {
                    "id", "url", "label", "static_public_key" -> parseStringOrNull()
                    "spki_pins" -> parseStringArrayOrNull()
                    else -> false
                }
            }
        }

        private fun parseStringOrNull(): Boolean {
            skipWs()
            if (consumeNull()) return true
            return parseString() != null
        }

        private fun parseStringArrayOrNull(): Boolean {
            skipWs()
            if (consumeNull()) return true
            return parseArray { parseString() != null }
        }

        private inline fun parseObject(onEntry: (String) -> Boolean): Boolean {
            skipWs()
            if (!consume('{')) return false
            skipWs()
            if (peek() == '}') {
                pos++
                return true
            }
            while (true) {
                skipWs()
                val key = parseString() ?: return false
                skipWs()
                if (!consume(':')) return false
                skipWs()
                if (!onEntry(key)) return false
                skipWs()
                when (peek()) {
                    ',' -> pos++
                    '}' -> {
                        pos++
                        return true
                    }
                    else -> return false
                }
            }
        }

        private inline fun parseArray(onElement: () -> Boolean): Boolean {
            skipWs()
            if (!consume('[')) return false
            skipWs()
            if (peek() == ']') {
                pos++
                return true
            }
            while (true) {
                skipWs()
                if (!onElement()) return false
                skipWs()
                when (peek()) {
                    ',' -> pos++
                    ']' -> {
                        pos++
                        return true
                    }
                    else -> return false
                }
            }
        }

        private fun parseInteger(): Boolean {
            skipWs()
            if (pos >= src.length) return false
            if (src[pos] == '-') {
                pos++
                if (pos >= src.length) return false
            }
            val first = src[pos]
            if (first == '0') {
                pos++
            } else if (first in '1'..'9') {
                pos++
                while (pos < src.length && src[pos] in '0'..'9') {
                    pos++
                }
            } else {
                return false
            }
            if (pos < src.length && (src[pos] == '.' || src[pos] == 'e' || src[pos] == 'E')) {
                return false
            }
            return true
        }

        private fun parseString(): String? {
            skipWs()
            if (!consume('"')) return null
            val out = StringBuilder()
            while (pos < src.length) {
                val ch = src[pos++]
                when {
                    ch == '"' -> return out.toString()
                    ch.code < 0x20 -> return null
                    ch == '\\' -> {
                        if (pos >= src.length) return null
                        when (src[pos++]) {
                            '"' -> out.append('"')
                            '\\' -> out.append('\\')
                            '/' -> out.append('/')
                            'b' -> out.append('\b')
                            'f' -> out.append('\u000C')
                            'n' -> out.append('\n')
                            'r' -> out.append('\r')
                            't' -> out.append('\t')
                            'u' -> {
                                val unit = parseHex4() ?: return null
                                if (unit in 0xD800..0xDBFF) {
                                    if (pos + 1 >= src.length || src[pos] != '\\' || src[pos + 1] != 'u') {
                                        return null
                                    }
                                    pos += 2
                                    val low = parseHex4() ?: return null
                                    if (low !in 0xDC00..0xDFFF) return null
                                    out.append(unit.toChar())
                                    out.append(low.toChar())
                                } else if (unit in 0xDC00..0xDFFF) {
                                    return null
                                } else {
                                    out.append(unit.toChar())
                                }
                            }
                            else -> return null
                        }
                    }
                    ch.isHighSurrogate() -> {
                        if (pos >= src.length || !src[pos].isLowSurrogate()) return null
                        out.append(ch)
                        out.append(src[pos++])
                    }
                    ch.isLowSurrogate() -> return null
                    else -> out.append(ch)
                }
            }
            return null
        }

        private fun parseHex4(): Int? {
            if (pos + 4 > src.length) return null
            var value = 0
            for (i in 0 until 4) {
                val nibble = hexNibble(src[pos++])
                if (nibble < 0) return null
                value = (value shl 4) or nibble
            }
            return value
        }

        private fun consumeNull(): Boolean {
            if (src.startsWith("null", pos)) {
                pos += 4
                return true
            }
            return false
        }

        private fun consume(expected: Char): Boolean {
            if (pos < src.length && src[pos] == expected) {
                pos++
                return true
            }
            return false
        }

        private fun peek(): Char? = if (pos < src.length) src[pos] else null

        private fun skipWs() {
            while (pos < src.length) {
                when (src[pos]) {
                    ' ', '\t', '\n', '\r' -> pos++
                    else -> return
                }
            }
        }
    }

    private fun parseRelayPayload(rawUri: String, encoded: String): PendingPairConfirmation? {
        if (encoded.isBlank()) return null
        val decodedBytes = decodeBase64Url(encoded) ?: return null
        val jsonText = runCatching {
            StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(decodedBytes))
                .toString()
        }.getOrNull() ?: return null
        if (!validateStrictRelayPairingJson(jsonText)) return null
        val obj = runCatching { CoreBridgeJson.parseToJsonElement(jsonText) as? JsonObject }.getOrNull()
            ?: return null

        val version = readStrictJsonInt(obj, "v") ?: return null
        if (version != 1) return null

        val (hostKeyOk, hostKeyRaw) = readOptionalJsonString(obj, "host_key")
        if (!hostKeyOk) return null
        val hostKeyStr = hostKeyRaw.orEmpty()
        if (containsUnsafeChars(hostKeyStr)) return null
        val rawHostKey = trimGoSpace(hostKeyStr)
        val hostKeyBytes = decode32ByteKey(rawHostKey) ?: return null

        val (inviteOk, inviteRaw) = readOptionalJsonString(obj, "invite")
        if (!inviteOk) return null
        val inviteStr = inviteRaw.orEmpty()
        if (containsUnsafeChars(inviteStr)) return null
        val invite = trimGoSpace(inviteStr)
        if (!isSafeToken(invite)) return null

        val (nameOk, nameRaw) = readOptionalJsonString(obj, "name")
        if (!nameOk) return null
        val nameStr = nameRaw.orEmpty()
        if (containsUnsafeChars(nameStr)) return null
        val rawName = trimGoSpace(nameStr)

        val (expiresOk, expiresRaw) = readOptionalJsonString(obj, "expires_at")
        if (!expiresOk || containsUnsafeChars(expiresRaw.orEmpty())) return null

        val (singleRelayOk, singleRelayRaw) = readOptionalJsonString(obj, "relay")
        if (!singleRelayOk) return null
        val singleRelayStr = singleRelayRaw.orEmpty()
        if (containsUnsafeChars(singleRelayStr)) return null
        val singleRelay = trimGoSpace(singleRelayStr).trimEnd('/')
        if (singleRelay.isNotEmpty() && !isValidEndpointUrl(singleRelay)) return null

        val rawRelays = obj["relays"]
        if (rawRelays != null && rawRelays !is JsonNull && rawRelays !is JsonArray) return null
        val relayUrls = mutableListOf<String>()
        if (rawRelays is JsonArray) {
            val seenPinSetsByKey = HashMap<String, List<String>>()
            val seenStaticKeysByKey = HashMap<String, String>()
            for (item in rawRelays) {
                if (item is JsonNull) return null
                val entry = item as? JsonObject ?: return null
                val (idOk, idRaw) = readOptionalJsonString(entry, "id")
                val (labelOk, labelRaw) = readOptionalJsonString(entry, "label")
                val (urlOk, urlRaw) = readOptionalJsonString(entry, "url")
                val (staticKeyOk, staticKeyRaw) = readOptionalJsonString(entry, "static_public_key")
                if (!idOk || !labelOk || !urlOk || !staticKeyOk) return null

                val idStr = idRaw.orEmpty()
                val labelStr = labelRaw.orEmpty()
                val urlStr = urlRaw.orEmpty()
                val staticKeyStr = staticKeyRaw.orEmpty()
                if (
                    containsUnsafeChars(idStr) ||
                    containsUnsafeChars(labelStr) ||
                    containsUnsafeChars(urlStr) ||
                    containsUnsafeChars(staticKeyStr)
                ) {
                    return null
                }

                val rawPins = entry["spki_pins"]
                if (rawPins != null && rawPins !is JsonNull && rawPins !is JsonArray) return null
                val canonicalPins = mutableListOf<String>()
                if (rawPins is JsonArray) {
                    for (pinItem in rawPins) {
                        val pinPrim = pinItem as? JsonPrimitive ?: return null
                        if (!pinPrim.isString) return null
                        val pinStr = pinPrim.content
                        if (containsUnsafeChars(pinStr)) return null
                        val digest = parseSpkiPin(pinStr) ?: return null
                        canonicalPins += Base64.getUrlEncoder().withoutPadding().encodeToString(digest)
                    }
                }
                val hasPins = canonicalPins.isNotEmpty()

                val id = trimGoSpace(idStr)
                val url = trimGoSpace(urlStr).trimEnd('/')
                val staticKey = trimGoSpace(staticKeyStr)
                if (url.isEmpty()) {
                    if (hasPins || staticKey.isNotEmpty()) return null
                    continue
                }
                if (!isValidEndpointUrl(url)) return null
                val canonEndpointKey = normalizeRelayEndpointKey(url) ?: return null
                if (hasPins) {
                    val lower = url.lowercase(Locale.ROOT)
                    if (!lower.startsWith("wss://") && !lower.startsWith("https://")) return null
                    val canonPinSet = canonicalPins.distinct().sorted()
                    val existingPins = seenPinSetsByKey[canonEndpointKey]
                    if (existingPins != null) {
                        if (existingPins != canonPinSet) return null
                    } else {
                        seenPinSetsByKey[canonEndpointKey] = canonPinSet
                    }
                }
                if (staticKey.isNotEmpty()) {
                    val decodedKey = decode32ByteKey(staticKey) ?: return null
                    val canonStaticKey = Base64.getUrlEncoder().withoutPadding().encodeToString(decodedKey)
                    val existingKey = seenStaticKeysByKey[canonEndpointKey]
                    if (existingKey != null) {
                        if (existingKey != canonStaticKey) return null
                    } else {
                        seenStaticKeysByKey[canonEndpointKey] = canonStaticKey
                    }
                }
                if (isEligibleAdvertisedRelay(id, url) && url !in relayUrls) {
                    relayUrls += url
                }
            }
        } else if (singleRelay.isNotEmpty() && isEligibleAdvertisedRelay("", singleRelay)) {
            relayUrls += singleRelay
        }

        val rawLan = obj["lan"]
        if (rawLan != null && rawLan !is JsonNull && rawLan !is JsonArray) return null
        val lanUrls = mutableListOf<String>()
        (rawLan as? JsonArray)?.forEach { item ->
            if (item is JsonNull) return null
            val prim = item as? JsonPrimitive ?: return null
            if (!prim.isString) return null
            if (containsUnsafeChars(prim.content)) return null
            val url = trimGoSpace(prim.content).trimEnd('/')
            if (url.isNotEmpty()) {
                if (!isValidEndpointUrl(url)) return null
                if (url !in lanUrls) lanUrls += url
            }
        }

        val rawVpn = obj["vpn"]
        if (rawVpn != null && rawVpn !is JsonNull && rawVpn !is JsonArray) return null
        val vpnUrls = mutableListOf<String>()
        (rawVpn as? JsonArray)?.forEach { item ->
            if (item is JsonNull) return null
            val prim = item as? JsonPrimitive ?: return null
            if (!prim.isString) return null
            if (containsUnsafeChars(prim.content)) return null
            val url = trimGoSpace(prim.content).trimEnd('/')
            if (url.isNotEmpty()) {
                if (!isValidEndpointUrl(url)) return null
                if (url !in vpnUrls) vpnUrls += url
            }
        }

        if (relayUrls.isEmpty() && lanUrls.isEmpty() && vpnUrls.isEmpty()) return null

        val hostName = truncateUtf8Bytes(rawName.ifEmpty { "Desktop" }, 128)
        val keyShortCode = formatGroupedHex(sha256(hostKeyBytes))

        val mode: PairConfirmationMode
        val targetAddress: String
        val additionalEndpoints: List<String>
        when {
            relayUrls.isNotEmpty() -> {
                mode = PairConfirmationMode.RELAY
                targetAddress = relayUrls.first()
                additionalEndpoints = (lanUrls + vpnUrls + relayUrls.drop(1))
                    .filter { it != targetAddress }
                    .distinct()
            }
            lanUrls.isNotEmpty() -> {
                targetAddress = lanUrls.first()
                val lanHost = extractUrlHost(targetAddress)
                mode = if (isTailscaleHost(lanHost)) PairConfirmationMode.TAILSCALE else PairConfirmationMode.LAN
                additionalEndpoints = (lanUrls.drop(1) + vpnUrls)
                    .filter { it != targetAddress }
                    .distinct()
            }
            else -> {
                targetAddress = vpnUrls.first()
                val vpnHost = extractUrlHost(targetAddress)
                mode = if (isTailscaleHost(vpnHost)) PairConfirmationMode.TAILSCALE else PairConfirmationMode.VPN
                additionalEndpoints = vpnUrls.drop(1)
                    .filter { it != targetAddress }
                    .distinct()
            }
        }
        val secondaryEndpoint = additionalEndpoints.firstOrNull()

        return PendingPairConfirmation(
            rawUri = rawUri,
            isRelayUri = true,
            hostName = hostName,
            targetAddress = targetAddress,
            mode = mode,
            identityKind = PairIdentityKind.RELAY_HOST_KEY,
            identitySummary = keyShortCode,
            secondaryEndpoint = secondaryEndpoint,
            additionalEndpoints = additionalEndpoints,
            vpnEndpoints = vpnUrls,
            tlsEnabled = true,
        )
    }

    private fun parseCompanionPayload(
        rawUri: String,
        params: Map<String, String>,
    ): PendingPairConfirmation? {
        if (trimGoSpace(params["v"].orEmpty()) != "1") return null

        val host = trimGoSpace(params["host"].orEmpty())
        if (!isValidHost(host)) return null

        val portStr = trimGoSpace(params["port"].orEmpty())
        val port = if (portStr.isEmpty()) {
            DEFAULT_COMPANION_PORT
        } else {
            parseStrictPort(portStr) ?: return null
        }

        val tlsEnabled = when (trimGoSpace(params["tls"].orEmpty())) {
            "1", "true" -> true
            "0", "false" -> false
            else -> return null
        }

        val code = trimGoSpace(params["code"].orEmpty())
        if (!isSafeToken(code)) return null

        val fpRaw = trimGoSpace(params["fp"].orEmpty())
        val fpShort = if (fpRaw.isNotEmpty()) {
            val digest = decodeSpkiFingerprint(fpRaw) ?: return null
            formatGroupedHex(digest)
        } else {
            if (tlsEnabled) return null
            null
        }

        val tsHost = trimGoSpace(params["ts"].orEmpty())
        if (tsHost.isNotEmpty() && !isValidHost(tsHost)) return null

        val relayUrl = trimGoSpace(params["relay"].orEmpty()).trimEnd('/')
        if (relayUrl.isNotEmpty() && !isValidEndpointUrl(relayUrl)) return null

        val hostKeyRaw = trimGoSpace(params["host_key"].orEmpty())
        val keyShort = if (hostKeyRaw.isNotEmpty()) {
            val keyBytes = decode32ByteKey(hostKeyRaw) ?: return null
            formatGroupedHex(sha256(keyBytes))
        } else {
            null
        }

        val name = truncateUtf8Bytes(trimGoSpace(params["name"].orEmpty()).ifEmpty { host }, 128)
        val scheme = if (tlsEnabled) "https" else "http"
        val targetAddress = "$scheme://${formatHostPort(host, port)}"
        val additionalEndpoints = buildList {
            if (tsHost.isNotEmpty()) add("$scheme://${formatHostPort(tsHost, port)}")
            if (relayUrl.isNotEmpty()) add(relayUrl)
        }.filter { it != targetAddress }.distinct()
        val secondaryEndpoint = additionalEndpoints.firstOrNull()
        val mode = when {
            isTailscaleHost(host) -> PairConfirmationMode.TAILSCALE
            isPrivateOrLanHost(host) -> PairConfirmationMode.LAN
            else -> PairConfirmationMode.DIRECT
        }
        val (identityKind, identitySummary) = when {
            fpShort != null -> PairIdentityKind.TLS_FINGERPRINT to fpShort
            keyShort != null -> PairIdentityKind.RELAY_HOST_KEY to keyShort
            else -> PairIdentityKind.NONE to ""
        }
        val secondaryIdentity = if (fpShort != null) keyShort else null

        return PendingPairConfirmation(
            rawUri = rawUri,
            isRelayUri = false,
            hostName = name,
            targetAddress = targetAddress,
            mode = mode,
            identityKind = identityKind,
            identitySummary = identitySummary,
            secondaryEndpoint = secondaryEndpoint,
            additionalEndpoints = additionalEndpoints,
            secondaryIdentitySummary = secondaryIdentity,
            tlsEnabled = tlsEnabled,
        )
    }

    private fun hasValidBasicShape(raw: String): Boolean {
        if (raw.isEmpty() || raw.toByteArray(StandardCharsets.UTF_8).size > MAX_URI_LENGTH) return false
        if (raw.contains('#')) return false
        if (containsUnsafeChars(raw)) return false
        return true
    }

    private fun parseStrictQuery(rawQuery: String): Map<String, String>? {
        if (rawQuery.isEmpty()) return null
        val parts = rawQuery.split('&')
        if (parts.isEmpty() || parts.size > MAX_QUERY_PARAMS) return null
        val out = LinkedHashMap<String, String>(parts.size)
        val seenLower = HashSet<String>(parts.size)
        for (part in parts) {
            if (part.isEmpty() || part.contains(';')) return null
            val eqIdx = part.indexOf('=')
            val rawKey = if (eqIdx >= 0) part.substring(0, eqIdx) else part
            val rawVal = if (eqIdx >= 0) part.substring(eqIdx + 1) else ""
            val (key, keyByteLen) = decodeStrictQueryComponent(rawKey) ?: return null
            val (value, valueByteLen) = decodeStrictQueryComponent(rawVal) ?: return null
            val maxValueLen = if (key == "d") MAX_RELAY_DATA_QUERY_VALUE_LENGTH else MAX_QUERY_VALUE_LENGTH
            if (key.isEmpty() || keyByteLen > MAX_QUERY_KEY_LENGTH || valueByteLen > maxValueLen) {
                return null
            }
            if (containsUnsafeChars(key) || containsUnsafeChars(value)) return null
            val lowerKey = key.lowercase(Locale.ROOT)
            if (!seenLower.add(lowerKey)) return null
            out[key] = value
        }
        return out
    }

    private fun isBase64UrlChar(ch: Char): Boolean =
        ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '-' || ch == '_'

    private fun isStdBase64Char(ch: Char): Boolean =
        ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '+' || ch == '/'

    private fun decodeBase64Url(raw: String): ByteArray? {
        if (raw.isEmpty()) return null
        var padIdx = -1
        for (i in raw.indices) {
            val ch = raw[i]
            when {
                isBase64UrlChar(ch) -> if (padIdx >= 0) return null
                ch == '=' -> if (padIdx < 0) padIdx = i
                else -> return null
            }
        }
        if (padIdx >= 0) {
            if (raw.length % 4 != 0) return null
            val padCount = raw.length - padIdx
            if (padCount !in 1..2) return null
        } else if (raw.length % 4 == 1) {
            return null
        }
        return runCatching { Base64.getUrlDecoder().decode(raw) }.getOrNull()
    }

    private fun decodeSpkiFingerprint(fp: String): ByteArray? {
        if (fp.length != 43 || fp.contains('=')) return null
        val bytes = decodeBase64Url(fp) ?: return null
        return bytes.takeIf { it.size == 32 }
    }

    private fun stripSpkiPinPrefix(trimmed: String): String {
        if (trimmed.startsWith("sha256//")) {
            val rest = trimmed.removePrefix("sha256//")
            return if (rest.length == 43 && rest.endsWith('=')) "/$rest" else rest
        }
        if (trimmed.startsWith("sha256/")) return trimmed.removePrefix("sha256/")
        if (trimmed.startsWith("sha256:")) return trimmed.removePrefix("sha256:")
        return trimmed
    }

    private fun parseSpkiPin(raw: String): ByteArray? {
        if (containsUnsafeChars(raw)) return null
        val trimmed = stripSpkiPinPrefix(trimGoSpace(raw))
        if (trimmed.isEmpty()) return null
        val digest = when (trimmed.length) {
            43 -> {
                if (!trimmed.all(::isBase64UrlChar)) return null
                runCatching { Base64.getUrlDecoder().decode(trimmed) }.getOrNull()
            }
            44 -> {
                if (trimmed[43] != '=' || !trimmed.substring(0, 43).all(::isStdBase64Char)) return null
                runCatching { Base64.getDecoder().decode(trimmed) }.getOrNull()
            }
            64 -> {
                if (!HEX_64_RE.matches(trimmed)) return null
                ByteArray(32) { idx ->
                    trimmed.substring(idx * 2, idx * 2 + 2).toInt(16).toByte()
                }
            }
            else -> return null
        } ?: return null
        return digest.takeIf { it.size == 32 }
    }

    internal fun decode32ByteKey(raw: String): ByteArray? {
        if (raw.isEmpty() || containsUnsafeChars(raw)) return null
        if (raw.length == 64 && HEX_64_RE.matches(raw)) {
            return ByteArray(32) { idx ->
                raw.substring(idx * 2, idx * 2 + 2).toInt(16).toByte()
            }
        }
        val bytes = when (raw.length) {
            43 -> when {
                raw.all(::isBase64UrlChar) -> runCatching { Base64.getUrlDecoder().decode(raw) }.getOrNull()
                raw.all(::isStdBase64Char) -> runCatching { Base64.getDecoder().decode(raw) }.getOrNull()
                else -> null
            }
            44 -> if (raw[43] == '=') {
                val body = raw.substring(0, 43)
                when {
                    body.all(::isBase64UrlChar) -> runCatching { Base64.getUrlDecoder().decode(raw) }.getOrNull()
                    body.all(::isStdBase64Char) -> runCatching { Base64.getDecoder().decode(raw) }.getOrNull()
                    else -> null
                }
            } else {
                null
            }
            else -> null
        }
        return bytes?.takeIf { it.size == 32 }
    }

    private fun sha256(bytes: ByteArray): ByteArray =
        MessageDigest.getInstance("SHA-256").digest(bytes)

    private fun formatGroupedHex(bytes: ByteArray): String {
        val hex = buildString(16) {
            for (i in 0 until minOf(8, bytes.size)) {
                val v = bytes[i].toInt() and 0xFF
                append(HEX_CHARS[v ushr 4])
                append(HEX_CHARS[v and 0x0F])
            }
        }
        return if (hex.length == 16) {
            "${hex.substring(0, 4)}-${hex.substring(4, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}"
        } else {
            hex
        }
    }

    private fun isSafeToken(token: String): Boolean =
        token.isNotEmpty() && token.length <= 256 && token.all { it.code in 0x21..0x7E }

    private fun parseStrictPort(portPart: String): Int? {
        if (portPart.isEmpty() || !portPart.all { it in '0'..'9' }) return null
        val trimmed = portPart.trimStart('0')
        if (trimmed.isEmpty() || trimmed.length > 5) return null
        val port = trimmed.toIntOrNull() ?: return null
        return port.takeIf { it in 1..65535 }
    }

    private fun parseIpv6(raw: String): IntArray? {
        if (raw.isEmpty() || raw.length > 253 || !raw.contains(':')) return null
        for (ch in raw) {
            if (ch !in '0'..'9' && ch !in 'a'..'f' && ch !in 'A'..'F' && ch != ':' && ch != '.') {
                return null
            }
        }
        val doubleColonIdx = raw.indexOf("::")
        if (doubleColonIdx >= 0 && raw.indexOf("::", doubleColonIdx + 2) >= 0) return null
        val leftPart = if (doubleColonIdx >= 0) raw.substring(0, doubleColonIdx) else raw
        val rightPart = if (doubleColonIdx >= 0) raw.substring(doubleColonIdx + 2) else null

        if (leftPart.startsWith(':') || leftPart.endsWith(':')) return null
        if (rightPart != null && (rightPart.startsWith(':') || rightPart.endsWith(':'))) return null

        fun parseSegmentGroups(segment: String, allowIpv4Tail: Boolean): List<Int>? {
            if (segment.isEmpty()) return emptyList()
            val tokens = segment.split(':')
            val groups = ArrayList<Int>(tokens.size + 1)
            for (i in tokens.indices) {
                val tok = tokens[i]
                if (tok.isEmpty()) return null
                if (tok.contains('.')) {
                    if (!allowIpv4Tail || i != tokens.lastIndex) return null
                    val octets = parseIpv4(tok) ?: return null
                    groups += (octets[0] shl 8) or octets[1]
                    groups += (octets[2] shl 8) or octets[3]
                } else {
                    if (tok.length > 4) return null
                    var v = 0
                    for (ch in tok) {
                        val n = hexNibble(ch)
                        if (n < 0) return null
                        v = (v shl 4) or n
                    }
                    groups += v
                }
            }
            return groups
        }

        val leftGroups = parseSegmentGroups(leftPart, allowIpv4Tail = rightPart == null) ?: return null
        val rightGroups = if (rightPart != null) {
            parseSegmentGroups(rightPart, allowIpv4Tail = true) ?: return null
        } else {
            emptyList()
        }

        val out = IntArray(8)
        if (rightPart == null) {
            if (leftGroups.size != 8) return null
            for (i in 0 until 8) out[i] = leftGroups[i]
        } else {
            val missing = 8 - leftGroups.size - rightGroups.size
            if (missing < 1) return null
            for (i in leftGroups.indices) out[i] = leftGroups[i]
            val rightStart = leftGroups.size + missing
            for (i in rightGroups.indices) out[rightStart + i] = rightGroups[i]
        }
        return out
    }

    private fun canonicalizeIpv6(hextets: IntArray): String {
        if (
            hextets[0] == 0 && hextets[1] == 0 && hextets[2] == 0 &&
            hextets[3] == 0 && hextets[4] == 0 && hextets[5] == 0xFFFF
        ) {
            val a = hextets[6] ushr 8
            val b = hextets[6] and 0xFF
            val c = hextets[7] ushr 8
            val d = hextets[7] and 0xFF
            return "::ffff:$a.$b.$c.$d"
        }
        var bestStart = -1
        var bestLen = 1
        var i = 0
        while (i < 8) {
            if (hextets[i] == 0) {
                val start = i
                while (i < 8 && hextets[i] == 0) i++
                val len = i - start
                if (len > bestLen) {
                    bestStart = start
                    bestLen = len
                }
            } else {
                i++
            }
        }
        val sb = StringBuilder()
        var idx = 0
        while (idx < 8) {
            if (idx == bestStart) {
                sb.append("::")
                idx += bestLen
            } else {
                if (sb.isNotEmpty() && sb[sb.length - 1] != ':') sb.append(':')
                sb.append(Integer.toHexString(hextets[idx]))
                idx++
            }
        }
        return sb.toString()
    }

    private fun isValidNonIpv6Host(host: String): Boolean {
        if (host.isEmpty() || host.length > 253 || containsUnsafeChars(host)) return false
        for (ch in host) {
            if (ch <= ' ' || ch == '/' || ch == '\\' || ch == '@' || ch == '?' || ch == '#' || ch == ':' || ch == '[' || ch == ']') {
                return false
            }
        }
        if (parseIpv4(host) != null) return true
        val trimmedDot = host.removeSuffix(".")
        if (trimmedDot.isEmpty()) return false
        val labels = trimmedDot.split('.')
        return labels.all { label ->
            label.isNotEmpty() &&
                label.length <= 63 &&
                label.first() != '-' &&
                label.last() != '-' &&
                label.all { it in 'a'..'z' || it in 'A'..'Z' || it in '0'..'9' || it == '-' }
        }
    }

    private fun isValidHost(host: String): Boolean {
        if (host.isEmpty() || host.length > 253 || containsUnsafeChars(host)) return false
        for (ch in host) {
            if (ch <= ' ' || ch == '/' || ch == '\\' || ch == '@' || ch == '?' || ch == '#' || ch == '[' || ch == ']') {
                return false
            }
        }
        if (host.contains(':')) {
            return parseIpv6(host) != null
        }
        return isValidNonIpv6Host(host)
    }

    private data class EndpointUrlParts(
        val scheme: String,
        val canonicalHost: String,
        val isIpv6: Boolean,
        val port: Int?,
    )

    private fun truncateUtf8Bytes(s: String, maxBytes: Int): String {
        if (maxBytes <= 0 || s.isEmpty()) return ""
        var totalBytes = 0
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            val charCount = Character.charCount(cp)
            val utf8Len = when {
                cp <= 0x7F -> 1
                cp <= 0x7FF -> 2
                cp <= 0xFFFF -> 3
                else -> 4
            }
            if (totalBytes + utf8Len > maxBytes) break
            totalBytes += utf8Len
            i += charCount
        }
        return s.substring(0, i)
    }

    private fun hasDisallowedEndpointPathQueryChars(s: String): Boolean {
        for (ch in s) {
            when (ch) {
                ' ', '"', '#', '<', '>', '[', '\\', ']', '^', '`', '{', '|', '}' -> return true
            }
        }
        return false
    }

    private fun hasValidPercentEscapes(s: String): Boolean {
        var i = 0
        while (i < s.length) {
            if (s[i] == '%') {
                if (i + 2 >= s.length || hexNibble(s[i + 1]) < 0 || hexNibble(s[i + 2]) < 0) {
                    return false
                }
                i += 3
            } else {
                i++
            }
        }
        return true
    }

    private fun parseEndpointUrlParts(raw: String): EndpointUrlParts? {
        if (raw.isEmpty() || containsUnsafeChars(raw)) return null
        if (raw.contains(' ') || raw.contains('\\') || raw.contains('#')) return null
        val schemeSep = raw.indexOf("://")
        if (schemeSep <= 0) return null
        val scheme = raw.substring(0, schemeSep).lowercase(Locale.ROOT)
        if (scheme !in setOf("ws", "wss", "http", "https")) return null

        val afterScheme = raw.substring(schemeSep + 3)
        val pathStart = afterScheme.indexOfAny(charArrayOf('/', '?'))
        val authority = if (pathStart >= 0) afterScheme.substring(0, pathStart) else afterScheme
        val pathAndQuery = if (pathStart >= 0) afterScheme.substring(pathStart) else ""
        if (authority.isEmpty() || authority.contains('@')) return null

        val canonicalHost: String
        val isIpv6: Boolean
        val afterHost: String
        if (authority.startsWith('[')) {
            val closeBracket = authority.indexOf(']')
            if (closeBracket < 0) return null
            val inner = authority.substring(1, closeBracket)
            val hextets = parseIpv6(inner) ?: return null
            canonicalHost = canonicalizeIpv6(hextets)
            isIpv6 = true
            afterHost = authority.substring(closeBracket + 1)
        } else {
            val colonIdx = authority.indexOf(':')
            val hostPart = if (colonIdx >= 0) authority.substring(0, colonIdx) else authority
            afterHost = if (colonIdx >= 0) authority.substring(colonIdx) else ""
            if (!isValidNonIpv6Host(hostPart)) return null
            val lowerHost = hostPart.lowercase(Locale.ROOT)
            canonicalHost = if (lowerHost.endsWith('.') && !lowerHost.endsWith("..")) {
                val candidate = lowerHost.dropLast(1)
                if (candidate.isEmpty()) return null
                if (parseIpv4(candidate) == null) candidate else lowerHost
            } else {
                lowerHost
            }
            isIpv6 = false
        }

        val port: Int? = if (afterHost.isEmpty()) {
            null
        } else {
            if (!afterHost.startsWith(':')) return null
            parseStrictPort(afterHost.substring(1)) ?: return null
        }

        if (pathAndQuery.isNotEmpty()) {
            if (hasDisallowedEndpointPathQueryChars(pathAndQuery) || !hasValidPercentEscapes(pathAndQuery)) {
                return null
            }
        }
        val uri = runCatching { URI(raw) }.getOrNull() ?: return null
        if (uri.userInfo != null || uri.rawFragment != null) return null
        return EndpointUrlParts(scheme = scheme, canonicalHost = canonicalHost, isIpv6 = isIpv6, port = port)
    }

    private fun isValidEndpointUrl(raw: String): Boolean = parseEndpointUrlParts(raw) != null

    private fun normalizeRelayEndpointKey(raw: String): String? {
        val parts = parseEndpointUrlParts(raw) ?: return null
        val normScheme = when (parts.scheme) {
            "https" -> "wss"
            "http" -> "ws"
            else -> parts.scheme
        }
        val effectivePort = when {
            normScheme == "wss" && parts.port == 443 -> null
            normScheme == "ws" && parts.port == 80 -> null
            else -> parts.port
        }
        val hostPart = if (parts.isIpv6) "[${parts.canonicalHost}]" else parts.canonicalHost
        val hostPort = if (effectivePort != null) "$hostPart:$effectivePort" else hostPart
        return "$normScheme://$hostPort"
    }

    private fun extractUrlHost(raw: String): String =
        parseEndpointUrlParts(raw)?.canonicalHost ?: runCatching { URI(raw).host?.trim().orEmpty() }.getOrDefault("")

    private fun formatHostPort(host: String, port: Int): String {
        val clean = host.trim()
        val formattedHost = if (clean.contains(':') && !clean.startsWith('[')) "[$clean]" else clean
        return "$formattedHost:$port"
    }

    private fun isTailscaleHost(rawHost: String): Boolean {
        val host = rawHost.trim().trim('[', ']').lowercase(Locale.ROOT)
        if (host.endsWith(".ts.net") || host.startsWith("fd7a:115c:a1e0:")) return true
        val octets = parseIpv4(host) ?: return false
        return octets[0] == 100 && octets[1] in 64..127
    }

    private fun isPrivateOrLanHost(rawHost: String): Boolean {
        val host = rawHost.trim().trim('[', ']').lowercase(Locale.ROOT)
        if (host == "localhost" || host == "::1" || host.endsWith(".local") || host.startsWith("fe80:")) {
            return true
        }
        val octets = parseIpv4(host) ?: return false
        return octets[0] == 10 ||
            octets[0] == 127 ||
            (octets[0] == 172 && octets[1] in 16..31) ||
            (octets[0] == 192 && octets[1] == 168) ||
            (octets[0] == 169 && octets[1] == 254)
    }

    private fun parseIpv4(host: String): IntArray? {
        val parts = host.split('.')
        if (parts.size != 4) return null
        val out = IntArray(4)
        for (i in 0 until 4) {
            val part = parts[i]
            if (part.isEmpty() || part.length > 3 || (part.length > 1 && part[0] == '0')) return null
            if (!part.all { it in '0'..'9' }) return null
            val n = part.toIntOrNull() ?: return null
            if (n !in 0..255) return null
            out[i] = n
        }
        return out
    }

    private fun containsUnsafeChars(s: String): Boolean {
        for (ch in s) {
            val code = ch.code
            if (
                code < 0x20 ||
                code in 0x7F..0x9F ||
                ch == '\u2028' ||
                ch == '\u2029' ||
                ch == '\uFEFF' ||
                ch == '\u200E' ||
                ch == '\u200F' ||
                ch == '\u061C' ||
                ch in '\u202A'..'\u202E' ||
                ch in '\u2066'..'\u2069'
            ) {
                return true
            }
        }
        return false
    }

    private const val HEX_CHARS = "0123456789ABCDEF"
}

/**
 * Security gate for external deep links (`lingerx://` and `linger://`).
 *
 * Enforces two invariants:
 * 1. Biometric lock hard gate: while `core.biometricLocked` is true (or before the native
 *    core finishes booting), incoming external deep links are stashed and never executed or
 *    paired until authentication unlocks the app.
 * 2. Explicit user confirmation for external `pair` links: `lingerx://pair?...` intents
 *    never silently call `pairWithUri`; they populate [LingerUiState.pendingPairConfirmation]
 *    and only pair after [confirmPendingPair] is invoked explicitly.
 */
class DeepLinkSecurityController(
    private val scope: CoroutineScope,
    private val currentState: () -> LingerUiState,
    private val updateState: ((LingerUiState) -> LingerUiState) -> Unit,
    private val dispatch: (String, JsonElement?) -> ActionResponseDto,
    private val refreshScopes: (List<String>) -> Unit,
    private val onRouteDeepLink: (String) -> Unit,
    private val onConfirmPairUri: (uri: String, isRelay: Boolean) -> Unit,
    private val onBannerError: (String) -> Unit,
    private val strings: (Int) -> String,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
    private val mainDispatcher: CoroutineDispatcher = Dispatchers.Main,
    private val onPairSettled: () -> Unit = {},
) {
    private data class Pending(val uri: String, val host: HostProfileDto?)
    private val pending = java.util.concurrent.atomic.AtomicReference<Pending?>()
    private val generation = java.util.concurrent.atomic.AtomicLong()
    private val dispatching = AtomicBoolean(false)

    // Go publishes before openUrl returns. Keep a receipt until consume
    // succeeds, even if the visit ended or a lock prevented acknowledgement.
    // Only the pair slot is exclusive. Pocket and approvals share the other.
    private class NativeSlot(val link: String, val pair: Boolean)
    @Volatile private var outstanding: NativeSlot? = null

    internal val pendingDeepLink: String?
        get() = pending.get()?.uri

    // While a saved host is idle, only a pair link can be dispatched.
    // Do not race its preview (including native consumption) with auto-connect.
    internal fun holdsStartup(state: LingerUiState): Boolean =
        state.pendingPairConfirmation != null || state.core.pendingPairUri.isNotBlank() ||
            pendingDeepLink?.let { DeepLinkRoutes.resolve(it) is DeepLinkDestination.Pair } == true ||
            dispatching.get() || outstanding != null

    // Go also emits /more/connect on first setup and on every pair link.
    // A delayed event has no request id. It must not move an existing visit.
    internal fun connectionDestination(state: LingerUiState): LingerUiState =
        if (state.core.biometricLocked || state.core.suspended || state.restricted || state.core.demoMode ||
            state.core.activeHost != null || state.settingsScope.activeHost != null ||
            state.settingsScope.hosts.isNotEmpty() || holdsStartup(state)) state
        else state.copy(route = AppRoute.Connect)

    internal fun revoke(clearQueued: Boolean = true) {
        generation.incrementAndGet()
        if (clearQueued) pending.set(null)
        cancelPendingPair()
    }

    private fun defer(link: String, state: LingerUiState) {
        if (!state.restricted && PairUriPreviewParser.isAcceptableDeepLink(link)) {
            pending.set(Pending(link, state.core.activeHost ?: state.settingsScope.activeHost))
        }
    }

    private fun available(state: LingerUiState) = state.nativeCoreActive &&
        !state.restricted && !state.busy && !state.core.biometricLocked && !state.core.suspended

    private fun ready(state: LingerUiState, link: String) = available(state) &&
        (DeepLinkRoutes.resolve(link) is DeepLinkDestination.Pair || state.canUseBotOperations())

    private fun current(ticket: Long, origin: LingerUiState, link: String): Boolean {
        val now = currentState()
        return ticket == generation.get() && ready(now, link) &&
            (origin.identityKey() == now.identityKey() ||
                DeepLinkRoutes.resolve(link) is DeepLinkDestination.Pair && origin.sameVisitAfterHydration(now))
    }

    fun isBiometricLockActive(state: LingerUiState = currentState()): Boolean =
        state.core.biometricLocked

    fun handleDeepLink(rawUri: String) {
        val trimmed = PairUriPreviewParser.trimGoSpace(rawUri)
        if (trimmed.isEmpty()) return
        val state = currentState()
        if (DeepLinkRoutes.resolve(trimmed) is DeepLinkDestination.Pair) {
            val preview = PairUriPreviewParser.parse(rawUri)
            if (preview == null) {
                if (ready(state, trimmed)) {
                    onBannerError(strings(R.string.connect_pair_link_invalid))
                }
                return
            }
            val canonicalLink = preview.rawUri
            if (!ready(state, canonicalLink)) {
                defer(canonicalLink, state)
                return
            }
            offerDeepLink(canonicalLink)
            return
        }
        if (!ready(state, trimmed)) {
            defer(trimmed, state)
            return
        }
        offerDeepLink(trimmed)
    }

    /**
     * Releases any stashed deep link (or core-queued link) once the native core is active
     * and biometric lock is unlocked. Pair links still require explicit confirmation.
     */
    fun flushPendingIfReady() {
        val state = currentState()
        if (state.restricted) {
            if (state.workspaceBlocked) pending.set(null)
            return
        }
        if (!available(state) || state.pendingPairConfirmation != null || dispatching.get()) return
        outstanding?.let {
            dispatchLink(state, it, discard = true)
            return
        }
        val queued = pending.get()
        if (queued != null) {
            if (queued.host == null && state.settingsScope.activeHost != null && !ready(state, queued.uri)) {
                pending.compareAndSet(queued, queued.copy(host = state.settingsScope.activeHost))
                return
            }
            if (!ready(state, queued.uri) || !pending.compareAndSet(queued, null)) return
            if (queued.host == null || queued.host.hydratesTo(state.core.activeHost ?: state.settingsScope.activeHost)) {
                offerDeepLink(queued.uri)
            }
            return
        }
        if (state.core.pendingPairUri.isNotBlank()) {
            dispatchLink(state, NativeSlot(state.core.pendingPairUri, true))
            return
        }
        if (state.core.pendingDeepLink.isNotBlank() && ready(state, state.core.pendingDeepLink)) {
            dispatchLink(state, NativeSlot(state.core.pendingDeepLink, false))
        }
    }

    /**
     * Stages an external pairing URI into explicit confirmation state without executing pairing.
     */
    fun requestPairConfirmation(rawUri: String): Boolean {
        if (PairUriPreviewParser.trimGoSpace(rawUri).isEmpty()) return false
        val state = currentState()
        if (state.restricted) return false
        val preview = PairUriPreviewParser.parse(rawUri)
        if (preview == null) {
            if (!isBiometricLockActive(state)) {
                onBannerError(strings(R.string.connect_pair_link_invalid))
            }
            return false
        }
        if (isBiometricLockActive(state)) {
            defer(preview.rawUri, state)
            return false
        }
        stage(preview)
        return true
    }

    private fun stage(preview: PendingPairConfirmation) {
        updateState {
            val core = if (it.core.pendingPairUri == preview.rawUri) it.core.copy(pendingPairUri = "") else it.core
            it.copy(
                pendingPairConfirmation = preview,
                core = core,
                bannerError = null,
                bannerErrorOrigin = BannerErrorOrigin.UNTRUSTED_CORE_OR_NETWORK,
                bannerErrorDetailKind = null,
            )
        }
    }

    /**
     * Executes pairing for the currently confirmed external deep link and clears pending state.
     */
    fun confirmPendingPair() {
        val state = currentState()
        if (isBiometricLockActive(state) || state.restricted || state.core.suspended) return
        val pending = state.pendingPairConfirmation ?: return
        updateState { it.copy(pendingPairConfirmation = null) }
        onConfirmPairUri(pending.rawUri, pending.isRelayUri)
    }

    /**
     * Cancels and discards any pending external pairing confirmation, leaving active host untouched.
     */
    fun cancelPendingPair() {
        updateState { it.copy(pendingPairConfirmation = null) }
    }

    private fun offerDeepLink(link: String) {
        val state = currentState()
        if (!ready(state, link)) {
            defer(link, state)
            return
        }
        val pair = DeepLinkRoutes.resolve(link) is DeepLinkDestination.Pair
        if (pair && PairUriPreviewParser.parse(link) == null) {
            onBannerError(strings(R.string.connect_pair_link_invalid))
            return
        }
        if (outstanding != null) {
            defer(link, state)
            flushPendingIfReady()
            return
        }
        dispatchLink(state, NativeSlot(link, pair), open = true)
    }

    private fun dispatchLink(state: LingerUiState, slot: NativeSlot, open: Boolean = false, discard: Boolean = false) {
        val ticket = generation.get()
        if (!dispatching.compareAndSet(false, true)) {
            if (open) defer(slot.link, state)
            return
        }
        scope.launch(ioDispatcher) {
            var native = slot
            var paused = false
            try {
                // Another flush may have retired this slot before we took the lane.
                if (discard && outstanding !== slot) return@launch
                if (!discard && outstanding != null) {
                    if (open) defer(slot.link, state)
                    return@launch
                }
                if (open) {
                    if (!current(ticket, state, slot.link)) return@launch
                    val result = dispatch("lifecycle.openUrl", buildJsonObject { put("url", slot.link) })
                    if (!result.ok) {
                        withContext(mainDispatcher) {
                            if (current(ticket, state, slot.link)) onBannerError(strings(R.string.connect_pair_link_invalid))
                        }
                        return@launch
                    }
                    val kind = ((result.data as? JsonObject)?.get("kind") as? JsonPrimitive)?.contentOrNull
                    if (kind == "pair" && !slot.pair) native = NativeSlot(slot.link, true)
                }
                outstanding = native
                val now = currentState()
                if (!available(now)) {
                    paused = true
                    return@launch
                }
                val action = if (native.pair) "lifecycle.consumePendingPairUri" else "lifecycle.consumePendingDeepLink"
                val consumed = dispatch(action, null)
                if (!consumed.ok) return@launch
                val uri = ((consumed.data as? JsonObject)?.get("uri") as? JsonPrimitive)?.contentOrNull ?: return@launch
                outstanding = null
                // Native consume is an atomic take, not compare-and-clear.
                // In this unlocked visit the actual ordinary link wins. A
                // revoked visit cannot authorize even a same-URI overwrite.
                if (native.pair && uri.isNotEmpty() && uri != native.link) return@launch
                updateState {
                    val core = it.core
                    when {
                        native.pair && core.pendingPairUri == native.link -> it.copy(core = core.copy(pendingPairUri = ""))
                        !native.pair && (core.pendingDeepLink == native.link || core.pendingDeepLink == uri) ->
                            it.copy(core = core.copy(pendingDeepLink = ""))
                        else -> it
                    }
                }
                if (discard || uri.isEmpty() || ticket != generation.get()) return@launch
                if (!native.pair && uri != native.link &&
                    (!PairUriPreviewParser.targetsCurrentHost(uri, state.core.activeHost) ||
                        DeepLinkRoutes.resolve(uri) is DeepLinkDestination.Pair)) return@launch
                if (!native.pair && current(ticket, state, uri)) refreshScopes(listOf("core", "rooms", "live"))
                withContext(mainDispatcher) {
                    val latest = currentState()
                    if (latest.pendingPairConfirmation != null) return@withContext
                    if (native.pair) {
                        if (ticket == generation.get() && latest.core.pendingPairUri.isEmpty() &&
                            available(latest) &&
                            (state.identityKey() == latest.identityKey() || state.sameVisitAfterHydration(latest))) {
                            requestPairConfirmation(uri)
                        }
                    } else if (latest.core.pendingDeepLink.isEmpty() && current(ticket, state, uri)) {
                        if (DeepLinkRoutes.resolve(uri) is DeepLinkDestination.Pair) requestPairConfirmation(uri)
                        else onRouteDeepLink(uri)
                    }
                }
            } finally {
                dispatching.set(false)
                // A foreground event may have raced a stop. Do not spin on
                // a denied consume. The next authorized flush retires it.
                if (paused || pending.get() != null && (!discard || outstanding == null)) flushPendingIfReady()
                if (native.pair) onPairSettled()
            }
        }
    }
}
