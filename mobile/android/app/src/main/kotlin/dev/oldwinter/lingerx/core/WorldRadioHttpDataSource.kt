package dev.oldwinter.lingerx.core

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.HttpUtil
import okhttp3.Call
import okhttp3.ConnectionSpec
import okhttp3.CookieJar
import okhttp3.Dns
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.InetAddress
import java.net.Proxy
import java.util.Collections
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import javax.net.SocketFactory
import javax.net.ssl.SSLSocketFactory
import javax.net.ssl.X509TrustManager
import kotlin.math.min

/**
 * Connect-time OkHttp [Dns] guard eliminating DNS-rebinding TOCTOU windows for World Radio:
 * resolves once via [rawDns], validates every returned [InetAddress] against
 * [WorldRadioUrlGuard.validateResolvedAddresses], and hands the exact validated addresses
 * straight to OkHttp's TLS socket dialer (preserving SNI & certificate hostname verification).
 */
internal class GuardedWorldRadioDns(
    private val rawDns: Dns = Dns.SYSTEM,
    private val isAirGapped: () -> Boolean = { false },
    private val hasActiveTunFakeIp: () -> Boolean = WorldRadioUrlGuard::hasActiveTunFakeIpInterface,
) : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        if (isAirGapped()) {
            throw WorldRadioBlockedException(
                WorldRadioBlockReason.AIR_GAPPED,
                "World Radio DNS lookup blocked while Air-Gap mode is active.",
            )
        }
        if (!WorldRadioUrlGuard.isPublicHostSyntax(hostname)) {
            throw WorldRadioBlockedException(
                WorldRadioBlockReason.SSRF_BLOCKED,
                "Blocked DNS lookup for non-public World Radio host.",
            )
        }
        val resolved = rawDns.lookup(hostname)
        return WorldRadioUrlGuard.validateResolvedAddresses(
            hostname = hostname,
            addresses = resolved,
            airGapped = isAirGapped(),
            hasActiveTunFakeIp = hasActiveTunFakeIp,
        )
    }
}

/** Opened, validated World Radio HTTPS stream returned by [WorldRadioHttpStreamClient.openStream]. */
internal class OpenedWorldRadioStream(
    val finalUrl: String,
    val response: Response,
    val call: Call,
    private val onRelease: () -> Unit = {},
) : Closeable {
    private val released = AtomicBoolean(false)

    fun releaseTracking() {
        if (released.compareAndSet(false, true)) {
            onRelease()
        }
    }

    override fun close() {
        try {
            response.close()
        } finally {
            releaseTracking()
        }
    }
}

/**
 * Pure JVM-testable SSRF/DNS-rebinding/proxy/Air-Gap hardened HTTPS stream client for World Radio,
 * aligned with Desktop `apps/computer/local-daemon/internal/worldradio/ssrf.go`:
 * - Disables implicit HTTP proxies (`Proxy.NO_PROXY`) and automatic OkHttp redirects.
 * - Enforces TLS 1.2+ (`ConnectionSpec.MODERN_TLS`) and zero cookies (`CookieJar.NO_COOKIES`).
 * - Validates initial URL and EVERY redirect hop (max [MAX_REDIRECTS] = 5) via BOTH
 *   [WorldRadioUrlGuard.validateHttpsStreamUrl] and OkHttp `HttpUrl` parity checks.
 * - Enforces connect-time public-IP validation on resolved addresses inside [GuardedWorldRadioDns]
 *   with narrow active-TUN Fake-IP (`198.18.0.0/15`) allowance for public domain names only.
 * - Enforces fail-closed Air-Gap checks before every hop, inside DNS lookup, and upon response.
 * - Strips credential headers (`Authorization`, `Cookie`, `Proxy-Authorization`) while preserving
 *   `Icy-MetaData: 1` and `User-Agent` across safe HTTPS redirects.
 */
