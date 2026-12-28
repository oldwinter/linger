package dev.oldwinter.lingerx.core

import android.net.Uri
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.HttpUtil
import androidx.media3.datasource.TransferListener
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
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.zip.GZIPInputStream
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
 * and segment fetch enforces World Radio's SSRF, DNS-rebinding, proxy, Air-Gap, gzip-range,
 * and per-transfer listener lifecycle invariants.
 */
@OptIn(UnstableApi::class)
internal class WorldRadioHttpDataSource(
    private val streamClient: WorldRadioHttpStreamClient,
    private val defaultRequestProperties: HttpDataSource.RequestProperties = HttpDataSource.RequestProperties(),
    private val uriParser: (String) -> Uri? = { raw -> runCatching { Uri.parse(raw) }.getOrNull() },
) : HttpDataSource {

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

    internal data class ParsedContentRange(
        val start: Long,
        val end: Long,
        val total: Long?,
        val length: Long,
    ) {
        val isCompleteMember: Boolean
            get() = start == 0L && total != null && end == total - 1L
    }

    private sealed interface TransferEvent {
        data object Init : TransferEvent
        data object Start : TransferEvent
        data class Bytes(val count: Int) : TransferEvent
        data object End : TransferEvent
    }

    /**
     * Read/close-only session-scoped [HttpDataSource] view passed to every [TransferListener]
     * callback so a stale session's callbacks always observe its own URI/code/headers, can close
     * only itself, and can never open a new transfer or mutate shared parent adapter state
     * (listeners or request properties).
     */
    private inner class SessionDataSourceView(
        private val session: TransferSession,
    ) : HttpDataSource {
        override fun addTransferListener(transferListener: TransferListener) {
            throw UnsupportedOperationException("Cannot add TransferListener on session callback DataSource view.")
        }

        override fun open(dataSpec: DataSpec): Long {
            throw UnsupportedOperationException("Cannot call open() on session callback DataSource view.")
        }

        override fun read(buffer: ByteArray, offset: Int, length: Int): Int =
            readFromSession(session, buffer, offset, length)

        override fun getUri(): Uri? =
            synchronized(session.ioLock) { session.finalUri ?: session.dataSpec.uri }

        override fun getResponseCode(): Int =
            synchronized(session.ioLock) { session.openedResponseCode }

        override fun getResponseHeaders(): Map<String, List<String>> =
            synchronized(session.ioLock) { session.openedResponseHeaders }

        override fun setRequestProperty(name: String, value: String) {
            throw UnsupportedOperationException("Cannot mutate request properties on session callback DataSource view.")
        }

        override fun clearRequestProperty(name: String) {
            throw UnsupportedOperationException("Cannot mutate request properties on session callback DataSource view.")
        }

        override fun clearAllRequestProperties() {
            throw UnsupportedOperationException("Cannot mutate request properties on session callback DataSource view.")
        }

        override fun close() {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            val endErr = session.emitEnd()
            if (endErr != null) {
                throw endErr
            }
        }
    }

    /**
     * Per-open isolated transfer session:
     * - Owns its own [DataSpec], OkHttp [Call]/[Response]/[InputStream], URI, cached response
     *   metadata, byte counters, skip-completion flag, and single-reader lock so a superseded
     *   or closed `open()` can never mutate or close a newer session's resources.
     * - Serializes all [TransferListener] callbacks through a single non-blocking FIFO trampoline
     *   without holding any lock across listener invocations, passing [callbackView] so stale
     *   callbacks stay bound to this session.
     */
    private inner class TransferSession(
        val dataSpec: DataSpec,
        val listeners: List<TransferListener>,
    ) {
        val canceled = AtomicBoolean(false)
        val readyForRead = AtomicBoolean(false)
        val readingInProgress = AtomicBoolean(false)
        val ioLock = Any()
        val callbackView: SessionDataSourceView = SessionDataSourceView(this)

        private val eventLock = Any()
        private val eventQueue = ArrayDeque<TransferEvent>()
        private var draining: Boolean = false
        private var startQueued: Boolean = false
        private var endQueued: Boolean = false
        private val startedListeners = BooleanArray(listeners.size)
        private val endedListeners = BooleanArray(listeners.size)

        private var activeCall: Call? = null
        var response: Response? = null
        var responseByteStream: InputStream? = null
        var finalUri: Uri? = null
        var openedResponseCode: Int = -1
        var openedResponseHeaders: Map<String, List<String>> = emptyMap()
        var bytesToRead: Long = C.LENGTH_UNSET.toLong()
        var bytesRead: Long = 0L

        fun registerActiveCall(call: Call?) {
            val shouldCancel: Boolean
            synchronized(ioLock) {
                shouldCancel = canceled.get()
                if (!shouldCancel) {
                    activeCall = call
                }
            }
            if (shouldCancel && call != null) {
                runCatching { call.cancel() }
                streamClient.unregisterCall(call)
            }
        }

        fun clearActiveCall(expected: Call? = null) {
            synchronized(ioLock) {
                if (expected == null || activeCall === expected) {
                    activeCall = null
                }
            }
        }

        fun cancelAndCloseIo() {
            canceled.set(true)
            val callToCancel: Call?
            val streamToClose: InputStream?
            val responseToClose: Response?
            synchronized(ioLock) {
                callToCancel = activeCall
                activeCall = null
                streamToClose = responseByteStream
                responseByteStream = null
                responseToClose = response
                response = null
            }
            if (callToCancel != null) {
                runCatching { callToCancel.cancel() }
                streamClient.unregisterCall(callToCancel)
            }
            runCatching { streamToClose?.close() }
            runCatching { responseToClose?.close() }
        }

        fun emitInit(): Throwable? {
            val queued = synchronized(eventLock) {
                if (canceled.get() || startQueued || endQueued) {
                    false
                } else {
                    eventQueue.addLast(TransferEvent.Init)
                    true
                }
            }
            return if (queued) drainEvents() else null
        }

        fun emitStart(): Pair<Boolean, Throwable?> {
            val queued = synchronized(eventLock) {
                if (canceled.get() || startQueued || endQueued) {
                    false
                } else {
                    startQueued = true
                    eventQueue.addLast(TransferEvent.Start)
                    true
                }
            }
            if (!queued) return false to null
            val err = drainEvents()
            val stillOpen = !canceled.get() && err == null
            return stillOpen to err
        }

        fun emitBytes(count: Int): Pair<Boolean, Throwable?> {
            val queued = synchronized(eventLock) {
                if (canceled.get() || !startQueued || endQueued) {
                    false
                } else {
                    eventQueue.addLast(TransferEvent.Bytes(count))
                    true
                }
            }
            if (!queued) return false to null
            val err = drainEvents()
            return true to err
        }

        fun emitEnd(): Throwable? {
            val queued = synchronized(eventLock) {
                if (!startQueued || endQueued) {
                    false
                } else {
                    endQueued = true
                    eventQueue.addLast(TransferEvent.End)
                    true
                }
            }
            return if (queued) drainEvents() else null
        }

        private fun drainEvents(): Throwable? {
            var firstError: Throwable? = null
            var current: TransferEvent? = synchronized(eventLock) {
                if (draining) return null
                val ev = eventQueue.removeFirstOrNull() ?: return null
                draining = true
                ev
            }
            var releasedCleanly = false
            try {
                while (current != null) {
                    val err = dispatchEventOutsideLock(current)
                    if (err != null) {
                        firstError = mergeError(firstError, err)
                    }
                    current = synchronized(eventLock) {
                        val ev = eventQueue.removeFirstOrNull()
                        if (ev == null) {
                            draining = false
                            releasedCleanly = true
                        }
                        ev
                    }
                }
                return firstError
            } finally {
                if (!releasedCleanly) {
                    synchronized(eventLock) {
                        draining = false
                    }
                }
            }
        }

        private fun dispatchEventOutsideLock(event: TransferEvent): Throwable? {
            var firstError: Throwable? = null
            when (event) {
                TransferEvent.Init -> {
                    for (i in listeners.indices) {
                        if (canceled.get()) break
                        try {
                            listeners[i].onTransferInitializing(
                                callbackView,
                                dataSpec,
                                true,
                            )
                        } catch (t: Throwable) {
                            firstError = mergeError(firstError, t)
                        }
                    }
                }

                TransferEvent.Start -> {
                    for (i in listeners.indices) {
                        if (canceled.get()) break
                        try {
                            startedListeners[i] = true
                            listeners[i].onTransferStart(
                                callbackView,
                                dataSpec,
                                true,
                            )
                        } catch (t: Throwable) {
                            firstError = mergeError(firstError, t)
                        }
                    }
                }

                is TransferEvent.Bytes -> {
                    for (i in listeners.indices) {
                        if (canceled.get()) break
                        if (!startedListeners[i] || endedListeners[i]) continue
                        try {
                            listeners[i].onBytesTransferred(
                                callbackView,
                                dataSpec,
                                true,
                                event.count,
                            )
                        } catch (t: Throwable) {
                            firstError = mergeError(firstError, t)
                        }
                    }
                }

                TransferEvent.End -> {
                    for (i in listeners.indices) {
                        if (!startedListeners[i] || endedListeners[i]) continue
                        endedListeners[i] = true
                        try {
                            listeners[i].onTransferEnd(
                                callbackView,
                                dataSpec,
                                true,
                            )
                        } catch (t: Throwable) {
                            firstError = mergeError(firstError, t)
                        }
                    }
                }
            }
            return firstError
        }
    }

    private val requestProperties = HttpDataSource.RequestProperties()
    private val transferListeners = CopyOnWriteArrayList<TransferListener>()
    private val sessionLock = Any()
    private var activeSession: TransferSession? = null

    override fun addTransferListener(transferListener: TransferListener) {
        synchronized(transferListeners) {
            if (!transferListeners.contains(transferListener)) {
                transferListeners.add(transferListener)
            }
        }
    }

    override fun getUri(): Uri? {
        val session = synchronized(sessionLock) { activeSession } ?: return null
        return synchronized(session.ioLock) { session.finalUri ?: session.dataSpec.uri }
    }

    override fun getResponseCode(): Int {
        val session = synchronized(sessionLock) { activeSession } ?: return -1
        return synchronized(session.ioLock) { session.openedResponseCode }
    }

    override fun getResponseHeaders(): Map<String, List<String>> {
        val session = synchronized(sessionLock) { activeSession } ?: return emptyMap()
        return synchronized(session.ioLock) { session.openedResponseHeaders }
    }

    override fun setRequestProperty(name: String, value: String) {
        requestProperties.set(name, value)
    }

    override fun clearRequestProperty(name: String) {
        requestProperties.remove(name)
    }

    override fun clearAllRequestProperties() {
        requestProperties.clear()
    }

    private fun isCurrentActive(session: TransferSession): Boolean =
        synchronized(sessionLock) { activeSession === session && !session.canceled.get() }

    private fun detachIfCurrent(session: TransferSession) {
        synchronized(sessionLock) {
            if (activeSession === session) {
                activeSession = null
            }
        }
    }

    private fun publishSessionResponse(
        session: TransferSession,
        resp: Response?,
        responseCode: Int,
        responseHeaders: Map<String, List<String>>,
        stream: InputStream?,
        parsedFinalUri: Uri,
        resolvedBytesToRead: Long,
    ): Boolean = synchronized(sessionLock) {
        if (activeSession !== session || session.canceled.get()) {
            false
        } else {
            synchronized(session.ioLock) {
                session.response = resp
                session.openedResponseCode = responseCode
                session.openedResponseHeaders = responseHeaders
                session.responseByteStream = stream
                session.finalUri = parsedFinalUri
                session.bytesToRead = resolvedBytesToRead
            }
            true
        }
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    override fun open(dataSpec: DataSpec): Long {
        val session = TransferSession(dataSpec, transferListeners.toList())
        val previous: TransferSession?
        synchronized(sessionLock) {
            previous = activeSession
            activeSession = session
        }
        if (previous != null) {
            previous.cancelAndCloseIo()
            val prevEndErr = previous.emitEnd()
            if (prevEndErr != null) {
                detachIfCurrent(session)
                session.cancelAndCloseIo()
                throw prevEndErr
            }
        }

        val initErr = session.emitInit()
        if (initErr != null) {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            throw initErr
        }
        if (!isCurrentActive(session)) {
            session.cancelAndCloseIo()
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val method = when (dataSpec.httpMethod) {
            DataSpec.HTTP_METHOD_GET -> "GET"
            DataSpec.HTTP_METHOD_HEAD -> "HEAD"
            else -> {
                detachIfCurrent(session)
                session.cancelAndCloseIo()
                throw HttpDataSource.HttpDataSourceException(
                    "Unsupported HTTP method for World Radio stream",
                    dataSpec,
                    PlaybackException.ERROR_CODE_IO_CLEARTEXT_NOT_PERMITTED,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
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
                isCancelled = { !isCurrentActive(session) },
                onCallCreated = { call -> session.registerActiveCall(call) },
            )
        } catch (blocked: WorldRadioBlockedException) {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            throw mapBlockedException(blocked, dataSpec, HttpDataSource.HttpDataSourceException.TYPE_OPEN)
        } catch (ioe: IOException) {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                ioe,
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val resp = openedStream.response
        val responseBody = resp.body
        val parsedFinalUri = uriParser(openedStream.finalUrl) ?: dataSpec.uri
        if (!isCurrentActive(session)) {
            runCatching { openedStream.close() }
            session.clearActiveCall(openedStream.call)
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val responseCode = resp.code
        val responseHeaders = resp.headers.toMultimap()
        if (!resp.isSuccessful) {
            if (responseCode == 416) {
                val documentSize = parseDocumentSize(resp.header("Content-Range"))
                if (documentSize >= 0L && dataSpec.position == documentSize) {
                    val returnLength = if (dataSpec.length != C.LENGTH_UNSET.toLong()) dataSpec.length else 0L
                    // Release the 416 error response body immediately and cap readable bytes to 0
                    // so read() always returns C.RESULT_END_OF_INPUT and never exposes error payload.
                    runCatching { openedStream.close() }
                    session.clearActiveCall(openedStream.call)
                    if (!publishSessionResponse(
                            session = session,
                            resp = null,
                            responseCode = responseCode,
                            responseHeaders = responseHeaders,
                            stream = null,
                            parsedFinalUri = parsedFinalUri,
                            resolvedBytesToRead = 0L,
                        )
                    ) {
                        throw HttpDataSource.HttpDataSourceException.createForIOException(
                            InterruptedIOException("World Radio request canceled."),
                            dataSpec,
                            HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                        )
                    }
                    val (startedOk, startErr) = session.emitStart()
                    if (startErr != null) {
                        detachIfCurrent(session)
                        session.cancelAndCloseIo()
                        val endErr = session.emitEnd()
                        throw mergeError(startErr, endErr)!!
                    }
                    if (!startedOk || !isCurrentActive(session)) {
                        detachIfCurrent(session)
                        session.cancelAndCloseIo()
                        val endErr = session.emitEnd()
                        if (endErr != null) throw endErr
                        throw HttpDataSource.HttpDataSourceException.createForIOException(
                            InterruptedIOException("World Radio request canceled."),
                            dataSpec,
                            HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                        )
                    }
                    session.readyForRead.set(true)
                    return returnLength
                }
            }
            val errorBody = runCatching {
                responseBody?.byteStream()?.use { readBoundedErrorBody(it) } ?: ByteArray(0)
            }.getOrDefault(ByteArray(0))
            runCatching { openedStream.close() }
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            val cause = if (responseCode == 416) {
                DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
            } else {
                null
            }
            throw HttpDataSource.InvalidResponseCodeException(
                responseCode,
                resp.message,
                cause,
                responseHeaders,
                dataSpec,
                errorBody,
            )
        }

        val rawStream = responseBody?.byteStream()
        // Inspect the raw wire Content-Encoding header chain FIRST (networkResponse retains all
        // header lines even when OkHttp transparently stripped Content-Encoding on application resp).
        val rawEncodingHeaders = resp.networkResponse?.headers("Content-Encoding")
            ?: resp.headers("Content-Encoding")
        val rawEncodings = parseHeaderTokens(rawEncodingHeaders)
        val appEncodings = parseHeaderTokens(resp.headers("Content-Encoding"))
        val rawGzipCount = rawEncodings.count { it == "gzip" || it == "x-gzip" }
        val appGzipCount = appEncodings.count { it == "gzip" || it == "x-gzip" }
        val hasUnsupportedRawEncoding = rawGzipCount > 1 ||
            rawEncodings.any { it != "gzip" && it != "x-gzip" && it != "identity" }
        val hasUnsupportedAppEncoding = appGzipCount > 1 ||
            appEncodings.any { it != "gzip" && it != "x-gzip" && it != "identity" }

        if (hasUnsupportedRawEncoding || hasUnsupportedAppEncoding) {
            runCatching { openedStream.close() }
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            throw HttpDataSource.HttpDataSourceException(
                "Unsupported Content-Encoding for World Radio stream: ${(rawEncodings.ifEmpty { appEncodings }).joinToString(",")}",
                dataSpec,
                PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val isRawGzip = rawGzipCount == 1
        val needsManualGunzip = appGzipCount == 1
        val effectiveStream: InputStream?
        val bytesToSkip: Long
        val resolvedBytesToRead: Long
        if (isRawGzip) {
            // Enforce identical 206 completeness check for BOTH transparent OkHttp gunzip and manual gunzip.
            if (responseCode == 206) {
                val parsedRange = parseContentRange(resp.header("Content-Range"))
                if (parsedRange == null || !parsedRange.isCompleteMember) {
                    runCatching { openedStream.close() }
                    detachIfCurrent(session)
                    session.cancelAndCloseIo()
                    throw HttpDataSource.HttpDataSourceException(
                        "Unsupported partial gzip range response for World Radio stream",
                        dataSpec,
                        PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
                        HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                    )
                }
            }
            effectiveStream = if (!needsManualGunzip || method == "HEAD" || rawStream == null) {
                rawStream
            } else {
                try {
                    GZIPInputStream(rawStream)
                } catch (ioe: IOException) {
                    runCatching { openedStream.close() }
                    detachIfCurrent(session)
                    session.cancelAndCloseIo()
                    throw HttpDataSource.HttpDataSourceException.createForIOException(
                        ioe,
                        dataSpec,
                        HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                    )
                }
            }
            bytesToSkip = if (responseCode == 200 && dataSpec.position != 0L) dataSpec.position else 0L
            // Honor DataSpec.length on full 200 gzip responses (matching Media3 DefaultHttpDataSource:
            // decoded position/length bounds apply after gunzip), while keeping C.LENGTH_UNSET for
            // unbounded 200 requests and complete-member 206 gzip responses (where DataSpec.length is
            // the compressed wire range, not the decoded entity length).
            resolvedBytesToRead = if (responseCode == 200 && dataSpec.length != C.LENGTH_UNSET.toLong()) {
                dataSpec.length
            } else {
                C.LENGTH_UNSET.toLong()
            }
        } else {
            effectiveStream = rawStream
            bytesToSkip = if (responseCode == 200 && dataSpec.position != 0L) dataSpec.position else 0L
            resolvedBytesToRead = if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
                dataSpec.length
            } else {
                val bodyLength = responseBody?.contentLength() ?: -1L
                val clHeader = resp.header("Content-Length") ?: bodyLength.takeIf { it >= 0L }?.toString()
                val crHeader = if (responseCode == 206) resp.header("Content-Range") else null
                val contentLength = resolveUncompressedContentLength(clHeader, crHeader)
                if (contentLength != C.LENGTH_UNSET.toLong()) {
                    (contentLength - bytesToSkip).coerceAtLeast(0L)
                } else {
                    C.LENGTH_UNSET.toLong()
                }
            }
        }

        if (!publishSessionResponse(
                session = session,
                resp = resp,
                responseCode = responseCode,
                responseHeaders = responseHeaders,
                stream = effectiveStream,
                parsedFinalUri = parsedFinalUri,
                resolvedBytesToRead = resolvedBytesToRead,
            )
        ) {
            runCatching { effectiveStream?.close() }
            runCatching { openedStream.close() }
            session.clearActiveCall(openedStream.call)
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        val (startedOk, startErr) = session.emitStart()
        if (startErr != null) {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            val endErr = session.emitEnd()
            throw mergeError(startErr, endErr)!!
        }
        if (!startedOk || !isCurrentActive(session)) {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            val endErr = session.emitEnd()
            if (endErr != null) throw endErr
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }

        if (bytesToSkip > 0L) {
            try {
                skipFully(session, bytesToSkip)
            } catch (e: Throwable) {
                detachIfCurrent(session)
                session.cancelAndCloseIo()
                val endErr = session.emitEnd()
                throw mergeError(e, endErr)!!
            }
        }
        if (!isCurrentActive(session)) {
            detachIfCurrent(session)
            session.cancelAndCloseIo()
            val endErr = session.emitEnd()
            if (endErr != null) throw endErr
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                InterruptedIOException("World Radio request canceled."),
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        }
        session.readyForRead.set(true)
        return resolvedBytesToRead
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        val session = synchronized(sessionLock) { activeSession } ?: return C.RESULT_END_OF_INPUT
        return readFromSession(session, buffer, offset, length)
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    private fun readFromSession(
        session: TransferSession,
        buffer: ByteArray,
        offset: Int,
        length: Int,
    ): Int {
        if (session.canceled.get()) {
            return C.RESULT_END_OF_INPUT
        }
        if (!session.readyForRead.get()) {
            throw IllegalStateException("World Radio DataSource read() called before open/skip completed.")
        }
        if (!session.readingInProgress.compareAndSet(false, true)) {
            throw IllegalStateException("Concurrent or re-entrant read() on WorldRadioHttpDataSource is not allowed.")
        }
        try {
            if (length == 0) return 0
            if (session.canceled.get()) {
                return C.RESULT_END_OF_INPUT
            }
            val spec = session.dataSpec
            if (streamClient.isAirGapped()) {
                session.cancelAndCloseIo()
                throw HttpDataSource.HttpDataSourceException(
                    "World Radio stream aborted while Air-Gap mode is active.",
                    spec,
                    PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
                    HttpDataSource.HttpDataSourceException.TYPE_READ,
                )
            }

            var readLength = length
            val stream: InputStream
            synchronized(session.ioLock) {
                if (session.canceled.get()) return C.RESULT_END_OF_INPUT
                if (session.bytesToRead != C.LENGTH_UNSET.toLong()) {
                    val bytesRemaining = session.bytesToRead - session.bytesRead
                    if (bytesRemaining <= 0L) return C.RESULT_END_OF_INPUT
                    readLength = min(readLength.toLong(), bytesRemaining).toInt()
                }
                stream = session.responseByteStream ?: return C.RESULT_END_OF_INPUT
            }

            val read = try {
                stream.read(buffer, offset, readLength)
            } catch (ioe: IOException) {
                if (session.canceled.get()) return C.RESULT_END_OF_INPUT
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    ioe,
                    spec,
                    HttpDataSource.HttpDataSourceException.TYPE_READ,
                )
            }
            if (read == -1) return C.RESULT_END_OF_INPUT
            // Commit byte accounting BEFORE invoking TransferListener callbacks so bounds remain exact.
            val accepted = synchronized(session.ioLock) {
                if (session.canceled.get()) {
                    false
                } else {
                    session.bytesRead += read.toLong()
                    true
                }
            }
            if (!accepted) {
                return C.RESULT_END_OF_INPUT
            }
            val (emitted, listenerErr) = session.emitBytes(read)
            if (!emitted) {
                return C.RESULT_END_OF_INPUT
            }
            if (listenerErr != null) {
                throw listenerErr
            }
            return read
        } finally {
            session.readingInProgress.set(false)
        }
    }

    override fun close() {
        val session = synchronized(sessionLock) {
            val prev = activeSession
            activeSession = null
            prev
        } ?: return
        session.cancelAndCloseIo()
        val endErr = session.emitEnd()
        if (endErr != null) {
            throw endErr
        }
    }

    @Throws(HttpDataSource.HttpDataSourceException::class)
    private fun skipFully(session: TransferSession, bytesToSkip: Long) {
        var remaining = bytesToSkip
        val dataSpec = session.dataSpec
        val stream = synchronized(session.ioLock) { session.responseByteStream }
            ?: throw HttpDataSource.HttpDataSourceException(
                dataSpec,
                PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN,
            )
        val scratch = ByteArray(4096)
        while (remaining > 0L) {
            if (session.canceled.get() || Thread.currentThread().isInterrupted) {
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
            val (emitted, listenerErr) = session.emitBytes(read)
            if (listenerErr != null) {
                throw listenerErr
            }
            if (!emitted) {
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    InterruptedIOException("World Radio request canceled."),
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN,
                )
            }
            remaining -= read.toLong()
        }
    }

    private fun parseHeaderTokens(headerValues: List<String>): List<String> =
        headerValues
            .flatMap { it.split(',') }
            .map { it.trim().lowercase(Locale.ROOT) }
            .filter { it.isNotEmpty() }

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

    private fun mergeError(first: Throwable?, next: Throwable?): Throwable? {
        if (first == null) return next
        if (next != null && next !== first) {
            first.addSuppressed(next)
        }
        return first
    }

    companion object {
        private val CONTENT_RANGE_WITH_START_AND_END = Regex("""^bytes (\d+)-(\d+)/(\d+|\*)$""", RegexOption.IGNORE_CASE)
        private val CONTENT_RANGE_UNSATISFIED = Regex("""^bytes \*/(\d+)$""", RegexOption.IGNORE_CASE)

        /**
         * Shared overflow-safe RFC 9110 `Content-Range` parser used identically on Android and JVM.
         * Rejects reversed ranges (`end < start`), impossible totals (`total <= end`), and signed
         * 64-bit inclusive-length overflow (`start == 0 && end == Long.MAX_VALUE`).
         */
        internal fun parseContentRange(contentRangeHeader: String?): ParsedContentRange? {
            if (contentRangeHeader.isNullOrBlank()) return null
            val match = CONTENT_RANGE_WITH_START_AND_END.matchEntire(contentRangeHeader.trim()) ?: return null
            val start = match.groupValues[1].toLongOrNull() ?: return null
            val end = match.groupValues[2].toLongOrNull() ?: return null
            if (start < 0L || end < start) return null
            val delta = end - start
            if (delta == Long.MAX_VALUE) return null
            val totalStr = match.groupValues[3]
            val total: Long? = if (totalStr == "*") {
                null
            } else {
                val parsedTotal = totalStr.toLongOrNull() ?: return null
                if (parsedTotal <= end) return null
                parsedTotal
            }
            return ParsedContentRange(
                start = start,
                end = end,
                total = total,
                length = delta + 1L,
            )
        }

        internal fun resolveUncompressedContentLength(
            contentLengthHeader: String?,
            contentRangeHeader: String?,
        ): Long {
            val cl = contentLengthHeader?.trim()?.toLongOrNull()?.takeIf { it >= 0L }
                ?: C.LENGTH_UNSET.toLong()
            val cr = parseContentRange(contentRangeHeader) ?: return cl
            return if (cl < 0L) cr.length else maxOf(cl, cr.length)
        }

        internal fun parseDocumentSize(contentRangeHeader: String?): Long {
            if (contentRangeHeader.isNullOrBlank()) return C.LENGTH_UNSET.toLong()
            val trimmed = contentRangeHeader.trim()
            parseContentRange(trimmed)?.total?.let { return it }
            val unsatisfied = CONTENT_RANGE_UNSATISFIED.matchEntire(trimmed) ?: return C.LENGTH_UNSET.toLong()
            return unsatisfied.groupValues[1].toLongOrNull()?.takeIf { it >= 0L } ?: C.LENGTH_UNSET.toLong()
        }
    }
}