internal class WorldRadioHttpStreamClient internal constructor(
    internal val client: OkHttpClient,
    private val isAirGappedProvider: () -> Boolean,
    private val maxRedirects: Int = MAX_REDIRECTS,
    private val userAgent: String = DEFAULT_USER_AGENT,
) {
    // Tracks both in-flight handshake calls and already-opened streaming calls (which OkHttp's
    // dispatcher removes once call.execute() returns headers) so Air-Gap cancelAll() aborts
    // blocked InputStream.read() sockets immediately.
    private val activeCalls = Collections.newSetFromMap(ConcurrentHashMap<Call, Boolean>())

    fun isAirGapped(): Boolean = runCatching { isAirGappedProvider() }.getOrDefault(true)

    internal fun unregisterCall(call: Call) {
        activeCalls.remove(call)
    }

    @Throws(IOException::class)
    fun openStream(
        url: String,
        method: String = "GET",
        requestHeaders: Map<String, String> = emptyMap(),
        allowGzip: Boolean = false,
        rangeHeader: String? = null,
        isCancelled: () -> Boolean = { false },
        onCallCreated: (Call) -> Unit = {},
    ): OpenedWorldRadioStream {
        val normalizedMethod = method.trim().uppercase(Locale.ROOT)
        if (normalizedMethod != "GET" && normalizedMethod != "HEAD") {
            throw WorldRadioBlockedException(
                WorldRadioBlockReason.SSRF_BLOCKED,
                "Disallowed HTTP method for World Radio stream: $normalizedMethod",
            )
        }

        var currentUrl = url
        for (hop in 0..maxRedirects) {
            if (isCancelled()) {
                throw InterruptedIOException("World Radio request canceled.")
            }
            if (isAirGapped()) {
                throw WorldRadioBlockedException(
                    WorldRadioBlockReason.AIR_GAPPED,
                    "World Radio stream blocked while Air-Gap mode is active.",
                )
            }
            val canonicalUrl = WorldRadioUrlGuard.validateHttpsStreamUrl(currentUrl)
                ?: throw WorldRadioBlockedException(
                    WorldRadioBlockReason.SSRF_BLOCKED,
                    "Blocked unsafe World Radio stream target.",
                )
            val httpUrl = canonicalUrl.toHttpUrlOrNull()
                ?: throw WorldRadioBlockedException(
                    WorldRadioBlockReason.SSRF_BLOCKED,
                    "Malformed World Radio stream URL.",
                )
            if (!httpUrl.isHttps ||
                httpUrl.username.isNotEmpty() ||
                httpUrl.password.isNotEmpty() ||
                !WorldRadioUrlGuard.isPublicHostSyntax(httpUrl.host) ||
                WorldRadioUrlGuard.validateHttpsStreamUrl(httpUrl.toString()) == null
            ) {
                throw WorldRadioBlockedException(
                    WorldRadioBlockReason.SSRF_BLOCKED,
                    "Blocked non-public or credentialed World Radio stream target.",
                )
            }

            val reqBuilder = Request.Builder().url(httpUrl)
            for ((rawName, rawValue) in requestHeaders) {
                val lower = rawName.trim().lowercase(Locale.ROOT)
                if (lower.isEmpty() || lower in STRIPPED_REQUEST_HEADERS) continue
                reqBuilder.header(rawName.trim(), rawValue)
            }
            reqBuilder.header("User-Agent", userAgent)
            reqBuilder.header("Icy-MetaData", "1")
            if (!allowGzip) {
                reqBuilder.header("Accept-Encoding", "identity")
            }
            if (!rangeHeader.isNullOrBlank()) {
                reqBuilder.header("Range", rangeHeader)
            }
            reqBuilder.method(normalizedMethod, null)

            val call = client.newCall(reqBuilder.build())
            activeCalls.add(call)
            onCallCreated(call)
            if (isCancelled()) {
                call.cancel()
                activeCalls.remove(call)
                throw InterruptedIOException("World Radio request canceled.")
            }
            val response = try {
                call.execute()
            } catch (ioe: IOException) {
                activeCalls.remove(call)
                findBlockedException(ioe)?.let { throw it }
                if (isAirGapped()) {
                    throw WorldRadioBlockedException(
                        WorldRadioBlockReason.AIR_GAPPED,
                        "World Radio stream aborted because Air-Gap mode became active.",
                        ioe,
                    )
                }
                throw ioe
            }
            val effectiveRequestUrl = WorldRadioUrlGuard.validateHttpsStreamUrl(response.request.url.toString())
                ?: run {
                    response.close()
                    activeCalls.remove(call)
                    throw WorldRadioBlockedException(
                        WorldRadioBlockReason.SSRF_BLOCKED,
                        "Blocked unsafe normalized World Radio request target.",
                    )
                }
            val code = response.code
            if (code in REDIRECT_STATUS_CODES) {
                val location = response.header("Location")
                response.close()
                activeCalls.remove(call)
                if (isCancelled()) {
                    throw InterruptedIOException("World Radio request canceled.")
                }
                if (hop >= maxRedirects) {
                    throw WorldRadioBlockedException(
                        WorldRadioBlockReason.TOO_MANY_REDIRECTS,
                        "Too many World Radio redirects (max $maxRedirects).",
                    )
                }
                if (location.isNullOrBlank()) {
                    throw IOException("World Radio redirect response missing Location header.")
                }
                currentUrl = WorldRadioUrlGuard.resolveRedirectUrl(effectiveRequestUrl, location)
                    ?: throw WorldRadioBlockedException(
                        WorldRadioBlockReason.SSRF_BLOCKED,
                        "Blocked unsafe World Radio redirect target.",
                    )
                continue
            }

            if (isCancelled()) {
                response.close()
                activeCalls.remove(call)
                throw InterruptedIOException("World Radio request canceled.")
            }
            if (isAirGapped()) {
                response.close()
                activeCalls.remove(call)
                throw WorldRadioBlockedException(
                    WorldRadioBlockReason.AIR_GAPPED,
                    "World Radio stream aborted because Air-Gap mode became active.",
                )
            }
            return OpenedWorldRadioStream(
                finalUrl = effectiveRequestUrl,
                response = response,
                call = call,
                onRelease = { activeCalls.remove(call) },
            )
        }

        throw WorldRadioBlockedException(
            WorldRadioBlockReason.TOO_MANY_REDIRECTS,
            "Too many World Radio redirects (max $maxRedirects).",
        )
    }

    private fun findBlockedException(root: Throwable): WorldRadioBlockedException? {
        val visited = HashSet<Throwable>()
        val stack = ArrayDeque<Throwable>()
        stack.addLast(root)
        while (stack.isNotEmpty()) {
            val cur = stack.removeLast()
            if (!visited.add(cur)) continue
            if (cur is WorldRadioBlockedException) return cur
            cur.cause?.let { stack.addLast(it) }
            for (sup in cur.suppressed) {
                stack.addLast(sup)
            }
        }
        return null
    }

    fun cancelAll() {
        runCatching { client.dispatcher.cancelAll() }
        for (call in activeCalls.toList()) {
            runCatching { call.cancel() }
        }
    }

    fun shutdown() {
        cancelAll()
        activeCalls.clear()
        runCatching { client.connectionPool.evictAll() }
    }

    companion object {
        const val MAX_REDIRECTS: Int = 5
        const val DEFAULT_USER_AGENT: String = "LingerX-WorldRadio/1.0 (Android; Media3)"

        private val REDIRECT_STATUS_CODES = setOf(301, 302, 303, 307, 308)
        private val STRIPPED_REQUEST_HEADERS = setOf(
            "authorization",
            "cookie",
            "proxy-authorization",
            "host",
            "icy-metadata",
            "range",
            "accept-encoding",
        )

        fun createProduction(
            connectTimeoutMs: Long = WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS,
            readTimeoutMs: Long = WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS,
            isAirGapped: () -> Boolean = WorldRadioPlaybackBus::isAirGapped,
            hasActiveTunFakeIp: () -> Boolean = WorldRadioUrlGuard::hasActiveTunFakeIpInterface,
            maxRedirects: Int = MAX_REDIRECTS,
            userAgent: String = DEFAULT_USER_AGENT,
        ): WorldRadioHttpStreamClient = createInternal(
            connectTimeoutMs = connectTimeoutMs,
            readTimeoutMs = readTimeoutMs,
            isAirGapped = isAirGapped,
            rawDns = Dns.SYSTEM,
            hasActiveTunFakeIp = hasActiveTunFakeIp,
            maxRedirects = maxRedirects,
            userAgent = userAgent,
        )

        internal fun createInternal(
            connectTimeoutMs: Long = WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS,
            readTimeoutMs: Long = WorldRadioPlaybackMachine.BUFFER_TIMEOUT_MS,
            isAirGapped: () -> Boolean = { false },
            rawDns: Dns = Dns.SYSTEM,
            hasActiveTunFakeIp: () -> Boolean = WorldRadioUrlGuard::hasActiveTunFakeIpInterface,
            maxRedirects: Int = MAX_REDIRECTS,
            userAgent: String = DEFAULT_USER_AGENT,
            socketFactory: SocketFactory? = null,
            sslSocketFactory: Pair<SSLSocketFactory, X509TrustManager>? = null,
        ): WorldRadioHttpStreamClient {
            val guardedDns = GuardedWorldRadioDns(
                rawDns = rawDns,
                isAirGapped = isAirGapped,
                hasActiveTunFakeIp = hasActiveTunFakeIp,
            )
            val safeTimeoutConnect = connectTimeoutMs.coerceAtLeast(1L)
            val safeTimeoutRead = readTimeoutMs.coerceAtLeast(1L)
            val builder = OkHttpClient.Builder()
                .proxy(Proxy.NO_PROXY)
                .cookieJar(CookieJar.NO_COOKIES)
                .followRedirects(false)
                .followSslRedirects(false)
                .connectionSpecs(listOf(ConnectionSpec.MODERN_TLS))
                .connectTimeout(safeTimeoutConnect, TimeUnit.MILLISECONDS)
                .readTimeout(safeTimeoutRead, TimeUnit.MILLISECONDS)
                .dns(guardedDns)
            if (socketFactory != null) {
                builder.socketFactory(socketFactory)
            }
            if (sslSocketFactory != null) {
                builder.sslSocketFactory(sslSocketFactory.first, sslSocketFactory.second)
            }
            return WorldRadioHttpStreamClient(
                client = builder.build(),
                isAirGappedProvider = isAirGapped,
                maxRedirects = maxRedirects.coerceAtLeast(0),
                userAgent = userAgent,
            )
        }
    }
}

/**
 * Media3 [HttpDataSource] adapter backed by [WorldRadioHttpStreamClient].
 * Replaces `DefaultHttpDataSource` so every initial request, redirect hop, HLS sub-playlist,
 * and segment fetch enforces World Radio's SSRF, DNS-rebinding, proxy, and Air-Gap invariants.
 */
@OptIn(UnstableApi::class)
internal class WorldRadioHttpDataSource(
    private val streamClient: WorldRadioHttpStreamClient,
    private val defaultRequestProperties: HttpDataSource.RequestProperties = HttpDataSource.RequestProperties(),
    private val uriParser: (String) -> Uri? = { raw -> runCatching { Uri.parse(raw) }.getOrNull() },
) : BaseDataSource(/* isNetwork = */ true), HttpDataSource {

    class Factory(
        private val streamClient: WorldRadioHttpStreamClient,
    ) : HttpDataSource.Factory {
        private val defaultRequestProperties = HttpDataSource.RequestProperties()

        override fun createDataSource(): HttpDataSource =
            WorldRadioHttpDataSource(streamClient, defaultRequestProperties)

        override fun setDefaultRequestProperties(
            defaultRequestProperties: MutableMap<String, String>,
        ): HttpDataSource.Factory {
            this.defaultRequestProperties.clearAndSet(defaultRequestProperties)
            return this
        }
    }

    private val requestProperties = HttpDataSource.RequestProperties()
    private val activeCall = AtomicReference<Call?>(null)
    private val canceled = AtomicBoolean(false)

    // Disjoint lock hierarchy (never nested):
    // - ioLock protects short, non-blocking I/O reference and byte-counter mutations.
    // - transferLock serializes TransferListener callback batches and lifecycle transitions
    //   so concurrent or re-entrant close() strictly maintains init -> start -> bytes* -> end.
    private val ioLock = Any()
    private val transferLock = Any()

    private var currentDataSpec: DataSpec? = null
    private var finalUri: Uri? = null
    private var response: Response? = null
    private var responseByteStream: InputStream? = null
    private var bytesToRead: Long = C.LENGTH_UNSET.toLong()
    private var bytesRead: Long = 0L

    private var transferStartedFlag: Boolean = false
    private var transferEndPending: Boolean = false
    private var transferEndedFlag: Boolean = false
    private var callbackDepth: Int = 0

    override fun getUri(): Uri? = synchronized(ioLock) { finalUri ?: currentDataSpec?.uri }

    override fun getResponseCode(): Int = synchronized(ioLock) { response?.code ?: -1 }

    override fun getResponseHeaders(): Map<String, List<String>> =
        synchronized(ioLock) { response?.headers?.toMultimap() ?: emptyMap() }

    override fun setRequestProperty(name: String, value: String) {
        requestProperties.set(name, value)
    }

    override fun clearRequestProperty(name: String) {
        requestProperties.remove(name)
    }

    override fun clearAllRequestProperties() {
        requestProperties.clear()
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    override fun open(dataSpec: DataSpec): Long {
        synchronized(ioLock) {
            currentDataSpec = dataSpec
            finalUri = null
            bytesRead = 0L
            bytesToRead = 0L
        }
        synchronized(transferLock) {
            transferStartedFlag = false
            transferEndPending = false
            transferEndedFlag = false
            canceled.set(false)
            callbackDepth++
            try {
                transferInitializing(dataSpec)
            } finally {
                callbackDepth--
            }
        }
        if (canceled.get()) {
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val method = when (dataSpec.httpMethod) {
            DataSpec.HTTP_METHOD_GET -> "GET"
            DataSpec.HTTP_METHOD_HEAD -> "HEAD"
            else -> throw HttpDataSource.HttpDataSourceException(
                "Unsupported HTTP method for World Radio stream",
                dataSpec,
                PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val mergedHeaders = LinkedHashMap<String, String>()
        mergedHeaders.putAll(defaultRequestProperties.snapshot)
        mergedHeaders.putAll(requestProperties.snapshot)
        mergedHeaders.putAll(dataSpec.httpRequestHeaders)

        val allowGzip = dataSpec.isFlagSet(DataSpec.FLAG_ALLOW_GZIP)
        val rangeHeader = HttpUtil.buildRangeRequestHeader(dataSpec.position, dataSpec.length)

        val openedStream = try {
            streamClient.openStream(
                url = dataSpec.uri.toString(),
                method = method,
                requestHeaders = mergedHeaders,
                allowGzip = allowGzip,
                rangeHeader = rangeHeader,
                isCancelled = { canceled.get() },
                onCallCreated = { call -> activeCall.set(call) },
            )
        } catch (blocked: WorldRadioBlockedException) {
            activeCall.set(null)
            throw mapBlockedException(blocked, dataSpec, HttpDataSource.HttpDataSourceException.TYPE_OPEN)
        } catch (ioe: IOException) {
            activeCall.set(null)
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                ioe,
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val resp = openedStream.response
        val responseBody = resp.body
        val parsedFinalUri = uriParser(openedStream.finalUrl) ?: dataSpec.uri
        synchronized(ioLock) {
            if (canceled.get()) {
                runCatching { openedStream.close() }
                activeCall.set(null)
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    InterruptedIOException("World Radio request canceled."),
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            response = resp
            finalUri = parsedFinalUri
            responseByteStream = responseBody?.byteStream()
        }

        val responseCode = resp.code
        if (!resp.isSuccessful) {
            if (responseCode == 416) {
                val documentSize = resolveDocumentSize(resp.header("Content-Range"))
                if (dataSpec.position == documentSize) {
                    if (!emitTransferStartIfNotClosed(dataSpec)) {
                        synchronized(ioLock) {
                            closeConnectionQuietlyLocked()
                        }
                        throw HttpDataSource.HttpDataSourceException.createForIOException(
                            InterruptedIOException("World Radio request canceled."),
                            dataSpec,
                            HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                        )
                    }
                    return if (dataSpec.length != C.LENGTH_UNSET.toLong()) dataSpec.length else 0L
                }
            }
            val headers = resp.headers.toMultimap()
            val errorBody = runCatching {
                responseByteStream?.use { readBoundedErrorBody(it) } ?: ByteArray(0)
            }.getOrDefault(ByteArray(0))
            synchronized(ioLock) {
                closeConnectionQuietlyLocked()
            }
            val cause = if (responseCode == 416) {
                DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
            } else {
                null
            }
            throw HttpDataSource.InvalidResponseCodeException(
                responseCode,
                resp.message,
                cause,
                headers,
                dataSpec,
                errorBody,
            )
        }

        val bytesToSkip = if (responseCode == 200 && dataSpec.position != 0L) dataSpec.position else 0L
        val compressed = isCompressedResponse(resp)
        val resolvedBytesToRead = if (compressed) {
            dataSpec.length
        } else if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
            dataSpec.length
        } else {
            val bodyLength = responseBody?.contentLength() ?: -1L
            val contentLength = if (responseCode == 206 && resp.header("Content-Range") != null) {
                val clHeader = resp.header("Content-Length") ?: bodyLength.takeIf { it >= 0L }?.toString()
                resolveUncompressedContentLength(clHeader, resp.header("Content-Range"))
            } else if (bodyLength != -1L) {
                bodyLength
            } else {
                resolveUncompressedContentLength(resp.header("Content-Length"), null)
            }
            if (contentLength != C.LENGTH_UNSET.toLong()) {
                (contentLength - bytesToSkip).coerceAtLeast(0L)
            } else {
                C.LENGTH_UNSET.toLong()
            }
        }
        synchronized(ioLock) {
            bytesToRead = resolvedBytesToRead
        }

        if (!emitTransferStartIfNotClosed(dataSpec)) {
            synchronized(ioLock) {
                closeConnectionQuietlyLocked()
            }
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        if (bytesToSkip > 0L) {
            try {
                skipFully(bytesToSkip, dataSpec)
            } catch (e: HttpDataSource.HttpDataSourceException) {
                canceled.set(true)
                synchronized(ioLock) {
                    closeConnectionQuietlyLocked()
                }
                closeTransferLifecycle()
                throw e
            }
        }
        if (canceled.get()) {
            synchronized(ioLock) {
                closeConnectionQuietlyLocked()
            }
            closeTransferLifecycle()
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }
        return resolvedBytesToRead
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        val spec = synchronized(ioLock) { currentDataSpec } ?: return C.RESULT_END_OF_INPUT
        if (canceled.get()) {
            return C.RESULT_END_OF_INPUT
        }
        if (streamClient.isAirGapped()) {
            synchronized(ioLock) {
                closeConnectionQuietlyLocked()
            }
            throw HttpDataSource.HttpDataSourceException(
                "World Radio stream aborted while Air-Gap mode is active.",
                spec,
                PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
                HttpDataSource.HttpDataSourceException.TYPE_READ,
            )
        }

        var readLength = length
        val stream: InputStream
        synchronized(ioLock) {
            if (canceled.get()) return C.RESULT_END_OF_INPUT
            if (bytesToRead != C.LENGTH_UNSET.toLong()) {
                val bytesRemaining = bytesToRead - bytesRead
                if (bytesRemaining <= 0L) return C.RESULT_END_OF_INPUT
                readLength = min(readLength.toLong(), bytesRemaining).toInt()
            }
            stream = responseByteStream ?: return C.RESULT_END_OF_INPUT
        }

        val read = try {
            stream.read(buffer, offset, readLength)
        } catch (ioe: IOException) {
            if (canceled.get()) return C.RESULT_END_OF_INPUT
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                ioe,
                spec,
                HttpDataSource.HttpDataSourceException.TYPE_READ,
            )
        }
        if (read == -1) return C.RESULT_END_OF_INPUT
        if (!emitBytesTransferredIfOpen(read)) {
            return C.RESULT_END_OF_INPUT
        }
        synchronized(ioLock) {
            if (!canceled.get()) {
                bytesRead += read.toLong()
            }
        }
        return read
    }

    override fun close() {
        canceled.set(true)
        synchronized(ioLock) {
            closeConnectionQuietlyLocked()
            currentDataSpec = null
            finalUri = null
            bytesRead = 0L
            bytesToRead = 0L
        }
        closeTransferLifecycle()
    }

    private fun emitTransferStartIfNotClosed(dataSpec: DataSpec): Boolean {
        synchronized(transferLock) {
            if (canceled.get() || transferStartedFlag || transferEndedFlag) {
                return false
            }
            transferStartedFlag = true
            callbackDepth++
            try {
                transferStarted(dataSpec)
            } finally {
                callbackDepth--
                if (callbackDepth == 0 && (transferEndPending || canceled.get())) {
                    finishPendingTransferEndLocked()
                }
            }
            return !canceled.get() && !transferEndedFlag
        }
    }

    private fun emitBytesTransferredIfOpen(bytes: Int): Boolean {
        synchronized(transferLock) {
            if (canceled.get() || !transferStartedFlag || transferEndedFlag) {
                return false
            }
            callbackDepth++
            try {
                bytesTransferred(bytes)
            } finally {
                callbackDepth--
                if (callbackDepth == 0 && (transferEndPending || canceled.get())) {
                    finishPendingTransferEndLocked()
                }
            }
            return true
        }
    }

    private fun closeTransferLifecycle() {
        synchronized(transferLock) {
            if (callbackDepth > 0) {
                if (transferStartedFlag && !transferEndedFlag) {
                    transferEndPending = true
                }
                return
            }
            if (transferStartedFlag && !transferEndedFlag) {
                finishPendingTransferEndLocked()
            }
        }
    }

    private fun finishPendingTransferEndLocked() {
        if (!transferStartedFlag || transferEndedFlag) return
        transferEndedFlag = true
        transferEndPending = false
        transferStartedFlag = false
        callbackDepth++
        try {
            transferEnded()
        } finally {
            callbackDepth--
        }
    }

    private fun closeConnectionQuietlyLocked() {
        activeCall.getAndSet(null)?.let { call ->
            runCatching { call.cancel() }
            streamClient.unregisterCall(call)
        }
        runCatching { responseByteStream?.close() }
        responseByteStream = null
        runCatching { response?.close() }
        response = null
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    private fun skipFully(bytesToSkip: Long, dataSpec: DataSpec) {
        var remaining = bytesToSkip
        val stream = synchronized(ioLock) { responseByteStream } ?: throw HttpDataSource.HttpDataSourceException(
            dataSpec,
            PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
            HttpDataSource.HttpDataSourceException.TYPE_OPEN,
        )
        val scratch = ByteArray(4096)
        while (remaining > 0L) {
            if (canceled.get() || Thread.currentThread().isInterrupted) {
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    InterruptedIOException(),
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            if (streamClient.isAirGapped()) {
                throw HttpDataSource.HttpDataSourceException(
                    "World Radio stream blocked while Air-Gap mode is active.",
                    dataSpec,
                    PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            val read = try {
                stream.read(scratch, 0, min(remaining, scratch.size.toLong()).toInt())
            } catch (ioe: IOException) {
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    ioe,
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            if (read == -1) {
                throw HttpDataSource.HttpDataSourceException(
                    dataSpec,
                    PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            if (!emitBytesTransferredIfOpen(read)) {
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    InterruptedIOException("World Radio request canceled."),
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            remaining -= read.toLong()
        }
    }

    private fun isCompressedResponse(resp: Response): Boolean {
        if ("gzip".equals(resp.header("Content-Encoding"), ignoreCase = true)) return true
        return "gzip".equals(resp.networkResponse?.header("Content-Encoding"), ignoreCase = true)
    }

    private fun resolveUncompressedContentLength(
        contentLengthHeader: String?,
        contentRangeHeader: String?,
    ): Long = runCatching {
        HttpUtil.getContentLength(contentLengthHeader, contentRangeHeader)
    }.getOrElse {
        parseContentLengthFallback(contentLengthHeader, contentRangeHeader)
    }

    private fun resolveDocumentSize(contentRangeHeader: String?): Long = runCatching {
        HttpUtil.getDocumentSize(contentRangeHeader)
    }.getOrElse {
        parseDocumentSizeFallback(contentRangeHeader)
    }

    private fun mapBlockedException(
        blocked: WorldRadioBlockedException,
        dataSpec: DataSpec,
        type: Int,
    ): HttpDataSource.HttpDataSourceException {
        val errorCode = when (blocked.reason) {
            WorldRadioBlockReason.SSRF_BLOCKED -> PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED
            WorldRadioBlockReason.AIR_GAPPED,
            WorldRadioBlockReason.TOO_MANY_REDIRECTS,
            -> PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED
        }
        return HttpDataSource.HttpDataSourceException(
            blocked.message ?: "Blocked World Radio stream target",
            blocked,
            dataSpec,
            errorCode,
            type,
        )
    }

    private fun readBoundedErrorBody(input: InputStream, maxBytes: Int = 8192): ByteArray {
        val buf = ByteArray(maxBytes)
        var offset = 0
        while (offset < maxBytes) {
            val n = input.read(buf, offset, maxBytes - offset)
            if (n <= 0) break
            offset += n
        }
        return if (offset == maxBytes) buf else buf.copyOf(offset)
    }

    companion object {
        private val CONTENT_RANGE_WITH_START_AND_END = Regex("""^bytes (\d+)-(\d+)/(?:\d+|\*)$""")
        private val CONTENT_RANGE_WITH_SIZE = Regex("""^bytes (?:(?:\d+-\d+)|\*)/(\d+)$""")

        internal fun parseContentLengthFallback(
            contentLengthHeader: String?,
            contentRangeHeader: String?,
        ): Long {
            var contentLength = C.LENGTH_UNSET.toLong()
            if (!contentLengthHeader.isNullOrEmpty()) {
                contentLengthHeader.toLongOrNull()?.takeIf { it >= 0L }?.let { contentLength = it }
            }
            if (!contentRangeHeader.isNullOrEmpty()) {
                val match = CONTENT_RANGE_WITH_START_AND_END.matchEntire(contentRangeHeader)
                if (match != null) {
                    val start = match.groupValues[1].toLongOrNull()
                    val end = match.groupValues[2].toLongOrNull()
                    if (start != null && end != null && end >= start) {
                        val rangeLength = (end - start) + 1L
                        contentLength = if (contentLength < 0L) rangeLength else maxOf(contentLength, rangeLength)
                    }
                }
            }
            return contentLength
        }

        internal fun parseDocumentSizeFallback(contentRangeHeader: String?): Long {
            if (contentRangeHeader.isNullOrEmpty()) return C.LENGTH_UNSET.toLong()
            val match = CONTENT_RANGE_WITH_SIZE.matchEntire(contentRangeHeader) ?: return C.LENGTH_UNSET.toLong()
            return match.groupValues[1].toLongOrNull() ?: C.LENGTH_UNSET.toLong()
        }
    }
}
