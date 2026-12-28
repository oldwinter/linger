package dev.oldwinter.lingerx.core

import android.net.JvmTestUri
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Metadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.extractor.metadata.icy.IcyInfo
import kotlinx.coroutines.flow.MutableStateFlow
import okhttp3.ConnectionSpec
import okhttp3.CookieJar
import okhttp3.Dns
import org.junit.After
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.BeforeClass
import org.junit.Test
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FilterInputStream
import java.io.FilterOutputStream
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.lang.reflect.Proxy
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy as NetProxy
import java.net.Socket
import java.net.SocketAddress
import java.nio.charset.StandardCharsets
import java.nio.file.Files
import java.security.KeyStore
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.zip.GZIPOutputStream
import javax.net.SocketFactory
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLPeerUnverifiedException
import javax.net.ssl.SSLServerSocket
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

class WorldRadioTransportSecurityTest {

    @After
    fun tearDown() {
        WorldRadioPlaybackBus.resetForTests()
    }

    @Test
    fun `resolveRedirectUrl preserves RFC 3986 relative paths and blocks all SSRF and downgrade targets`() {
        val base = "https://origin.radio.example/channels/jazz.mp3?old=1"

        // Safe relative & absolute HTTPS redirects.
        assertEquals(
            "https://cdn.radio.example/live/jazz.mp3",
            WorldRadioUrlGuard.resolveRedirectUrl(base, "https://cdn.radio.example/live/jazz.mp3"),
        )
        assertEquals(
            "https://origin.radio.example/v2/jazz.mp3",
            WorldRadioUrlGuard.resolveRedirectUrl(base, "/v2/jazz.mp3"),
        )
        assertEquals(
            "https://origin.radio.example/channels/next.mp3",
            WorldRadioUrlGuard.resolveRedirectUrl(base, "next.mp3"),
        )
        // RFC 3986 Section 5.2.2: query-only reference MUST preserve the last path segment ("/channels/jazz.mp3").
        assertEquals(
            "https://origin.radio.example/channels/jazz.mp3?token=abc",
            WorldRadioUrlGuard.resolveRedirectUrl(base, "?token=abc"),
        )
        // RFC 3986 Section 5.2.3: empty-path base URI + relative path must insert leading slash.
        assertEquals(
            "https://origin.radio.example/live.mp3",
            WorldRadioUrlGuard.resolveRedirectUrl("https://origin.radio.example", "live.mp3"),
        )
        assertEquals(
            "https://cdn.radio.example/live.mp3",
            WorldRadioUrlGuard.resolveRedirectUrl(base, "//cdn.radio.example/live.mp3"),
        )

        val blockedLocations = listOf(
            "",
            "   ",
            "http://cdn.radio.example/downgrade.mp3",
            "file:///etc/passwd",
            "ftp://93.184.216.34/stream.mp3",
            "https://127.0.0.1:48210/companion/v1/info",
            "https://[::1]:8443/secret",
            "https://localhost:8443/stream",
            "https://10.0.0.1/internal",
            "https://172.16.0.1/internal",
            "https://192.168.1.1/router",
            "https://169.254.169.254/latest/meta-data/",
            "https://100.64.0.1/tailscale",
            "https://100.100.100.200/latest/meta-data/",
            "https://[::ffff:127.0.0.1]/secret",
            "https://[::ffff:169.254.169.254]/latest/",
            "https://[64:ff9b::7f00:1]/secret",
            "https://[fc00::1]/internal",
            "https://[fd00:ec2::254]/latest/",
            "https://[fe80::1]/link-local",
            "https://metadata.google.internal/computeMetadata/v1/",
            "https://mac-mini.local/stream",
            "https://service.internal/stream",
            "https://host.invalid/stream",
            "https://origin.radio.example../stream",
            "https://user:secret@cdn.radio.example/live.mp3",
            "https://@cdn.radio.example/live.mp3",
            "https://0177.0.0.1/stream",
            "https://2130706433/stream",
            "https://0x7f000001/stream",
            "https://127.1/stream",
            "//127.0.0.1:48210/companion/v1/info",
            "//169.254.169.254/latest/meta-data/",
            "https://cdn.radio.example/live.mp3\r\nX-Injected: 1",
            "https://cdn.radio.example\\@127.0.0.1/stream",
            "https://cdn.radio.example/" + "a".repeat(WorldRadioUrlGuard.MAX_STREAM_URL_BYTES),
        )
        for (bad in blockedLocations) {
            assertNull("Expected redirect guard to reject $bad", WorldRadioUrlGuard.resolveRedirectUrl(base, bad))
        }
    }

    @Test
    fun `validateResolvedAddresses blocks non-public IPs mixed responses zoned IPv6 and enforces narrow TUN Fake-IP`() {
        val pubV4 = InetAddress.getByAddress("radio.example.com", byteArrayOf(93, 184.toByte(), 216.toByte(), 34))
        val pubV6 = InetAddress.getByName("2606:2800:220:1:248:1893:25c8:1946")

        // Dual-stack public answers pass and prefer IPv4 ahead of IPv6.
        val ordered = WorldRadioUrlGuard.validateResolvedAddresses(
            hostname = "radio.example.com",
            addresses = listOf(pubV6, pubV4),
            airGapped = false,
            hasActiveTunFakeIp = { false },
        )
        assertEquals(listOf(pubV4, pubV6), ordered)

        // Every private, loopback, link-local, IMDS, CGNAT, ULA, NAT64, multicast, or unspecified IP fails closed.
        val disallowedIps = listOf(
            "127.0.0.1",
            "127.255.255.254",
            "0.0.0.0",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "169.254.169.254",
            "100.64.0.1",
            "100.100.100.200",
            "198.18.0.42",
            "224.0.0.1",
            "240.0.0.1",
            "::1",
            "::",
            "fc00::1",
            "fd00:ec2::254",
            "fe80::1",
            "64:ff9b::7f00:1",
            "ff02::1",
        )
        for (ip in disallowedIps) {
            val addr = InetAddress.getByName(ip)
            assertFalse("Expected isPublicInetAddress=false for $ip", WorldRadioUrlGuard.isPublicInetAddress(addr))
            val ex = assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses(
                    hostname = "rebind.example.com",
                    addresses = listOf(addr),
                    airGapped = false,
                    hasActiveTunFakeIp = { false },
                )
            }
            assertEquals("Expected SSRF_BLOCKED for $ip", WorldRadioBlockReason.SSRF_BLOCKED, ex.reason)

            // Mixed [public, disallowed] response MUST fail closed (never silently connect with poisoned DNS).
            val mixedEx = assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses(
                    hostname = "mixed.example.com",
                    addresses = listOf(pubV4, addr),
                    airGapped = false,
                    hasActiveTunFakeIp = { false },
                )
            }
            assertEquals("Expected mixed response SSRF_BLOCKED for $ip", WorldRadioBlockReason.SSRF_BLOCKED, mixedEx.reason)
        }

        // IPv4-mapped IPv6 ::ffff:127.0.0.1 raw 16-byte address is blocked fail-closed.
        val mappedLoopbackBytes = byteArrayOf(
            0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
            0xff.toByte(), 0xff.toByte(),
            127, 0, 0, 1,
        )
        val mappedLoopback = Inet6Address.getByAddress("mapped.example.com", mappedLoopbackBytes, 0)
        assertFalse(WorldRadioUrlGuard.isPublicInetAddress(mappedLoopback))
        assertEquals(
            WorldRadioBlockReason.SSRF_BLOCKED,
            assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses("mapped.example.com", listOf(mappedLoopback))
            }.reason,
        )

        // Zoned public IPv6 address is rejected fail-closed.
        val zonedPublicV6 = Inet6Address.getByAddress("zoned.example.com", pubV6.address, 2)
        assertFalse(WorldRadioUrlGuard.isPublicInetAddress(zonedPublicV6))
        assertEquals(
            WorldRadioBlockReason.SSRF_BLOCKED,
            assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses("zoned.example.com", listOf(zonedPublicV6))
            }.reason,
        )

        // Empty DNS result fails closed.
        assertEquals(
            WorldRadioBlockReason.SSRF_BLOCKED,
            assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses("empty.example.com", emptyList())
            }.reason,
        )

        // Air-Gap blocks even valid public IPs.
        assertEquals(
            WorldRadioBlockReason.AIR_GAPPED,
            assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses(
                    hostname = "radio.example.com",
                    addresses = listOf(pubV4),
                    airGapped = true,
                    hasActiveTunFakeIp = { true },
                )
            }.reason,
        )

        // Narrow TUN Fake-IP (198.18.0.0/15): allowed ONLY for public domains when TUN interface is active & Air-Gap OFF.
        val fakeIp = InetAddress.getByAddress("ice1.somafm.com", byteArrayOf(198.toByte(), 18, 0, 42))
        assertTrue(WorldRadioUrlGuard.isTunFakeIpAddress(fakeIp))
        val tunAllowed = WorldRadioUrlGuard.validateResolvedAddresses(
            hostname = "ice1.somafm.com",
            addresses = listOf(fakeIp),
            airGapped = false,
            hasActiveTunFakeIp = { true },
        )
        assertEquals(listOf(fakeIp), tunAllowed)

        // TUN Fake-IP denied when Air-Gap is ON.
        assertEquals(
            WorldRadioBlockReason.AIR_GAPPED,
            assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses(
                    hostname = "ice1.somafm.com",
                    addresses = listOf(fakeIp),
                    airGapped = true,
                    hasActiveTunFakeIp = { true },
                )
            }.reason,
        )

        // Literal 198.18.0.42 is ALWAYS denied even when TUN interface is active.
        assertEquals(
            WorldRadioBlockReason.SSRF_BLOCKED,
            assertBlocked {
                WorldRadioUrlGuard.validateResolvedAddresses(
                    hostname = "198.18.0.42",
                    addresses = listOf(fakeIp),
                    airGapped = false,
                    hasActiveTunFakeIp = { true },
                )
            }.reason,
        )
    }

    @Test
    fun `production stream client enforces NO_PROXY disabled auto redirects NO_COOKIES MODERN_TLS and GuardedDns`() {
        val prod = WorldRadioHttpStreamClient.createProduction()
        assertEquals(NetProxy.NO_PROXY, prod.client.proxy)
        assertFalse(prod.client.followRedirects)
        assertFalse(prod.client.followSslRedirects)
        assertEquals(CookieJar.NO_COOKIES, prod.client.cookieJar)
        assertEquals(listOf(ConnectionSpec.MODERN_TLS), prod.client.connectionSpecs)
        assertTrue(prod.client.dns is GuardedWorldRadioDns)
    }

    @Test
    fun `real TLS stream follows safe multi-hop redirects preserves ICY headers and strips credentials`() {
        val observedRequests = CopyOnWriteArrayList<CapturedHttpRequest>()
        val server = startLocalTlsServer { req ->
            observedRequests.add(req)
            when (req.path) {
                "/play" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf(
                        "Location" to "?token=ok",
                        "Set-Cookie" to "session=should-be-ignored; Path=/",
                    ),
                )
                "/play?token=ok" -> LocalTlsReply(
                    statusLine = "307 Temporary Redirect",
                    headers = mapOf("Location" to "https://cdn.radio.test:${req.serverPort}/stream.mp3"),
                )
                "/stream.mp3" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf(
                        "Content-Type" to "audio/mpeg",
                        "icy-metaint" to "8192",
                        "icy-name" to "Tokyo Late Jazz",
                    ),
                    body = "AUDIO_FRAME_OK".toByteArray(StandardCharsets.UTF_8),
                )
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf(
                    "origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                    "cdn.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                ),
            )
            val opened = streamClient.openStream(
                url = "https://origin.radio.test:${server.port}/play",
                requestHeaders = mapOf(
                    "Authorization" to "Bearer top-secret-token",
                    "Cookie" to "teamhub_session=secret-cookie",
                    "Proxy-Authorization" to "Basic secret",
                ),
            )
            opened.use { stream ->
                val resp = stream.response
                assertEquals(200, resp.code)
                assertEquals("https://cdn.radio.test:${server.port}/stream.mp3", stream.finalUrl)
                assertEquals("8192", resp.header("icy-metaint"))
                assertEquals("Tokyo Late Jazz", resp.header("icy-name"))
                assertEquals("AUDIO_FRAME_OK", resp.body?.string())
            }

            assertEquals(3, observedRequests.size)
            assertEquals("/play", observedRequests[0].path)
            assertEquals("/play?token=ok", observedRequests[1].path)
            assertEquals("/stream.mp3", observedRequests[2].path)

            for (req in observedRequests) {
                assertEquals("1", req.headers["icy-metadata"])
                assertEquals(WorldRadioHttpStreamClient.DEFAULT_USER_AGENT, req.headers["user-agent"])
                assertEquals("identity", req.headers["accept-encoding"])
                assertNull("Authorization must never be forwarded", req.headers["authorization"])
                assertNull("Cookie must never be forwarded", req.headers["cookie"])
                assertNull("Proxy-Authorization must never be forwarded", req.headers["proxy-authorization"])
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `real TLS stream blocks same-protocol HTTPS redirects to loopback IMDS private IP credentials and HTTP downgrade`() {
        val trapHits = AtomicInteger(0)
        val trapServer = startLocalTlsServer {
            trapHits.incrementAndGet()
            LocalTlsReply(statusLine = "200 OK", body = "INTERNAL_SECRET".toByteArray(StandardCharsets.UTF_8))
        }
        val redirectTargets = listOf(
            "301 Moved Permanently" to "https://127.0.0.1:${trapServer.port}/companion/v1/info",
            "302 Found" to "https://[::1]:${trapServer.port}/secret",
            "303 See Other" to "https://169.254.169.254/latest/meta-data/",
            "307 Temporary Redirect" to "https://192.168.1.1/admin",
            "308 Permanent Redirect" to "https://10.0.0.1/internal",
            "302 Found" to "https://user:secret@cdn.radio.test:${trapServer.port}/stream.mp3",
            "302 Found" to "http://cdn.radio.test:${trapServer.port}/downgrade.mp3",
            "302 Found" to "//127.0.0.1:${trapServer.port}/proto-relative-ssrf",
            "302 Found" to "https://metadata.google.internal/computeMetadata/v1/",
            // Redirect to a public-looking hostname whose DNS resolves to 127.0.0.1 (DNS rebinding / nip.io).
            "302 Found" to "https://rebind.radio.test:${trapServer.port}/secret",
        )
        val currentRedirect = AtomicInteger(0)
        val originServer = startLocalTlsServer {
            val (status, location) = redirectTargets[currentRedirect.get()]
            LocalTlsReply(statusLine = status, headers = mapOf("Location" to location))
        }

        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = originServer.port,
                dnsOverrides = mapOf(
                    "origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                    "cdn.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                    "rebind.radio.test" to listOf(InetAddress.getByName("127.0.0.1")),
                ),
            )

            for (idx in redirectTargets.indices) {
                currentRedirect.set(idx)
                val (status, loc) = redirectTargets[idx]
                val ex = assertBlocked {
                    streamClient.openStream("https://origin.radio.test:${originServer.port}/start-$idx")
                }
                assertEquals(
                    "Expected SSRF_BLOCKED for $status -> $loc",
                    WorldRadioBlockReason.SSRF_BLOCKED,
                    ex.reason,
                )
            }
            assertEquals("Secret loopback trap server must NEVER be contacted", 0, trapHits.get())
        } finally {
            originServer.close()
            trapServer.close()
        }
    }

    @Test
    fun `real TLS stream enforces max 5 redirects and rejects disallowed HTTP methods before DNS`() {
        val hopHits = AtomicInteger(0)
        val server = startLocalTlsServer { req ->
            val n = hopHits.incrementAndGet()
            LocalTlsReply(
                statusLine = "302 Found",
                headers = mapOf("Location" to "https://origin.radio.test:${req.serverPort}/hop-$n"),
            )
        }
        val dnsLookups = AtomicInteger(0)
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
                onDnsLookup = { dnsLookups.incrementAndGet() },
            )

            // Disallowed POST method fails closed before DNS or TCP.
            val postEx = assertBlocked {
                streamClient.openStream("https://origin.radio.test:${server.port}/hop-0", method = "POST")
            }
            assertEquals(WorldRadioBlockReason.SSRF_BLOCKED, postEx.reason)
            assertEquals(0, dnsLookups.get())
            assertEquals(0, hopHits.get())

            // Exceeding MAX_REDIRECTS (5) aborts on the 6th redirect response.
            val loopEx = assertBlocked {
                streamClient.openStream("https://origin.radio.test:${server.port}/hop-0")
            }
            assertEquals(WorldRadioBlockReason.TOO_MANY_REDIRECTS, loopEx.reason)
            assertEquals(WorldRadioHttpStreamClient.MAX_REDIRECTS + 1, hopHits.get())
        } finally {
            server.close()
        }
    }

    @Test
    fun `air-gap mode blocks initial dial mid-redirect hop and survives playback bus reset`() {
        val airGapped = AtomicBoolean(true)
        val dnsLookups = AtomicInteger(0)
        val originHits = AtomicInteger(0)
        val finalHits = AtomicInteger(0)

        val server = startLocalTlsServer { req ->
            when (req.path) {
                "/hop0" -> {
                    originHits.incrementAndGet()
                    // Flip Air-Gap ON mid-redirect right as hop 0 responds!
                    airGapped.set(true)
                    LocalTlsReply(
                        statusLine = "302 Found",
                        headers = mapOf("Location" to "https://cdn.radio.test:${req.serverPort}/final.mp3"),
                    )
                }
                "/final.mp3" -> {
                    finalHits.incrementAndGet()
                    LocalTlsReply(statusLine = "200 OK", body = "SHOULD_NOT_REACH".toByteArray(StandardCharsets.UTF_8))
                }
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                isAirGapped = { airGapped.get() },
                dnsOverrides = mapOf(
                    "origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                    "cdn.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                ),
                onDnsLookup = { dnsLookups.incrementAndGet() },
            )

            // 1. Initial open blocked while Air-Gap is ON (0 DNS lookups, 0 TCP connections).
            val initialEx = assertBlocked {
                streamClient.openStream("https://origin.radio.test:${server.port}/hop0")
            }
            assertEquals(WorldRadioBlockReason.AIR_GAPPED, initialEx.reason)
            assertEquals(0, dnsLookups.get())
            assertEquals(0, originHits.get())

            // 2. Mid-redirect Air-Gap activation blocks hop 1 before dialing cdn.radio.test.
            airGapped.set(false)
            val midEx = assertBlocked {
                streamClient.openStream("https://origin.radio.test:${server.port}/hop0")
            }
            assertEquals(WorldRadioBlockReason.AIR_GAPPED, midEx.reason)
            assertEquals(1, originHits.get())
            assertEquals(0, finalHits.get())

            // 3. WorldRadioPlaybackBus air-gap state fires cancel listener immediately and survives reset().
            val cancelTriggered = AtomicInteger(0)
            val listener: () -> Unit = { cancelTriggered.incrementAndGet() }
            WorldRadioPlaybackBus.setAirGapCancelListener(listener)
            WorldRadioPlaybackBus.setAirGapped(true)
            assertTrue(WorldRadioPlaybackBus.isAirGapped())
            assertEquals(1, cancelTriggered.get())

            WorldRadioPlaybackBus.reset()
            assertTrue("Air-Gap flag must survive MediaSessionService destroy/reset", WorldRadioPlaybackBus.isAirGapped())

            WorldRadioPlaybackBus.clearAirGapCancelListener(listener)
            WorldRadioPlaybackBus.setAirGapped(false)
            assertFalse(WorldRadioPlaybackBus.isAirGapped())
        } finally {
            server.close()
        }
    }

    @Test
    fun `real TLS stream supports HEAD Range allowGzip and stops redirect chain immediately when canceled`() {
        val observed = CopyOnWriteArrayList<CapturedHttpRequest>()
        val canceled = AtomicBoolean(false)
        val cancelHop1Hits = AtomicInteger(0)

        val server = startLocalTlsServer { req ->
            observed.add(req)
            when (req.path) {
                "/range-check" -> LocalTlsReply(
                    statusLine = "206 Partial Content",
                    headers = mapOf("Content-Range" to "bytes 10-15/20"),
                    body = "123456".toByteArray(StandardCharsets.UTF_8),
                )
                "/head-check" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "application/vnd.apple.mpegurl"),
                )
                "/cancel-hop0" -> {
                    canceled.set(true)
                    LocalTlsReply(
                        statusLine = "302 Found",
                        headers = mapOf("Location" to "https://cdn.radio.test:${req.serverPort}/cancel-hop1"),
                    )
                }
                "/cancel-hop1" -> {
                    cancelHop1Hits.incrementAndGet()
                    LocalTlsReply(statusLine = "200 OK")
                }
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf(
                    "origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                    "cdn.radio.test" to listOf(SYNTHETIC_PUBLIC_IP),
                ),
            )

            // Range + allowGzip=true omits Accept-Encoding: identity and forwards Range.
            val ranged = streamClient.openStream(
                url = "https://origin.radio.test:${server.port}/range-check",
                allowGzip = true,
                rangeHeader = "bytes=10-15",
            )
            ranged.use { stream ->
                val resp = stream.response
                assertEquals(206, resp.code)
                assertEquals("123456", resp.body?.string())
            }
            assertEquals("bytes=10-15", observed.last().headers["range"])
            assertFalse("allowGzip=true must not force identity", observed.last().headers["accept-encoding"] == "identity")

            // HEAD method is allowed for playlist/stream probes.
            val head = streamClient.openStream(
                url = "https://origin.radio.test:${server.port}/head-check",
                method = "HEAD",
            )
            head.use { stream ->
                assertEquals(200, stream.response.code)
            }
            assertEquals("HEAD", observed.last().method)

            // Cancellation flipping mid-redirect prevents hop 1 from ever executing.
            canceled.set(false)
            try {
                streamClient.openStream(
                    url = "https://origin.radio.test:${server.port}/cancel-hop0",
                    isCancelled = { canceled.get() },
                )
                fail("Expected InterruptedIOException when canceled mid-redirect")
            } catch (_: java.io.InterruptedIOException) {
                // Expected.
            }
            assertEquals("Canceled redirect must never dial hop 1", 0, cancelHop1Hits.get())
        } finally {
            server.close()
        }
    }

    @Test
    fun `air-gap cancelAll immediately aborts an already-opened live streaming socket blocked in read`() {
        val releaseServer = CountDownLatch(1)
        val server = startRawLocalTlsServer(allowClientCancellationIo = true) { _, out ->
            // Write HTTP 200 streaming headers and 5 bytes, then stall like an infinite live radio stream.
            out.write(
                ("HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nConnection: close\r\n\r\nAUDIO")
                    .toByteArray(StandardCharsets.US_ASCII),
            )
            out.flush()
            releaseServer.await(5, TimeUnit.SECONDS)
        }

        val armedForBlockingRead = AtomicBoolean(false)
        val blockingReadEntered = CountDownLatch(1)
        val triggerStarted = CountDownLatch(1)
        val triggerThread = Thread({
            triggerStarted.countDown()
            if (blockingReadEntered.await(5, TimeUnit.SECONDS)) {
                server.markActiveConnectionsCanceled()
                WorldRadioPlaybackBus.setAirGapped(true)
            }
        }, "airgap-trigger").apply { isDaemon = true }

        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                isAirGapped = WorldRadioPlaybackBus::isAirGapped,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
                onSocketReadEntered = {
                    if (armedForBlockingRead.compareAndSet(true, false)) {
                        blockingReadEntered.countDown()
                    }
                },
            )
            WorldRadioPlaybackBus.setAirGapCancelListener { streamClient.cancelAll() }

            streamClient.openStream("https://origin.radio.test:${server.port}/live").use { opened ->
                val bodyStream = opened.response.body!!.byteStream()
                val firstChunk = readFully(bodyStream, 5)
                assertEquals("AUDIO", String(firstChunk, StandardCharsets.US_ASCII))

                triggerThread.start()
                assertTrue("trigger thread failed to start", triggerStarted.await(2, TimeUnit.SECONDS))
                val startNs = System.nanoTime()
                // Arm read-entry signal right before entering the blocking read (zero sleep timing assumptions).
                armedForBlockingRead.set(true)

                try {
                    bodyStream.read(ByteArray(16))
                    fail("Expected blocked live-stream read() to abort immediately when Air-Gap activates")
                } catch (_: java.io.IOException) {
                    val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
                    assertTrue(
                        "Expected immediate Air-Gap socket cancellation (<1500ms), took ${elapsedMs}ms",
                        elapsedMs < 1_500L,
                    )
                }
            }
        } finally {
            blockingReadEntered.countDown()
            releaseServer.countDown()
            server.close()
            runCatching { triggerThread.join(2_000L) }
            assertFalse("Air-Gap trigger thread must terminate cleanly", triggerThread.isAlive)
        }
    }

    @Test
    fun `dot-segment and duplicate-slash redirects normalize getUri and preserve significant empty path segments`() {
        val observedPaths = CopyOnWriteArrayList<String>()
        val server = startLocalTlsServer { req ->
            observedPaths.add(req.path)
            when (req.path) {
                "/start-playlist" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "/jazz/live/.."),
                )
                "/jazz/" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "application/vnd.apple.mpegurl"),
                    body = "#EXTM3U\nseg.ts\n".toByteArray(StandardCharsets.UTF_8),
                )
                "/start-chain-dot" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "/jazz/chain/live/.."),
                )
                "/jazz/chain/" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "stream.aac"),
                )
                "/jazz/chain/stream.aac" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "audio/aac"),
                    body = "AAC_OK".toByteArray(StandardCharsets.UTF_8),
                )
                "/a//b/file.m3u8" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "next.ts"),
                )
                "/a//b/next.ts" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "video/mp2t"),
                    body = "SEG1_OK".toByteArray(StandardCharsets.UTF_8),
                )
                "/a/file.m3u8" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "b//seg.ts"),
                )
                "/a/b//seg.ts" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "video/mp2t"),
                    body = "SEG2_OK".toByteArray(StandardCharsets.UTF_8),
                )
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            // Direct unit checks for empty path segment preservation (P3-3).
            assertEquals(
                "https://origin.radio.example/a//b/next.ts",
                WorldRadioUrlGuard.resolveRedirectUrl("https://origin.radio.example/a//b/file.m3u8", "next.ts"),
            )
            assertEquals(
                "https://origin.radio.example/a/b//seg.ts",
                WorldRadioUrlGuard.resolveRedirectUrl("https://origin.radio.example/a/file.m3u8", "b//seg.ts"),
            )

            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Case 1: Redirect to /jazz/live/.. updates DataSource.getUri() to normalized /jazz/.
            val ds1 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val len = ds1.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/start-playlist")))
                assertEquals("#EXTM3U\nseg.ts\n".length.toLong(), len)
                assertEquals("https://origin.radio.test:${server.port}/jazz/", ds1.uri?.toString())
            } finally {
                ds1.close()
            }

            // Case 2: Redirect to /jazz/chain/live/.. followed by relative stream.aac resolves to /jazz/chain/stream.aac.
            val ds2 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val len = ds2.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/start-chain-dot")))
                assertEquals(6L, len)
                assertEquals("https://origin.radio.test:${server.port}/jazz/chain/stream.aac", ds2.uri?.toString())
                assertEquals("AAC_OK", String(readFullyFromDataSource(ds2, 6), StandardCharsets.UTF_8))
            } finally {
                ds2.close()
            }
            assertTrue("/jazz/chain/stream.aac" in observedPaths)
            assertFalse(observedPaths.any { it.contains("/live/") })

            // Case 3: Duplicate-slash base /a//b/file.m3u8 + next.ts preserves // -> /a//b/next.ts.
            val ds3 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val len = ds3.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a//b/file.m3u8")))
                assertEquals(7L, len)
                assertEquals("https://origin.radio.test:${server.port}/a//b/next.ts", ds3.uri?.toString())
                assertEquals("SEG1_OK", String(readFullyFromDataSource(ds3, 7), StandardCharsets.UTF_8))
            } finally {
                ds3.close()
            }
            assertTrue("/a//b/next.ts" in observedPaths)

            // Case 4: Relative Location b//seg.ts from /a/file.m3u8 preserves // -> /a/b//seg.ts.
            val ds4 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val len = ds4.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a/file.m3u8")))
                assertEquals(7L, len)
                assertEquals("https://origin.radio.test:${server.port}/a/b//seg.ts", ds4.uri?.toString())
                assertEquals("SEG2_OK", String(readFullyFromDataSource(ds4, 7), StandardCharsets.UTF_8))
            } finally {
                ds4.close()
            }
            assertTrue("/a/b//seg.ts" in observedPaths)
        } finally {
            server.close()
        }
    }

    @Test
    fun `closing or superseded open cannot corrupt current transfer state or newer open response`() {
        val server = startLocalTlsServer(allowClientCancellationIo = true) { req ->
            when (req.path) {
                "/first" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "audio/mpeg"),
                    body = "FIRST6".toByteArray(StandardCharsets.UTF_8),
                )
                "/second" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "audio/mpeg"),
                    body = "SECOND_STREAM".toByteArray(StandardCharsets.UTF_8),
                )
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Scenario 1: close() fires between open() start (onTransferInitializing) and network open.
            val dsInitRace = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val initEvents = CopyOnWriteArrayList<String>()
            dsInitRace.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    initEvents.add("init")
                    dsInitRace.close()
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    initEvents.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    initEvents.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    initEvents.add("end")
                }
            })
            try {
                dsInitRace.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/first")))
                fail("Expected close() during open initialization to abort open()")
            } catch (_: HttpDataSource.HttpDataSourceException) {
                // Expected.
            }
            assertEquals("Aborted init must never fire start or orphan end", listOf("init"), initEvents)
            assertNull(dsInitRace.uri)
            assertEquals(-1, dsInitRace.responseCode)

            // Scenario 2: Open A pauses inside uriParser; close() returns; Open B succeeds on /second (13 bytes);
            // Open A resumes and MUST NOT overwrite B's URI/status/stream or disrupt B's reads.
            val openAEnteredParser = CountDownLatch(1)
            val releaseOpenA = CountDownLatch(1)
            val dsSuperseded = WorldRadioHttpDataSource(
                streamClient = streamClient,
                uriParser = { raw ->
                    if (raw.endsWith("/first")) {
                        openAEnteredParser.countDown()
                        assertTrue("Timed out waiting to release open A", releaseOpenA.await(5, TimeUnit.SECONDS))
                    }
                    JvmTestUri.of(raw)
                },
            )
            val openAResult = AtomicReference<Throwable?>(null)
            val openAThread = Thread({
                try {
                    dsSuperseded.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/first")))
                } catch (t: Throwable) {
                    openAResult.set(t)
                }
            }, "superseded-open-a").apply { isDaemon = true }

            openAThread.start()
            try {
                assertTrue("Open A did not reach uriParser", openAEnteredParser.await(5, TimeUnit.SECONDS))
                server.markActiveConnectionsCanceled()
                dsSuperseded.close()

                val lenB = dsSuperseded.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/second")))
                assertEquals(13L, lenB)
                assertEquals(200, dsSuperseded.responseCode)
                assertEquals("https://origin.radio.test:${server.port}/second", dsSuperseded.uri?.toString())

                // Release superseded Open A and wait for it to fail cleanly without touching B.
                releaseOpenA.countDown()
                openAThread.join(5_000L)
                assertFalse("Open A thread must terminate cleanly", openAThread.isAlive)
                assertTrue(
                    "Superseded Open A must fail with HttpDataSourceException, got ${openAResult.get()}",
                    openAResult.get() is HttpDataSource.HttpDataSourceException,
                )

                // Verify Open B's URI, status code, and full 13-byte body are completely intact!
                assertEquals(200, dsSuperseded.responseCode)
                assertEquals("https://origin.radio.test:${server.port}/second", dsSuperseded.uri?.toString())
                assertEquals("SECOND_STREAM", String(readFullyFromDataSource(dsSuperseded, 13), StandardCharsets.UTF_8))
                assertEquals(C.RESULT_END_OF_INPUT, dsSuperseded.read(ByteArray(4), 0, 4))
            } finally {
                releaseOpenA.countDown()
                dsSuperseded.close()
                openAThread.join(2_000L)
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `cross-thread close awaited inside callbacks never deadlocks and sync close stops bytes batch`() {
        val server = startLocalTlsServer(allowClientCancellationIo = true) {
            LocalTlsReply(
                statusLine = "200 OK",
                headers = mapOf("Content-Type" to "audio/mpeg"),
                body = "0123456789ABCDEF".toByteArray(StandardCharsets.UTF_8),
            )
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Scenario A: Listener #1 dispatches close() onto another thread and JOINS it inside onTransferStart.
            // Must NOT deadlock; close() returns promptly; strict init -> start -> end order preserved.
            val dsStartClose = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val startEvents1 = CopyOnWriteArrayList<String>()
            val startEvents2 = CopyOnWriteArrayList<String>()
            dsStartClose.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    startEvents1.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    startEvents1.add("start")
                    val closerDone = CountDownLatch(1)
                    val closerErr = AtomicReference<Throwable?>(null)
                    val t = Thread({
                        try {
                            server.markActiveConnectionsCanceled()
                            dsStartClose.close()
                        } catch (e: Throwable) {
                            closerErr.set(e)
                        } finally {
                            closerDone.countDown()
                        }
                    }, "join-close-in-start")
                    t.start()
                    assertTrue("close() deadlocked waiting for in-flight onTransferStart", closerDone.await(5, TimeUnit.SECONDS))
                    t.join(2_000L)
                    assertNull(closerErr.get())
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    startEvents1.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    startEvents1.add("end")
                }
            })
            dsStartClose.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    startEvents2.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    startEvents2.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    startEvents2.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    startEvents2.add("end")
                }
            })
            try {
                dsStartClose.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/audio")))
                fail("Expected open() to abort after cross-thread close() inside onTransferStart")
            } catch (_: HttpDataSource.HttpDataSourceException) {
                // Expected.
            }
            assertEquals(listOf("init", "start", "end"), startEvents1)
            assertEquals("Listener #2 must not receive start after close() or an orphan end", listOf("init"), startEvents2)

            // Scenario B: Listener #1 dispatches close() onto another thread and JOINS it inside onBytesTransferred.
            val dsBytesClose = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val bytesEvents1 = CopyOnWriteArrayList<String>()
            val bytesEvents2 = CopyOnWriteArrayList<String>()
            dsBytesClose.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    bytesEvents1.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    bytesEvents1.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    bytesEvents1.add("bytes")
                    val closerDone = CountDownLatch(1)
                    val closerErr = AtomicReference<Throwable?>(null)
                    val t = Thread({
                        try {
                            server.markActiveConnectionsCanceled()
                            dsBytesClose.close()
                        } catch (e: Throwable) {
                            closerErr.set(e)
                        } finally {
                            closerDone.countDown()
                        }
                    }, "join-close-in-bytes")
                    t.start()
                    assertTrue("close() deadlocked waiting for in-flight onBytesTransferred", closerDone.await(5, TimeUnit.SECONDS))
                    t.join(2_000L)
                    assertNull(closerErr.get())
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    bytesEvents1.add("end")
                }
            })
            dsBytesClose.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    bytesEvents2.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    bytesEvents2.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    bytesEvents2.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    bytesEvents2.add("end")
                }
            })
            dsBytesClose.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/audio")))
            val bBuf = ByteArray(4)
            dsBytesClose.read(bBuf, 0, bBuf.size)
            assertEquals(C.RESULT_END_OF_INPUT, dsBytesClose.read(bBuf, 0, bBuf.size))
            assertEquals(listOf("init", "start", "bytes", "end"), bytesEvents1)
            assertEquals("Listener #2 must not receive bytes after close() and must still get paired end", listOf("init", "start", "end"), bytesEvents2)

            // Scenario C: Synchronous re-entrant close() by Listener A inside onBytesTransferred stops B from
            // receiving bytes after close() returns, and delivers paired end strictly once to both A and B.
            val dsSyncClose = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val syncEventsA = CopyOnWriteArrayList<String>()
            val syncEventsB = CopyOnWriteArrayList<String>()
            dsSyncClose.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    syncEventsA.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    syncEventsA.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    syncEventsA.add("bytes")
                    server.markActiveConnectionsCanceled()
                    dsSyncClose.close()
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    syncEventsA.add("end")
                }
            })
            dsSyncClose.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    syncEventsB.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    syncEventsB.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    syncEventsB.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    syncEventsB.add("end")
                }
            })
            dsSyncClose.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/audio")))
            dsSyncClose.read(ByteArray(4), 0, 4)
            dsSyncClose.close() // Idempotent second close must not emit duplicate end.
            assertEquals(listOf("init", "start", "bytes", "end"), syncEventsA)
            assertEquals(listOf("init", "start", "end"), syncEventsB)
        } finally {
            server.close()
        }
    }

    @Test
    fun `throwing listener isolates other listeners preserves exact start-end pairing and propagates first error`() {
        val server = startLocalTlsServer(allowClientCancellationIo = true) {
            LocalTlsReply(
                statusLine = "200 OK",
                headers = mapOf("Content-Type" to "audio/mpeg"),
                body = "0123456789ABCDEF".toByteArray(StandardCharsets.UTF_8),
            )
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // (a1) Listener A throws in onTransferStart (no sync close): B receives start AND paired end once,
            // even when caller also closes in finally; A's exception propagates.
            val dsStartThrow = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val bStartThrow = CopyOnWriteArrayList<String>()
            val boomStart = IllegalStateException("boom-start")
            dsStartThrow.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    throw boomStart
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {}
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            })
            dsStartThrow.addTransferListener(recordingListener(bStartThrow))
            try {
                server.expectNextClientCancellation(4)
                dsStartThrow.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a1")))
                fail("Expected boomStart to propagate")
            } catch (ex: IllegalStateException) {
                assertEquals(boomStart, ex)
            } finally {
                dsStartThrow.close()
            }
            assertEquals(listOf("init", "start", "end"), bStartThrow)

            // (a2) Listener A closes synchronously then throws in onTransferStart: B never started -> NO orphan end!
            val dsStartCloseThrow = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val bStartCloseThrow = CopyOnWriteArrayList<String>()
            val boomStartClosed = IllegalStateException("boom-start-closed")
            dsStartCloseThrow.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    dsStartCloseThrow.close()
                    throw boomStartClosed
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {}
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            })
            dsStartCloseThrow.addTransferListener(recordingListener(bStartCloseThrow))
            try {
                dsStartCloseThrow.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a2")))
                fail("Expected boomStartClosed to propagate")
            } catch (ex: IllegalStateException) {
                assertEquals(boomStartClosed, ex)
            } finally {
                dsStartCloseThrow.close()
            }
            assertEquals("Listener B never started so must not receive orphan end", listOf("init"), bStartCloseThrow)

            // (b) Listener A throws in onBytesTransferred: B still receives bytes and paired end on close().
            val dsBytesThrow = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val bBytesThrow = CopyOnWriteArrayList<String>()
            val boomBytes = IllegalStateException("boom-bytes")
            dsBytesThrow.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    throw boomBytes
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            })
            dsBytesThrow.addTransferListener(recordingListener(bBytesThrow))
            dsBytesThrow.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/b")))
            try {
                dsBytesThrow.read(ByteArray(4), 0, 4)
                fail("Expected boomBytes to propagate")
            } catch (ex: IllegalStateException) {
                assertEquals(boomBytes, ex)
            } finally {
                dsBytesThrow.close()
            }
            assertEquals(listOf("init", "start", "bytes", "end"), bBytesThrow)

            // (c) Listener A throws in onTransferEnd: B MUST still receive end strictly once, and boomEnd propagates.
            val dsEndThrow = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val bEndThrow = CopyOnWriteArrayList<String>()
            val boomEnd = IllegalStateException("boom-end")
            dsEndThrow.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {}
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    throw boomEnd
                }
            })
            dsEndThrow.addTransferListener(recordingListener(bEndThrow))
            dsEndThrow.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/c")))
            assertTrue(dsEndThrow.read(ByteArray(4), 0, 4) > 0)
            try {
                dsEndThrow.close()
                fail("Expected boomEnd to propagate")
            } catch (ex: IllegalStateException) {
                assertEquals(boomEnd, ex)
            }
            dsEndThrow.close() // Second close must be a no-op.
            assertEquals(listOf("init", "start", "bytes", "end"), bEndThrow)
        } finally {
            server.close()
        }
    }

    @Test
    fun `gzip responses decode cleanly on 200 and complete 206 member and reject partial 206 gzip slices fail-closed`() {
        val gzipSmall = gzipBytes("ABCDEF".toByteArray(StandardCharsets.US_ASCII))
        val largePlain = "A".repeat(256)
        val gzipLarge = gzipBytes(largePlain.toByteArray(StandardCharsets.US_ASCII))
        assertTrue("Expected gzipLarge (${gzipLarge.size}) < plain (${largePlain.length})", gzipLarge.size < largePlain.length)

        val server = startRawLocalTlsServer(allowClientCancellationIo = true) { reqLine, out ->
            when {
                reqLine.contains("/gzip-200") -> {
                    val hdr = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Length: ${gzipSmall.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(gzipSmall)
                    out.flush()
                }
                reqLine.contains("/gzip-206-complete-small") -> {
                    val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Range: bytes 0-${gzipSmall.size - 1}/${gzipSmall.size}\r\n" +
                        "Content-Length: ${gzipSmall.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(gzipSmall)
                    out.flush()
                }
                reqLine.contains("/gzip-206-complete-large") -> {
                    val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Range: bytes 0-${gzipLarge.size - 1}/${gzipLarge.size}\r\n" +
                        "Content-Length: ${gzipLarge.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(gzipLarge)
                    out.flush()
                }
                reqLine.contains("/gzip-206-partial-start") -> {
                    val slice = gzipSmall.copyOfRange(1, gzipSmall.size)
                    val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Range: bytes 1-${gzipSmall.size - 1}/${gzipSmall.size}\r\n" +
                        "Content-Length: ${slice.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(slice)
                    out.flush()
                }
                reqLine.contains("/gzip-206-partial-end") -> {
                    val slice = gzipSmall.copyOfRange(0, gzipSmall.size - 1)
                    val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Range: bytes 0-${gzipSmall.size - 2}/${gzipSmall.size}\r\n" +
                        "Content-Length: ${slice.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(slice)
                    out.flush()
                }
                reqLine.contains("/gzip-206-wildcard-total") -> {
                    val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Range: bytes 0-${gzipSmall.size - 1}/*\r\n" +
                        "Content-Length: ${gzipSmall.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(gzipSmall)
                    out.flush()
                }
                else -> {
                    out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                    out.flush()
                }
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // (a) HTTP 200 with FLAG_ALLOW_GZIP (OkHttp transparent gunzip -> no double-decode).
            val ds200 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec200 = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/gzip-200"))
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                assertEquals(C.LENGTH_UNSET.toLong(), ds200.open(spec200))
                assertEquals("ABCDEF", String(readAllFromDataSource(ds200), StandardCharsets.US_ASCII))
            } finally {
                ds200.close()
            }

            // (b1) HTTP 206 complete gzip member with FLAG_ALLOW_GZIP + Range -> decodes exact "ABCDEF" (not raw 0x1f 0x8b!).
            val ds206Small = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec206 = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/gzip-206-complete-small"))
                    .setPosition(0L)
                    .setLength(gzipSmall.size.toLong())
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                assertEquals(C.LENGTH_UNSET.toLong(), ds206Small.open(spec206))
                assertEquals("ABCDEF", String(readAllFromDataSource(ds206Small), StandardCharsets.US_ASCII))
            } finally {
                ds206Small.close()
            }

            // (b2) HTTP 206 complete gzip member whose decoded output (256 bytes) EXCEEDS compressed Range length:
            // bytesRemaining MUST NOT truncate decoded output at compressed length!
            val ds206Large = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec206Large = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/gzip-206-complete-large"))
                    .setPosition(0L)
                    .setLength(gzipLarge.size.toLong())
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                assertEquals(C.LENGTH_UNSET.toLong(), ds206Large.open(spec206Large))
                assertEquals(largePlain, String(readAllFromDataSource(ds206Large), StandardCharsets.US_ASCII))
            } finally {
                ds206Large.close()
            }

            // (c) Partial or wildcard-total 206 gzip slices MUST fail closed with typed HttpDataSourceException.
            server.expectNextClientCancellation(3)
            for (path in listOf("/gzip-206-partial-start", "/gzip-206-partial-end", "/gzip-206-wildcard-total")) {
                val dsPartial = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
                try {
                    val spec = DataSpec.Builder()
                        .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}$path"))
                        .setPosition(1L)
                        .setLength(C.LENGTH_UNSET.toLong())
                        .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                        .build()
                    dsPartial.open(spec)
                    fail("Expected partial/unverified gzip 206 at $path to fail closed")
                } catch (_: HttpDataSource.HttpDataSourceException) {
                    // Expected.
                } finally {
                    dsPartial.close()
                }
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `206 chunked Content-Range returns valid length and rejects overflowing reversed or impossible Content-Range`() {
        // Direct unit checks on shared overflow-safe Content-Range parser (P3-2).
        assertNull(WorldRadioHttpDataSource.parseContentRange("bytes 0-9223372036854775807/*"))
        assertNull(WorldRadioHttpDataSource.parseContentRange("bytes 10-5/16"))
        assertNull(WorldRadioHttpDataSource.parseContentRange("bytes 10-15/12"))
        assertEquals(6L, WorldRadioHttpDataSource.resolveUncompressedContentLength(null, "bytes 10-15/16"))
        assertEquals(C.LENGTH_UNSET.toLong(), WorldRadioHttpDataSource.resolveUncompressedContentLength(null, "bytes 0-9223372036854775807/*"))
        assertEquals(6L, WorldRadioHttpDataSource.resolveUncompressedContentLength("6", "bytes 0-9223372036854775807/*"))
        assertEquals(6L, WorldRadioHttpDataSource.resolveUncompressedContentLength("6", "bytes 10-5/16"))
        assertEquals(6L, WorldRadioHttpDataSource.resolveUncompressedContentLength("6", "bytes 10-15/12"))
        assertEquals(6L, WorldRadioHttpDataSource.resolveUncompressedContentLength("4", "bytes 10-15/16"))
        assertEquals(10L, WorldRadioHttpDataSource.resolveUncompressedContentLength("10", "bytes 10-15/16"))

        val server = startRawLocalTlsServer { reqLine, out ->
            val rawReply = when {
                reqLine.contains("/chunked-206-overflow") ->
                    "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Range: bytes 0-9223372036854775807/*\r\n" +
                        "Transfer-Encoding: chunked\r\n" +
                        "Connection: close\r\n\r\n" +
                        "6\r\nABCDEF\r\n0\r\n\r\n"
                reqLine.contains("/chunked-206-reversed") ->
                    "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Range: bytes 10-5/16\r\n" +
                        "Transfer-Encoding: chunked\r\n" +
                        "Connection: close\r\n\r\n" +
                        "6\r\nGHIJKL\r\n0\r\n\r\n"
                reqLine.contains("/chunked-206-bad-total") ->
                    "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Range: bytes 10-15/12\r\n" +
                        "Content-Length: 6\r\n" +
                        "Connection: close\r\n\r\n" +
                        "MNOPQR"
                reqLine.contains("/chunked-206-wildcard") ->
                    "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Range: bytes 10-15/*\r\n" +
                        "Transfer-Encoding: chunked\r\n" +
                        "Connection: close\r\n\r\n" +
                        "6\r\nUVWXYZ\r\n0\r\n\r\n"
                reqLine.contains("/chunked-206") ->
                    "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Range: bytes 10-15/16\r\n" +
                        "Transfer-Encoding: chunked\r\n" +
                        "Connection: close\r\n\r\n" +
                        "6\r\nABCDEF\r\n0\r\n\r\n"
                else ->
                    "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            }
            out.write(rawReply.toByteArray(StandardCharsets.US_ASCII))
            out.flush()
        }

        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Valid chunked 206 with Content-Range: bytes 10-15/16 returns 6L.
            val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                assertEquals(
                    6L,
                    ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/chunked-206"), 10L, C.LENGTH_UNSET.toLong())),
                )
                assertEquals("ABCDEF", String(readFullyFromDataSource(ds, 6), StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, ds.read(ByteArray(4), 0, 4))
            } finally {
                ds.close()
            }

            // Wildcard total size Content-Range: bytes 10-15/* also yields 6L.
            val dsWildcard = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                assertEquals(
                    6L,
                    dsWildcard.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/chunked-206-wildcard"), 10L, C.LENGTH_UNSET.toLong())),
                )
                assertEquals("UVWXYZ", String(readFullyFromDataSource(dsWildcard, 6), StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, dsWildcard.read(ByteArray(4), 0, 4))
            } finally {
                dsWildcard.close()
            }

            // Overflowing Content-Range (0-Long.MAX_VALUE/*) MUST fall back to LENGTH_UNSET and read all 6 bytes (never immediate EOF).
            val dsOverflow = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                assertEquals(
                    C.LENGTH_UNSET.toLong(),
                    dsOverflow.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/chunked-206-overflow"), 0L, C.LENGTH_UNSET.toLong())),
                )
                assertEquals("ABCDEF", String(readAllFromDataSource(dsOverflow), StandardCharsets.US_ASCII))
            } finally {
                dsOverflow.close()
            }

            // Reversed Content-Range (10-5/16) MUST fall back to LENGTH_UNSET and still read all 6 bytes.
            val dsReversed = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                assertEquals(
                    C.LENGTH_UNSET.toLong(),
                    dsReversed.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/chunked-206-reversed"), 10L, C.LENGTH_UNSET.toLong())),
                )
                assertEquals("GHIJKL", String(readAllFromDataSource(dsReversed), StandardCharsets.US_ASCII))
            } finally {
                dsReversed.close()
            }

            // Impossible total (10-15/12) MUST ignore Content-Range and fall back to valid Content-Length: 6.
            val dsBadTotal = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                assertEquals(
                    6L,
                    dsBadTotal.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/chunked-206-bad-total"), 10L, C.LENGTH_UNSET.toLong())),
                )
                assertEquals("MNOPQR", String(readFullyFromDataSource(dsBadTotal, 6), StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, dsBadTotal.read(ByteArray(4), 0, 4))
            } finally {
                dsBadTotal.close()
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `air-gap ambient station denial and metadata teardown preserve ambient timer and clear stale icyTitle`() {
        val sampleStation = WorldRadioStation(
            stationUuid = "st-tokyo-jazz",
            name = "Tokyo Late Jazz",
            city = "Tokyo",
            country = "Japan",
            countryCode = "JP",
            url = "https://stream.example.jp/jazz.mp3",
            httpsReady = true,
        )

        // 1. Online + IDLE -> Air-Gap ON (OFFLINE_BLOCKED) -> Air-Gap OFF returns cleanly to IDLE.
        val onlineIdle = WorldRadioUiState(
            isOnline = true,
            airGappedMode = false,
            ambientPlaying = false,
            playbackStatus = WorldRadioPlaybackStatus.IDLE,
            playbackReason = WorldRadioPlaybackReason.NONE,
            networkMode = WorldRadioNetworkMode.IDLE,
        )
        val airGapped = WorldRadioPlaybackMachine.applyAirGappedMode(onlineIdle, enabled = true)
        assertTrue(airGapped.airGappedMode)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, airGapped.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.OFFLINE_AIRGAPPED, airGapped.playbackReason)
        assertEquals(WorldRadioNetworkMode.OFFLINE_BLOCKED, airGapped.networkMode)

        val restoredOnline = WorldRadioPlaybackMachine.applyAirGappedMode(airGapped, enabled = false)
        assertFalse(restoredOnline.airGappedMode)
        assertEquals(WorldRadioPlaybackStatus.IDLE, restoredOnline.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, restoredOnline.playbackReason)
        assertEquals(WorldRadioNetworkMode.IDLE, restoredOnline.networkMode)

        // 2. Offline -> Air-Gap ON -> Air-Gap OFF MUST keep genuine OFFLINE_BLOCKED state.
        val offlineState = onlineIdle.copy(
            isOnline = false,
            playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
            playbackReason = WorldRadioPlaybackReason.OFFLINE_AIRGAPPED,
            networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
        )
        val offlineAirGapOn = WorldRadioPlaybackMachine.applyAirGappedMode(offlineState, enabled = true)
        val offlineAirGapOff = WorldRadioPlaybackMachine.applyAirGappedMode(offlineAirGapOn, enabled = false)
        assertFalse(offlineAirGapOff.airGappedMode)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, offlineAirGapOff.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.OFFLINE_AIRGAPPED, offlineAirGapOff.playbackReason)
        assertEquals(WorldRadioNetworkMode.OFFLINE_BLOCKED, offlineAirGapOff.networkMode)

        val reconnected = WorldRadioPlaybackMachine.applyNetworkOnlineChange(offlineAirGapOff, online = true)
        assertTrue(reconnected.isOnline)
        assertEquals(WorldRadioPlaybackStatus.IDLE, reconnected.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, reconnected.playbackReason)
        assertEquals(WorldRadioNetworkMode.IDLE, reconnected.networkMode)

        // 3. [P2-5] Ambient audio + break timer -> Air-Gap ON -> tap station (denied) -> Air-Gap OFF while online:
        // status MUST stay AMBIENT_LOCAL / LOCAL_AMBIENT throughout so the break timer is never stopped or stranded.
        val ambientWithBreakTimer = onlineIdle.copy(
            ambientPlaying = true,
            playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
            networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
            breakTimerTotalMinutes = 10,
            breakTimerRemainingSec = 600,
        )
        val ambAirGapOn = WorldRadioPlaybackMachine.applyAirGappedMode(ambientWithBreakTimer, enabled = true)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, ambAirGapOn.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, ambAirGapOn.networkMode)

        val deniedDecision = WorldRadioPlaybackMachine.evaluatePlayRequest(
            station = sampleStation,
            isOnline = ambAirGapOn.isOnline,
            airGappedMode = ambAirGapOn.airGappedMode,
        ) as WorldRadioPlaybackMachine.PlaybackGateDecision.Deny
        val ambAfterStationTap = WorldRadioPlaybackMachine.applyPlayRequestDenied(ambAirGapOn, sampleStation, deniedDecision)
        assertTrue(ambAfterStationTap.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, ambAfterStationTap.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, ambAfterStationTap.networkMode)
        assertEquals(WorldRadioPlaybackReason.OFFLINE_AIRGAPPED, ambAfterStationTap.playbackReason)
        assertEquals(600, ambAfterStationTap.breakTimerRemainingSec)

        val ambAirGapOff = WorldRadioPlaybackMachine.applyAirGappedMode(ambAfterStationTap, enabled = false)
        assertFalse(ambAirGapOff.airGappedMode)
        assertTrue(ambAirGapOff.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, ambAirGapOff.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, ambAirGapOff.networkMode)
        assertEquals(WorldRadioPlaybackReason.NONE, ambAirGapOff.playbackReason)

        // Stopping ambient while offline transitions cleanly to OFFLINE_BLOCKED; while online transitions to IDLE.
        val stoppedOffline = WorldRadioPlaybackMachine.applyStopAmbient(ambAirGapOn)
        assertFalse(stoppedOffline.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, stoppedOffline.playbackStatus)
        assertEquals(WorldRadioNetworkMode.OFFLINE_BLOCKED, stoppedOffline.networkMode)
        val stoppedOnline = WorldRadioPlaybackMachine.applyStopAmbient(ambAirGapOff)
        assertFalse(stoppedOnline.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.IDLE, stoppedOnline.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, stoppedOnline.networkMode)

        // 4. [P3-1] PLAYING with live ICY title and retryAttempt -> Air-Gap ON -> late metadata for old generation
        // ignored -> Air-Gap OFF returns IDLE with cleared icyTitle and retryAttempt == 0.
        val gen1 = WorldRadioPlaybackBus.updateStationContext("Tokyo Late Jazz", "Tokyo, Japan")
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = gen1)
        WorldRadioPlaybackBus.updateIcyTitle("Miles Davis - Blue in Green", expectedGeneration = gen1)
        assertEquals("Miles Davis - Blue in Green", WorldRadioPlaybackBus.state.value.icyTitle)

        val playingWithIcy = onlineIdle.copy(
            currentStation = sampleStation,
            playbackStatus = WorldRadioPlaybackStatus.PLAYING,
            networkMode = WorldRadioNetworkMode.STREAMING_HTTPS,
            icyTitle = "Miles Davis - Blue in Green",
            retryAttempt = 2,
        )
        val stoppedByAirGap = WorldRadioPlaybackMachine.applyAirGappedMode(playingWithIcy, enabled = true)
        WorldRadioPlaybackBus.setAirGapped(true)
        assertEquals("", stoppedByAirGap.icyTitle)
        assertEquals(0, stoppedByAirGap.retryAttempt)
        assertEquals("", WorldRadioPlaybackBus.state.value.icyTitle)
        assertFalse(WorldRadioPlaybackBus.state.value.streamActive)

        // Late ICY metadata from the stopped stream generation is ignored on both the bus and controller reducer.
        WorldRadioPlaybackBus.updateIcyTitle("Stale Late Track", expectedGeneration = gen1)
        assertEquals("", WorldRadioPlaybackBus.state.value.icyTitle)

        WorldRadioPlaybackBus.setAirGapped(false)
        val idleAfterAirGap = WorldRadioPlaybackMachine.applyAirGappedMode(stoppedByAirGap, enabled = false)
        assertEquals(WorldRadioPlaybackStatus.IDLE, idleAfterAirGap.playbackStatus)
        assertEquals("", idleAfterAirGap.icyTitle)
        assertEquals(0, idleAfterAirGap.retryAttempt)

        // Even a stale snapshot from gen1 with icyTitle cannot overwrite the stopped IDLE state.
        val staleBusSnapshot = WorldRadioPlaybackBus.ServiceState(
            streamGeneration = gen1,
            streamActive = true,
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            icyTitle = "Stale Late Track",
        )
        val afterStaleSnapshot = WorldRadioPlaybackMachine.applyBusSnapshot(
            state = idleAfterAirGap,
            bus = staleBusSnapshot,
            activeStreamGeneration = WorldRadioPlaybackBus.state.value.streamGeneration,
        )
        assertEquals(WorldRadioPlaybackStatus.IDLE, afterStaleSnapshot.playbackStatus)
        assertEquals("", afterStaleSnapshot.icyTitle)
    }

    @Test
    fun `stale session onTransferEnd sees only its own URI and close inside it cannot close newer session`() {
        val server = startLocalTlsServer(allowClientCancellationIo = true) { req ->
            when (req.path) {
                "/a" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "audio/mpeg"),
                    body = "AAAA_PAYLOAD".toByteArray(StandardCharsets.UTF_8),
                )
                "/b" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "audio/mpeg"),
                    body = "BBBB_STREAM_13".toByteArray(StandardCharsets.UTF_8),
                )
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Repro 1 (immediateReuseEndClose): Pause inside A.bytes, another thread closes A and opens B,
            // then release A.bytes -> A.end sees /a and calling callbackSource.close() inside A.end MUST leave B intact!
            val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val aEnteredBytes = CountDownLatch(1)
            val bOpened = CountDownLatch(1)
            val aEndSeenUri = AtomicReference<String?>(null)
            val aEndRan = CountDownLatch(1)
            ds.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    if (dataSpec.uri.toString().endsWith("/a")) {
                        aEnteredBytes.countDown()
                        assertTrue("Timed out waiting for B to open", bOpened.await(5, TimeUnit.SECONDS))
                    }
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    if (dataSpec.uri.toString().endsWith("/a")) {
                        aEndSeenUri.set(source.uri?.toString())
                        // Calling close() on the callback's DataSource view MUST NOT close session B!
                        source.close()
                        aEndRan.countDown()
                    }
                }
            })

            val readerErr = AtomicReference<Throwable?>(null)
            ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a")))
            val readerA = Thread({
                try {
                    ds.read(ByteArray(4), 0, 4)
                } catch (t: Throwable) {
                    readerErr.set(t)
                }
            }, "reader-session-a").apply { isDaemon = true }
            readerA.start()
            try {
                assertTrue("Session A did not reach onBytesTransferred", aEnteredBytes.await(5, TimeUnit.SECONDS))
                server.markActiveConnectionsCanceled()
                ds.close()
                val lenB = ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/b")))
                assertEquals(14L, lenB)
                bOpened.countDown()
                assertTrue("A.end did not complete", aEndRan.await(5, TimeUnit.SECONDS))
                readerA.join(2_000L)
                assertFalse(readerA.isAlive)
                assertNull("Reader A failed unexpectedly: ${readerErr.get()}", readerErr.get())

                assertEquals("A.end must observe /a, never /b", "https://origin.radio.test:${server.port}/a", aEndSeenUri.get())
                assertEquals("B's URI must remain /b after A.end called close()", "https://origin.radio.test:${server.port}/b", ds.uri?.toString())
                assertEquals(200, ds.responseCode)
                assertEquals("BBBB_STREAM_13", String(readAllFromDataSource(ds), StandardCharsets.UTF_8))
            } finally {
                bOpened.countDown()
                ds.close()
                readerA.join(2_000L)
            }

            // Repro 2 (listenerEndSeesNextUriOnSequentialSupersession): Sequential open(A) -> open(B)
            // delivers A.end with /a (never /b).
            val dsSeq = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val seqEndUri = AtomicReference<String?>(null)
            dsSeq.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {}
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    if (dataSpec.uri.toString().endsWith("/a")) {
                        seqEndUri.set(source.uri?.toString())
                    }
                }
            })
            try {
                dsSeq.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a")))
                dsSeq.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/b")))
                assertEquals("Sequential supersession A.end must observe /a", "https://origin.radio.test:${server.port}/a", seqEndUri.get())
                assertEquals("https://origin.radio.test:${server.port}/b", dsSeq.uri?.toString())
            } finally {
                dsSeq.close()
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `transparent gzip rejects wildcard 206 and repeated Content-Encoding gzip header lines fail-closed`() {
        val gzipOnce = gzipBytes("ABCDEF".toByteArray(StandardCharsets.US_ASCII))
        val gzipTwice = gzipBytes(gzipOnce)
        val server = startRawLocalTlsServer(allowClientCancellationIo = true) { reqLine, out ->
            when {
                reqLine.contains("/transparent-gzip-wildcard-206") -> {
                    val hdr = "HTTP/1.1 206 Partial Content\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Range: bytes 0-${gzipOnce.size - 1}/*\r\n" +
                        "Content-Length: ${gzipOnce.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(gzipOnce)
                    out.flush()
                }
                reqLine.contains("/repeated-gzip-200") -> {
                    // Two separate Content-Encoding: gzip header lines (double-compressed payload).
                    val hdr = "HTTP/1.1 200 OK\r\n" +
                        "Content-Type: audio/mpeg\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Encoding: gzip\r\n" +
                        "Content-Length: ${gzipTwice.size}\r\n" +
                        "Connection: close\r\n\r\n"
                    out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                    out.write(gzipTwice)
                    out.flush()
                }
                else -> {
                    out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                    out.flush()
                }
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Repro 1 (transparentGzipWildcard): FLAG_ALLOW_GZIP without Range + 206 wildcard Content-Range -> TYPE_OPEN failure!
            server.expectNextClientCancellation(2)
            val dsWildcard = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/transparent-gzip-wildcard-206"))
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                dsWildcard.open(spec)
                fail("Expected transparent gzip 206 with wildcard Content-Range to fail closed")
            } catch (ex: HttpDataSource.HttpDataSourceException) {
                assertEquals(HttpDataSource.HttpDataSourceException.TYPE_OPEN, ex.type)
            } finally {
                dsWildcard.close()
            }

            // Repro 2 (repeatedEncodingFields): two separate Content-Encoding: gzip lines -> TYPE_OPEN failure!
            val dsRepeated = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/repeated-gzip-200"))
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                dsRepeated.open(spec)
                fail("Expected repeated Content-Encoding: gzip header lines to fail closed")
            } catch (ex: HttpDataSource.HttpDataSourceException) {
                assertEquals(HttpDataSource.HttpDataSourceException.TYPE_OPEN, ex.type)
            } finally {
                dsRepeated.close()
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `eof 416 bounded range returns requested length without leaking error response body and parses case-insensitive Content-Range`() {
        // [P3-4] Case-insensitive Content-Range unit matching (RFC 9110 Section 14.1).
        assertEquals(6L, WorldRadioHttpDataSource.resolveUncompressedContentLength(null, "Bytes 10-15/16"))
        assertEquals(6L, WorldRadioHttpDataSource.parseDocumentSize("BYTES */6"))
        assertEquals(16L, WorldRadioHttpDataSource.parseDocumentSize("ByTeS 10-15/16"))

        val server = startRawLocalTlsServer(allowClientCancellationIo = true) { reqLine, out ->
            if (reqLine.contains("/eof-416")) {
                val hdr = "HTTP/1.1 416 Range Not Satisfiable\r\n" +
                    "Content-Type: text/plain\r\n" +
                    "Content-Range: BYTES */6\r\n" +
                    "Content-Length: 5\r\n" +
                    "Connection: close\r\n\r\n" +
                    "ERROR"
                out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                out.flush()
            } else {
                out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                out.flush()
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Repro (eof416Bounded): position=6, length=5, 416 Content-Range: BYTES */6 with body "ERROR":
            // open() returns 5L (Media3 DefaultHttpDataSource contract), read() immediately returns -1 (NEVER leaks "ERROR"!).
            server.expectNextClientCancellation(1)
            val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val opened = ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/eof-416"), 6L, 5L))
                assertEquals(5L, opened)
                assertEquals(416, ds.responseCode)
                val buf = ByteArray(16)
                assertEquals("416 at exact EOF must never read error body", C.RESULT_END_OF_INPUT, ds.read(buf, 0, buf.size))
            } finally {
                ds.close()
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `read rejects calls during skip and rejects concurrent or re-entrant reads without exceeding DataSpec bounds`() {
        val server = startLocalTlsServer(allowClientCancellationIo = true) {
            LocalTlsReply(
                statusLine = "200 OK",
                headers = mapOf("Content-Type" to "audio/mpeg"),
                body = "0123456789ABCDEF".toByteArray(StandardCharsets.UTF_8),
            )
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // 1. readDuringSkip: Calling read() inside onTransferStart AND inside skip's onBytesTransferred throws IllegalStateException.
            val dsSkip = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val startReadCaught = AtomicReference<Throwable?>(null)
            val skipBytesReadCaught = AtomicReference<Throwable?>(null)
            dsSkip.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    try {
                        source.read(ByteArray(2), 0, 2)
                    } catch (t: Throwable) {
                        startReadCaught.set(t)
                    }
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    if (skipBytesReadCaught.get() == null) {
                        try {
                            source.read(ByteArray(2), 0, 2)
                        } catch (t: Throwable) {
                            skipBytesReadCaught.set(t)
                        }
                    }
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            })
            try {
                // position=4 on HTTP 200 triggers skipFully(4); closing early cancels remaining body bytes.
                server.expectNextClientCancellation(3)
                dsSkip.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/skip"), 4L, 6L))
                assertTrue("Expected read() during onTransferStart to throw IllegalStateException", startReadCaught.get() is IllegalStateException)
                assertTrue("Expected read() during skip onBytesTransferred to throw IllegalStateException", skipBytesReadCaught.get() is IllegalStateException)
                assertEquals("456789", String(readAllFromDataSource(dsSkip), StandardCharsets.UTF_8))
            } finally {
                dsSkip.close()
            }

            // 2. boundedReadReentry: Re-entrant read() inside onBytesTransferred throws IllegalStateException
            //    and never causes total returned bytes to exceed DataSpec.length (4).
            val dsReentry = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val reentryCaught = AtomicReference<Throwable?>(null)
            dsReentry.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    if (reentryCaught.get() == null) {
                        try {
                            source.read(ByteArray(4), 0, 4)
                        } catch (t: Throwable) {
                            reentryCaught.set(t)
                        }
                    }
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            })
            try {
                assertEquals(4L, dsReentry.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/reentry"), 0L, 4L)))
                val all = readAllFromDataSource(dsReentry)
                assertEquals("0123", String(all, StandardCharsets.UTF_8))
                assertTrue("Expected re-entrant read() to throw IllegalStateException", reentryCaught.get() is IllegalStateException)
            } finally {
                dsReentry.close()
            }

            // 3. twoReadersBoundedWithBarrier: Second concurrent reader while reader 1 is inside onBytesTransferred
            //    is rejected immediately with IllegalStateException, and reader 1 finishes with exact 4-byte bound.
            val dsTwo = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val reader1Entered = CountDownLatch(1)
            val reader2Done = CountDownLatch(1)
            val reader2Err = AtomicReference<Throwable?>(null)
            dsTwo.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    reader1Entered.countDown()
                    assertTrue("Timed out waiting for concurrent reader 2", reader2Done.await(5, TimeUnit.SECONDS))
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
            })
            val reader2 = Thread({
                try {
                    assertTrue(reader1Entered.await(5, TimeUnit.SECONDS))
                    dsTwo.read(ByteArray(4), 0, 4)
                } catch (t: Throwable) {
                    reader2Err.set(t)
                } finally {
                    reader2Done.countDown()
                }
            }, "concurrent-reader-2").apply { isDaemon = true }
            try {
                assertEquals(4L, dsTwo.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/two"), 0L, 4L)))
                reader2.start()
                val all = readAllFromDataSource(dsTwo)
                reader2.join(2_000L)
                assertFalse(reader2.isAlive)
                assertEquals("0123", String(all, StandardCharsets.UTF_8))
                assertTrue("Expected concurrent second reader to throw IllegalStateException", reader2Err.get() is IllegalStateException)
            } finally {
                reader1Entered.countDown()
                reader2Done.countDown()
                dsTwo.close()
                reader2.join(2_000L)
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `compiled service AnalyticsListener drops late Station A icy playing metadata and error events after switch to B`() {
        val genA = WorldRadioPlaybackBus.updateStationContext("Station A", "Tokyo, JP")
        val itemA = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(genA, "st-a"))
            .build()
        val genB = WorldRadioPlaybackBus.updateStationContext("Station B", "Paris, FR")
        val itemB = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(genB, "st-b"))
            .build()

        var playerState = Player.STATE_READY
        var playerIsPlaying = true
        var playerPlayWhenReady = true
        var playerCurrentItem: MediaItem? = itemA
        val fakePlayer = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> playerState
                "isPlaying" -> playerIsPlaying
                "getPlayWhenReady" -> playerPlayWhenReady
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> playerCurrentItem
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player

        val bridge = WorldRadioPlayerEventBridge(fakePlayer)
        val eventTimeA = singleWindowEventTime(itemA)
        val eventTimeB = singleWindowEventTime(itemB)

        val bufferingB = WorldRadioUiState(
            isOnline = true,
            playbackStatus = WorldRadioPlaybackStatus.BUFFERING,
            networkMode = WorldRadioNetworkMode.STREAMING_HTTPS,
            retryAttempt = 1,
        )

        // 1. actualServiceListenerLateIcy: late IcyInfo("Song A") from Station A MUST NOT pollute Station B!
        bridge.onMetadata(eventTimeA, Metadata(IcyInfo("Song A".toByteArray(StandardCharsets.UTF_8), "Song A", null)))
        assertEquals("", WorldRadioPlaybackBus.state.value.icyTitle)

        // 2. actualServiceListenerLatePlaying: late STATE_READY / isPlaying=true from Station A MUST NOT flip B to PLAYING!
        bridge.onPlaybackStateChanged(eventTimeA, Player.STATE_READY)
        bridge.onIsPlayingChanged(eventTimeA, true)
        val afterLatePlayA = WorldRadioPlaybackMachine.applyBusSnapshot(bufferingB, WorldRadioPlaybackBus.state.value, genB)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, afterLatePlayA.playbackStatus)
        assertEquals(1, afterLatePlayA.retryAttempt)

        // 3. delayedTitleUsingServiceCallbackGeneration: late MediaMetadata("Song A") and late error from A MUST be dropped!
        bridge.onMediaMetadataChanged(eventTimeA, MediaMetadata.Builder().setTitle("Song A").build())
        val seqBeforeErrA = WorldRadioPlaybackBus.state.value.lastErrorSeq
        bridge.onPlayerError(eventTimeA, TestPlaybackException("late-err-a", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        assertEquals("", WorldRadioPlaybackBus.state.value.icyTitle)
        assertEquals("Late Station A error must NOT increment lastErrorSeq or auto-skip B", seqBeforeErrA, WorldRadioPlaybackBus.state.value.lastErrorSeq)

        // 4. Genuine Station B events ARE accepted cleanly.
        playerCurrentItem = itemB
        bridge.onPlaybackStateChanged(eventTimeB, Player.STATE_READY)
        bridge.onIsPlayingChanged(eventTimeB, true)
        bridge.onMetadata(eventTimeB, Metadata(IcyInfo("Song B".toByteArray(StandardCharsets.UTF_8), "Song B", null)))
        val afterB = WorldRadioPlaybackMachine.applyBusSnapshot(bufferingB, WorldRadioPlaybackBus.state.value, genB)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, afterB.playbackStatus)
        assertEquals("Song B", afterB.icyTitle)
        assertEquals(0, afterB.retryAttempt)

        // 5. Genuine Station B error increments lastErrorSeq tagged with genB.
        bridge.onPlayerError(eventTimeB, TestPlaybackException("real-err-b", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        assertEquals(seqBeforeErrA + 1L, WorldRadioPlaybackBus.state.value.lastErrorSeq)
        assertEquals(genB, WorldRadioPlaybackBus.state.value.lastErrorGeneration)
    }

    @Test
    fun `service reset transitions playing UI to IDLE preserving ambient and error and offline clears bus title`() {
        // [P2-5] serviceResetWhilePlaying: PLAYING with "Before reset" -> bus.reset() -> IDLE with cleared title.
        val gen1 = WorldRadioPlaybackBus.updateStationContext("FIP Paris", "Paris, FR")
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = gen1)
        WorldRadioPlaybackBus.updateIcyTitle("Before reset", expectedGeneration = gen1)

        val playing = WorldRadioUiState(
            isOnline = true,
            playbackStatus = WorldRadioPlaybackStatus.PLAYING,
            networkMode = WorldRadioNetworkMode.STREAMING_HTTPS,
            icyTitle = "Before reset",
            retryAttempt = 1,
        )
        WorldRadioPlaybackBus.reset()
        val afterReset = WorldRadioPlaybackMachine.applyBusSnapshot(playing, WorldRadioPlaybackBus.state.value, gen1)
        assertEquals(WorldRadioPlaybackStatus.IDLE, afterReset.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, afterReset.networkMode)
        assertEquals("", afterReset.icyTitle)
        assertEquals(0, afterReset.retryAttempt)

        // Service reset MUST preserve active local ambient playback and terminal ERROR state.
        val ambient = playing.copy(
            ambientPlaying = true,
            playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
            networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
            icyTitle = "",
        )
        assertEquals(ambient, WorldRadioPlaybackMachine.applyBusSnapshot(ambient, WorldRadioPlaybackBus.state.value, gen1))

        val errored = playing.copy(
            playbackStatus = WorldRadioPlaybackStatus.ERROR,
            playbackReason = WorldRadioPlaybackReason.ALL_RETRIES_FAILED,
            networkMode = WorldRadioNetworkMode.IDLE,
            icyTitle = "Stale",
        )
        val afterResetError = WorldRadioPlaybackMachine.applyBusSnapshot(errored, WorldRadioPlaybackBus.state.value, gen1)
        assertEquals(WorldRadioPlaybackStatus.ERROR, afterResetError.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, afterResetError.playbackReason)
        assertEquals("", afterResetError.icyTitle)

        // [P3-2] offlineThenOnlineSameBus: going offline clears bus title too so reconnecting on same generation
        // with BUFFERING cannot resurrect "Before disconnect" without fresh ICY metadata.
        val gen2 = WorldRadioPlaybackBus.updateStationContext("Tokyo Jazz", "Tokyo, JP")
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = gen2)
        WorldRadioPlaybackBus.updateIcyTitle("Before disconnect", expectedGeneration = gen2)
        assertEquals("Before disconnect", WorldRadioPlaybackBus.state.value.icyTitle)

        val offlineUi = WorldRadioPlaybackMachine.applyNetworkOnlineChange(
            playing.copy(icyTitle = "Before disconnect"),
            online = false,
        )
        WorldRadioPlaybackBus.clearIcyTitle()
        assertEquals("", offlineUi.icyTitle)
        assertEquals("", WorldRadioPlaybackBus.state.value.icyTitle)

        val onlineAgainUi = WorldRadioPlaybackMachine.applyNetworkOnlineChange(offlineUi, online = true)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_BUFFERING, isPlaying = false, playWhenReady = true, expectedGeneration = gen2)
        val bufferingAfterReconnect = WorldRadioPlaybackMachine.applyBusSnapshot(onlineAgainUi, WorldRadioPlaybackBus.state.value, gen2)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, bufferingAfterReconnect.playbackStatus)
        assertEquals("Reconnect buffering must NEVER resurrect stale pre-disconnect title", "", bufferingAfterReconnect.icyTitle)
    }

    @Test
    fun `tls hostname verification rejects trusted certificate with mismatched SAN hostname`() {
        // Server presents a certificate trusted by client TrustManager, but its SAN is ONLY other.radio.test.
        val wrongHostServer = startRawLocalTlsServer(
            sslContext = testTlsFixture.wrongHostServerSslContext,
            allowHandshakeFailure = true,
        ) { _, out ->
            out.write("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK".toByteArray(StandardCharsets.US_ASCII))
            out.flush()
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = wrongHostServer.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )
            try {
                streamClient.openStream("https://origin.radio.test:${wrongHostServer.port}/stream")
                fail("Expected SSLPeerUnverifiedException when dialing origin.radio.test against other.radio.test cert")
            } catch (_: SSLPeerUnverifiedException) {
                // Expected: hostname verification rejected mismatched SAN despite trusted cert chain.
            }
        } finally {
            wrongHostServer.close()
        }
    }

    @Test
    fun `serverReportsNonCancellationIoError fails close with exact synthetic cause across IO Socket and SSLProtocol exceptions`() {
        // [P3-1 + P3-2] Strictly use assertThrows around server.close() ONLY (never fail() inside catch),
        // synchronize handler execution with latches, and assert exact original synthetic cause!

        // 1. allowClientCancellationIo=false + synthetic IOException
        val ioRan = CountDownLatch(1)
        val syntheticIo = java.io.IOException("synthetic-handler-io-failure")
        val serverNoCancel = startRawLocalTlsServer(allowClientCancellationIo = false) { _, _ ->
            ioRan.countDown()
            throw syntheticIo
        }
        val client1 = buildTestTlsStreamClient(
            publicServerPort = serverNoCancel.port,
            dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
        )
        runCatching { client1.openStream("https://origin.radio.test:${serverNoCancel.port}/trigger-error").use {} }
        assertTrue("Handler 1 must have executed", ioRan.await(5, TimeUnit.SECONDS))
        val err1 = assertThrows(AssertionError::class.java) { serverNoCancel.close() }
        assertSame("server.close() must expose exact synthetic IOException cause", syntheticIo, err1.cause)

        // 2. allowClientCancellationIo=true + synthetic IOException with NO cancellation initiated
        val io2Ran = CountDownLatch(1)
        val unprovokedIo = java.io.IOException("unprovoked-handler-io-failure")
        val serverPlainIo = startRawLocalTlsServer(allowClientCancellationIo = true) { _, _ ->
            io2Ran.countDown()
            throw unprovokedIo
        }
        val client2 = buildTestTlsStreamClient(
            publicServerPort = serverPlainIo.port,
            dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
        )
        runCatching { client2.openStream("https://origin.radio.test:${serverPlainIo.port}/boom").use {} }
        assertTrue("Handler 2 must have executed", io2Ran.await(5, TimeUnit.SECONDS))
        val err2 = assertThrows(AssertionError::class.java) { serverPlainIo.close() }
        assertSame("server.close() must expose exact unprovoked IOException cause", unprovokedIo, err2.cause)

        // 3. allowClientCancellationIo=true + premature SocketException thrown BEFORE server.close()
        //    (deterministic latch ensures handler threw before shutdown -- never races with server.close()!)
        val sockThrew = CountDownLatch(1)
        val prematureSocket = java.net.SocketException("premature-socket-error")
        val serverPrematureSocket = startRawLocalTlsServer(allowClientCancellationIo = true) { _, _ ->
            try {
                throw prematureSocket
            } finally {
                sockThrew.countDown()
            }
        }
        val client3 = buildTestTlsStreamClient(
            publicServerPort = serverPrematureSocket.port,
            dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
        )
        runCatching { client3.openStream("https://origin.radio.test:${serverPrematureSocket.port}/boom-sock").use {} }
        assertTrue("Premature SocketException handler must have thrown before server.close()", sockThrew.await(5, TimeUnit.SECONDS))
        val err3 = assertThrows(AssertionError::class.java) { serverPrematureSocket.close() }
        assertSame("server.close() must expose exact premature SocketException cause", prematureSocket, err3.cause)

        // 4. allowClientCancellationIo=true + synthetic SSLProtocolException thrown AFTER markActiveConnectionsCanceled()
        //    MUST STILL fail server.close() (never suppressed by cancellation flag!).
        val sslHandlerEntered = CountDownLatch(1)
        val releaseSslHandler = CountDownLatch(1)
        val sslThrew = CountDownLatch(1)
        val syntheticSslProto = javax.net.ssl.SSLProtocolException("synthetic-ssl-protocol-bug")
        val serverSslProto = startRawLocalTlsServer(allowClientCancellationIo = true) { _, _ ->
            sslHandlerEntered.countDown()
            assertTrue("Timed out waiting for cancellation mark", releaseSslHandler.await(5, TimeUnit.SECONDS))
            try {
                throw syntheticSslProto
            } finally {
                sslThrew.countDown()
            }
        }
        val client4 = buildTestTlsStreamClient(
            publicServerPort = serverSslProto.port,
            dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
        )
        val clientThread = Thread({
            runCatching { client4.openStream("https://origin.radio.test:${serverSslProto.port}/ssl-proto").use {} }
        }, "ssl-proto-client").apply { isDaemon = true }
        clientThread.start()
        try {
            assertTrue("SSLProtocolException handler must have entered", sslHandlerEntered.await(5, TimeUnit.SECONDS))
            serverSslProto.markActiveConnectionsCanceled()
            releaseSslHandler.countDown()
            assertTrue("SSLProtocolException handler must have thrown", sslThrew.await(5, TimeUnit.SECONDS))
            clientThread.join(2_000L)
            assertFalse(clientThread.isAlive)
        } finally {
            releaseSslHandler.countDown()
            clientThread.join(2_000L)
        }
        val err4 = assertThrows(AssertionError::class.java) { serverSslProto.close() }
        assertSame("Synthetic SSLProtocolException after cancellation must never be suppressed", syntheticSslProto, err4.cause)
    }

    @Test
    fun `session callback DataSource view rejects open listener and request property mutations across supersession`() {
        // [P2-1] SessionDataSourceView must never mutate the shared parent adapter via open(),
        // addTransferListener(), setRequestProperty(), clearRequestProperty(), or clearAllRequestProperties().
        val observedHeaders = CopyOnWriteArrayList<Pair<String, Map<String, String>>>()
        val server = startLocalTlsServer { req ->
            observedHeaders.add(req.path to req.headers)
            when (req.path) {
                "/a" -> LocalTlsReply("200 OK", body = "AAAA".toByteArray(StandardCharsets.US_ASCII))
                "/b" -> LocalTlsReply("200 OK", body = "BBBB_STREAM".toByteArray(StandardCharsets.US_ASCII))
                "/c" -> LocalTlsReply("200 OK", body = "CCCC".toByteArray(StandardCharsets.US_ASCII))
                else -> LocalTlsReply("404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )
            val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            ds.setRequestProperty("X-Seed", "parent")

            val retainedAView = AtomicReference<HttpDataSource?>(null)
            val extraListenerEvents = CopyOnWriteArrayList<String>()
            val extraListener = recordingListener(extraListenerEvents)
            val mutationFailuresInEnd = CopyOnWriteArrayList<String>()

            fun assertViewRejectsMutations(view: HttpDataSource, label: String) {
                val cSpec = DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/c"))
                try {
                    view.open(cSpec)
                    fail("$label: open() must throw UnsupportedOperationException")
                } catch (_: UnsupportedOperationException) {
                    mutationFailuresInEnd.add("$label:open")
                }
                try {
                    view.setRequestProperty("X-Fixture", "fromA")
                    fail("$label: setRequestProperty() must throw UnsupportedOperationException")
                } catch (_: UnsupportedOperationException) {
                    mutationFailuresInEnd.add("$label:set")
                }
                try {
                    view.clearRequestProperty("X-Seed")
                    fail("$label: clearRequestProperty() must throw UnsupportedOperationException")
                } catch (_: UnsupportedOperationException) {
                    mutationFailuresInEnd.add("$label:clearOne")
                }
                try {
                    view.clearAllRequestProperties()
                    fail("$label: clearAllRequestProperties() must throw UnsupportedOperationException")
                } catch (_: UnsupportedOperationException) {
                    mutationFailuresInEnd.add("$label:clearAll")
                }
                try {
                    view.addTransferListener(extraListener)
                    fail("$label: addTransferListener() must throw UnsupportedOperationException")
                } catch (_: UnsupportedOperationException) {
                    mutationFailuresInEnd.add("$label:addListener")
                }
            }

            ds.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {}
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {}
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    if (dataSpec.uri.toString().endsWith("/a")) {
                        val httpView = source as HttpDataSource
                        retainedAView.set(httpView)
                        assertEquals("https://origin.radio.test:${server.port}/a", httpView.uri?.toString())
                        assertViewRejectsMutations(httpView, "inEnd")
                    }
                }
            })

            try {
                // 1. Sequential supersession A -> B triggers A.end where view attempts parent mutations.
                assertEquals(4L, ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/a"))))
                assertEquals("AAAA", String(readAllFromDataSource(ds), StandardCharsets.US_ASCII))
                assertEquals(11L, ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/b"))))

                // 2. Retained view A after B opened also rejects all mutations and leaves B completely intact.
                val aView = retainedAView.get()
                assertNotNull("Expected A.end to capture session view", aView)
                assertViewRejectsMutations(aView!!, "retained")
                assertEquals(C.RESULT_END_OF_INPUT, aView.read(ByteArray(4), 0, 4))
                aView.close() // Idempotent self-only close must not affect B.

                assertEquals("https://origin.radio.test:${server.port}/b", ds.uri?.toString())
                assertEquals("BBBB_STREAM", String(readAllFromDataSource(ds), StandardCharsets.US_ASCII))

                // 3. Subsequent C transfer must still carry parent X-Seed, never X-Fixture, and never notify extraListener.
                assertEquals(4L, ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/c"))))
                assertEquals("CCCC", String(readAllFromDataSource(ds), StandardCharsets.US_ASCII))
            } finally {
                ds.close()
            }

            assertEquals(10, mutationFailuresInEnd.size)
            assertTrue("extraListener added via session view must never receive events", extraListenerEvents.isEmpty())
            val bHeaders = observedHeaders.first { it.first == "/b" }.second
            val cHeaders = observedHeaders.first { it.first == "/c" }.second
            assertEquals("parent", bHeaders["x-seed"])
            assertNull(bHeaders["x-fixture"])
            assertEquals("parent", cHeaders["x-seed"])
            assertNull(cHeaders["x-fixture"])
        } finally {
            server.close()
        }
    }

    @Test
    fun `compiled service AnalyticsListener drops empty timeline and out of bounds window events without attributing to B`() {
        // [P2-2] WorldRadioPlayerEventBridge must inspect ONLY eventTime.timeline + eventTime.windowIndex
        // and never fall back to currentTimeline or player.currentMediaItem.
        val genB = WorldRadioPlaybackBus.updateStationContext("Station B", "Paris, FR")
        val itemB = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(genB, "st-b"))
            .build()
        val timelineB = singleWindowTimeline(itemB)

        val fakePlayer = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_READY
                "isPlaying" -> true
                "getPlayWhenReady" -> true
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> itemB
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player

        val bridge = WorldRadioPlayerEventBridge(fakePlayer)
        val invalidEvents = listOf(
            // (a) Empty event timeline with valid currentTimeline pointing to B.
            AnalyticsListener.EventTime(1L, Timeline.EMPTY, 0, null, 0L, timelineB, 0, null, 0L, 0L),
            // (b) Both event timeline and currentTimeline empty.
            AnalyticsListener.EventTime(2L, Timeline.EMPTY, 0, null, 0L, Timeline.EMPTY, 0, null, 0L, 0L),
            // (c1) Non-empty timeline with negative windowIndex.
            AnalyticsListener.EventTime(3L, timelineB, -1, null, 0L, timelineB, 0, null, 0L, 0L),
            // (c2) Non-empty timeline with windowIndex >= windowCount.
            AnalyticsListener.EventTime(4L, timelineB, 1, null, 0L, timelineB, 0, null, 0L, 0L),
        )

        val initialBus = WorldRadioPlaybackBus.state.value
        val bufferingB = WorldRadioUiState(
            isOnline = true,
            playbackStatus = WorldRadioPlaybackStatus.BUFFERING,
            networkMode = WorldRadioNetworkMode.STREAMING_HTTPS,
            retryAttempt = 2,
        )

        for (eventTime in invalidEvents) {
            assertNull("Invalid EventTime must not resolve to B's generation", bridge.extractOriginGeneration(eventTime))
            bridge.onMetadata(eventTime, Metadata(IcyInfo("Leaked A".toByteArray(StandardCharsets.UTF_8), "Leaked A", null)))
            bridge.onMediaMetadataChanged(eventTime, MediaMetadata.Builder().setTitle("Leaked Media A").build())
            bridge.onPlaybackStateChanged(eventTime, Player.STATE_READY)
            bridge.onIsPlayingChanged(eventTime, true)
            bridge.onPlayerError(
                eventTime,
                TestPlaybackException("leaked-err-a", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED),
            )
        }

        val afterBus = WorldRadioPlaybackBus.state.value
        assertEquals("", afterBus.icyTitle)
        assertFalse(afterBus.isPlaying)
        assertEquals(Player.STATE_IDLE, afterBus.playbackState)
        assertEquals(initialBus.lastErrorSeq, afterBus.lastErrorSeq)
        val reduced = WorldRadioPlaybackMachine.applyBusSnapshot(bufferingB, afterBus, genB)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, reduced.playbackStatus)
        assertEquals(2, reduced.retryAttempt)
        assertEquals("", reduced.icyTitle)
    }

    @Test
    fun `bounded gzip 200 response skips position and caps reads to DataSpec length without over-reading`() {
        // [P2-3] Real GZIPOutputStream("abcdefgh") served with HTTP 200 (ignoring Range):
        // DataSpec(position=2, length=3) MUST return open()==3L, read exact "cde", and then -1.
        val gzipPayload = gzipBytes("abcdefgh".toByteArray(StandardCharsets.US_ASCII))
        val server = startRawLocalTlsServer { reqLine, out ->
            if (reqLine.contains("/gzip-200-ignore-range")) {
                val hdr = "HTTP/1.1 200 OK\r\n" +
                    "Content-Type: audio/mpeg\r\n" +
                    "Content-Encoding: gzip\r\n" +
                    "Content-Length: ${gzipPayload.size}\r\n" +
                    "Connection: close\r\n\r\n"
                out.write(hdr.toByteArray(StandardCharsets.US_ASCII))
                out.write(gzipPayload)
                out.flush()
            } else {
                out.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".toByteArray(StandardCharsets.US_ASCII))
                out.flush()
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // (a) FLAG_ALLOW_GZIP + position=2, length=3 -> manual GZIPInputStream (OkHttp skips transparent gzip on Range).
            val dsAllowGzip = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/gzip-200-ignore-range"))
                    .setPosition(2L)
                    .setLength(3L)
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                assertEquals(3L, dsAllowGzip.open(spec))
                assertEquals("cde", String(readAllFromDataSource(dsAllowGzip), StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, dsAllowGzip.read(ByteArray(4), 0, 4))
            } finally {
                dsAllowGzip.close()
            }

            // (b) Without FLAG_ALLOW_GZIP (server still responds with gzip 200) + position=2, length=3.
            val dsUnsolicitedGzip = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec = DataSpec(
                    JvmTestUri.of("https://origin.radio.test:${server.port}/gzip-200-ignore-range"),
                    2L,
                    3L,
                )
                assertEquals(3L, dsUnsolicitedGzip.open(spec))
                assertEquals("cde", String(readAllFromDataSource(dsUnsolicitedGzip), StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, dsUnsolicitedGzip.read(ByteArray(4), 0, 4))
            } finally {
                dsUnsolicitedGzip.close()
            }

            // (c) Unbounded FLAG_ALLOW_GZIP (OkHttp transparent gunzip path) returns LENGTH_UNSET and full "abcdefgh".
            val dsTransparent = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val spec = DataSpec.Builder()
                    .setUri(JvmTestUri.of("https://origin.radio.test:${server.port}/gzip-200-ignore-range"))
                    .setFlags(DataSpec.FLAG_ALLOW_GZIP)
                    .build()
                assertEquals(C.LENGTH_UNSET.toLong(), dsTransparent.open(spec))
                assertEquals("abcdefgh", String(readAllFromDataSource(dsTransparent), StandardCharsets.US_ASCII))
            } finally {
                dsTransparent.close()
            }
        } finally {
            server.close()
        }
    }

    @Test
    fun `compiled playback coordinator handles conflated error with reset or newer station playing without stranding state`() {
        // [P2-4] Invoke the real compiled bus collector once after conflated StateFlow sequences.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) 1-station pool: A errors then bus.reset() BEFORE collector runs -> MUST end in IDLE, not ERROR!
        val harnessA = CoordinatorTestHarness(listOf(stationA))
        harnessA.coordinator.beginHttpsStationPlay(stationA)
        val genA1 = harnessA.coordinator.activeStreamGeneration
        harnessA.connections.single().completeSuccess(FakeMediaControllerHandle())
        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genA1)
        WorldRadioPlaybackBus.reset()

        harnessA.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.IDLE, harnessA.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, harnessA.state.value.networkMode)
        assertEquals("", harnessA.state.value.icyTitle)
        assertFalse("Timers must be stopped after reset", harnessA.timersActive)
        assertFalse("Watchdog must be canceled after reset", harnessA.watchdogActive)
        assertEquals(0L, harnessA.coordinator.activeStreamGeneration)
        assertFalse("Cached controller must be cleared on reset", harnessA.coordinator.hasCachedControllerForTest())

        // (b) 2-station pool: A errors, then B starts and begins playing BEFORE collector runs ->
        // MUST transition B to PLAYING and cancel B's 4s watchdog (never stuck in BUFFERING!).
        WorldRadioPlaybackBus.resetForTests()
        val harnessB = CoordinatorTestHarness(listOf(stationA, stationB))
        harnessB.coordinator.beginHttpsStationPlay(stationA)
        val genA2 = harnessB.coordinator.activeStreamGeneration
        harnessB.connections.single().completeSuccess(FakeMediaControllerHandle())
        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genA2)

        harnessB.coordinator.beginHttpsStationPlay(stationB)
        val genB = harnessB.coordinator.activeStreamGeneration
        assertTrue("Watchdog should be active while B buffers", harnessB.watchdogActive)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = genB,
        )

        harnessB.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harnessB.state.value.playbackStatus)
        assertEquals(stationB, harnessB.state.value.currentStation)
        assertFalse("Watchdog must be canceled once B is PLAYING", harnessB.watchdogActive)
        assertTrue("Timers must be active once B is PLAYING", harnessB.timersActive)
    }

    @Test
    fun `compiled playback coordinator drops pending MediaController callbacks when play withdrawn by pause or ambient`() {
        // [P2-5] Pending MediaController future must neither start playback after pause()
        // nor overwrite AMBIENT_LOCAL with ERROR when connection fails.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")

        // (a) Play A -> pause() while future connecting -> future completes -> zero playStation calls!
        val harnessPause = CoordinatorTestHarness(listOf(stationA))
        harnessPause.coordinator.beginHttpsStationPlay(stationA)
        assertTrue(harnessPause.coordinator.hasPendingPlayIntentForTest())
        harnessPause.coordinator.pauseActivePlayback()
        assertFalse(harnessPause.coordinator.hasPendingPlayIntentForTest())
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harnessPause.state.value.playbackStatus)

        val handleA = FakeMediaControllerHandle()
        harnessPause.connections.single().completeSuccess(handleA)
        assertTrue("Withdrawn play must never start playback when future resolves", handleA.playedCalls.isEmpty())
        assertFalse(harnessPause.coordinator.hasPendingPlayIntentForTest())
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harnessPause.state.value.playbackStatus)

        // (b) Play A -> switch to ambient while future connecting -> future FAILS ->
        // state MUST stay AMBIENT_LOCAL with ambient timer active (never ERROR!).
        WorldRadioPlaybackBus.resetForTests()
        val harnessAmbient = CoordinatorTestHarness(listOf(stationA))
        harnessAmbient.coordinator.beginHttpsStationPlay(stationA)
        assertTrue(harnessAmbient.coordinator.switchToAmbientLocal { true })
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, harnessAmbient.state.value.playbackStatus)
        assertTrue(harnessAmbient.state.value.ambientPlaying)
        assertTrue("Ambient timer must be active", harnessAmbient.timersActive)

        harnessAmbient.connections.single().completeFailure(IllegalStateException("service-bind-failed"))
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, harnessAmbient.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, harnessAmbient.state.value.networkMode)
        assertTrue(harnessAmbient.state.value.ambientPlaying)
        assertTrue("Ambient timer must remain active after withdrawn future fails", harnessAmbient.timersActive)
    }

    @Test
    fun `compiled playback coordinator invalidates controller cache on reset or disconnect while preserving newer session`() {
        // [P2-6] Matching bus.reset() and disconnected cached controller force reconnection,
        // while delayed disconnect/reset from session A leaves session B intact.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")
        val harness = CoordinatorTestHarness(listOf(stationA, stationB))

        // (a) Play A -> connect ctrl1 -> bus.reset() -> clears cache so play B builds fresh conn2.
        harness.coordinator.beginHttpsStationPlay(stationA)
        assertEquals(1, harness.connections.size)
        val conn1 = harness.connections[0]
        val ctrl1 = FakeMediaControllerHandle()
        conn1.completeSuccess(ctrl1)
        assertEquals(1, ctrl1.playedCalls.size)

        WorldRadioPlaybackBus.reset()
        val staleResetSnapshot = WorldRadioPlaybackBus.state.value
        harness.coordinator.handleBusSnapshot(staleResetSnapshot)
        assertTrue("ctrl1 must be released on matching bus.reset()", ctrl1.released)
        assertFalse(harness.coordinator.hasCachedControllerForTest())

        harness.coordinator.beginHttpsStationPlay(stationB)
        assertEquals("Play B after reset must open a fresh connection", 2, harness.connections.size)
        val conn2 = harness.connections[1]
        val ctrl2 = FakeMediaControllerHandle()
        conn2.completeSuccess(ctrl2)
        assertEquals(listOf("st-b"), ctrl2.playedCalls.map { it.first.stationUuid })

        // (b) Cached controller with isConnected == false is discarded and reconnected on next play.
        ctrl2.connected = false
        harness.coordinator.beginHttpsStationPlay(stationA)
        assertTrue("Disconnected ctrl2 must be released before reconnecting", ctrl2.released)
        assertEquals("Disconnected cached controller must build fresh conn3", 3, harness.connections.size)
        val conn3 = harness.connections[2]
        val ctrl3 = FakeMediaControllerHandle()
        conn3.completeSuccess(ctrl3)
        assertEquals(listOf("st-a"), ctrl3.playedCalls.map { it.first.stationUuid })

        // (c) Delayed onControllerDisconnected(conn1.id) and delayed stale reset snapshot from A
        // MUST leave active ctrl3 completely intact!
        harness.coordinator.onControllerDisconnected(conn1.connectionId)
        harness.coordinator.handleBusSnapshot(staleResetSnapshot)
        assertFalse("Delayed disconnect/reset from A must never release active ctrl3", ctrl3.released)
        assertTrue(harness.coordinator.hasCachedControllerForTest())

        harness.coordinator.beginHttpsStationPlay(stationB)
        assertEquals("Active ctrl3 should be reused without creating conn4", 3, harness.connections.size)
        assertEquals(listOf("st-a", "st-b"), ctrl3.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `compiled playback coordinator reconciles offline to online reconnect without new player event`() {
        // [P2-7] Brief offline -> online while bus.isPlaying stays true (no new player event)
        // restores PLAYING with cleared blank title and restarts timers.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val harness = CoordinatorTestHarness(listOf(stationA))

        harness.coordinator.beginHttpsStationPlay(stationA)
        val genA = harness.coordinator.activeStreamGeneration
        harness.connections.single().completeSuccess(FakeMediaControllerHandle())
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = genA)
        WorldRadioPlaybackBus.updateIcyTitle("Before blip", expectedGeneration = genA)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harness.state.value.playbackStatus)
        assertEquals("Before blip", harness.state.value.icyTitle)
        assertTrue(harness.timersActive)

        // Go offline: clears bus ICY title; bus collector consumes cleared snapshot while offline -> OFFLINE_BLOCKED.
        harness.coordinator.onNetworkOnlineChanged(false)
        assertEquals("", WorldRadioPlaybackBus.state.value.icyTitle)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness.state.value.playbackStatus)
        assertFalse("Timers must stop while OFFLINE_BLOCKED", harness.timersActive)
        assertTrue("Bus player is still playing from buffer", WorldRadioPlaybackBus.state.value.isPlaying)

        // Reconnect online with NO new player event: MUST reconcile back to PLAYING with blank title & active timers!
        harness.coordinator.onNetworkOnlineChanged(true)
        assertTrue(harness.state.value.isOnline)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harness.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.STREAMING_HTTPS, harness.state.value.networkMode)
        assertEquals("", harness.state.value.icyTitle)
        assertTrue("Timers must restart on online reconnect reconciliation", harness.timersActive)
        assertFalse(harness.watchdogActive)

        // Fresh metadata after reconnect updates title cleanly.
        WorldRadioPlaybackBus.updateIcyTitle("After reconnect", expectedGeneration = genA)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("After reconnect", harness.state.value.icyTitle)

        // Changed state during offline (BUFFERING) also reconciles cleanly and arms watchdog.
        harness.coordinator.onNetworkOnlineChanged(false)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness.state.value.playbackStatus)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_BUFFERING, isPlaying = false, playWhenReady = true, expectedGeneration = genA)
        harness.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness.state.value.playbackStatus)
        assertEquals("", harness.state.value.icyTitle)
        assertTrue("Reconnect into BUFFERING should arm buffering watchdog", harness.watchdogActive)

        // Idle, ambient, and air-gapped states remain unaffected on reconnect.
        val idleHarness = CoordinatorTestHarness(listOf(stationA))
        idleHarness.coordinator.onNetworkOnlineChanged(false)
        idleHarness.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.IDLE, idleHarness.state.value.playbackStatus)
        assertFalse(idleHarness.timersActive)

        val ambientHarness = CoordinatorTestHarness(listOf(stationA))
        assertTrue(ambientHarness.coordinator.switchToAmbientLocal { true })
        ambientHarness.coordinator.onNetworkOnlineChanged(false)
        ambientHarness.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, ambientHarness.state.value.playbackStatus)
        assertTrue(ambientHarness.timersActive)

        val airGapHarness = CoordinatorTestHarness(listOf(stationA))
        airGapHarness.state.value = airGapHarness.state.value.copy(
            airGappedMode = true,
            isOnline = false,
            playbackStatus = WorldRadioPlaybackStatus.OFFLINE_BLOCKED,
            networkMode = WorldRadioNetworkMode.OFFLINE_BLOCKED,
        )
        airGapHarness.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, airGapHarness.state.value.playbackStatus)
        assertFalse(airGapHarness.timersActive)
    }

    @Test
    fun `paused buffering generation survives reconnect and watchdog without auto skipping and bridge forwards playWhenReadyChanged`() {
        // [P2-1] Reconnecting after pausing during BUFFERING must keep PAUSED without rearming watchdog
        // or auto-skipping to station B; bridge onPlayWhenReadyChanged(false) also reduces cleanly to PAUSED.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) A is BUFFERING on a connected controller; bus holds stale STATE_BUFFERING + playWhenReady=true.
        // User pauses -> offline -> online -> watchdog tick -> MUST stay PAUSED with zero auto-skip to B!
        val harness = CoordinatorTestHarness(listOf(stationA, stationB))
        harness.coordinator.beginHttpsStationPlay(stationA)
        val genA = harness.coordinator.activeStreamGeneration
        val ctrl = FakeMediaControllerHandle()
        harness.connections.single().completeSuccess(ctrl)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = genA,
        )
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness.state.value.playbackStatus)
        assertTrue(harness.watchdogActive)

        harness.coordinator.pauseActivePlayback()
        assertEquals(1, ctrl.pausedCount)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness.state.value.playbackStatus)
        assertFalse("Watchdog must be canceled on pause", harness.watchdogActive)

        // Brief offline -> online while bus STILL reports stale STATE_BUFFERING + playWhenReady=true!
        harness.coordinator.onNetworkOnlineChanged(false)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        harness.coordinator.onNetworkOnlineChanged(true)
        assertEquals("Reconnect after user pause must remain PAUSED", WorldRadioPlaybackStatus.PAUSED, harness.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, harness.state.value.networkMode)
        assertFalse("Reconnect after pause must NOT rearm watchdog", harness.watchdogActive)

        // Even a stale watchdog timeout MUST NOT auto-skip to station B!
        harness.coordinator.onBufferingWatchdogTimeout(stationA, genA)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness.state.value.playbackStatus)
        assertEquals(listOf("st-a"), ctrl.playedCalls.map { it.first.stationUuid })

        // Explicit user play/resume clears pausedGeneration and resumes cleanly.
        harness.coordinator.beginHttpsStationPlay(stationA)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness.state.value.playbackStatus)
        assertTrue(harness.watchdogActive)
        assertEquals(listOf("st-a", "st-a"), ctrl.playedCalls.map { it.first.stationUuid })

        // (b) Compiled WorldRadioPlayerEventBridge forwards origin-checked onPlayWhenReadyChanged(false)
        //     during BUFFERING (dropping empty/invalid EventTimes) -> PAUSED + cancels watchdog!
        WorldRadioPlaybackBus.resetForTests()
        val bridgeHarness = CoordinatorTestHarness(listOf(stationA, stationB))
        bridgeHarness.coordinator.beginHttpsStationPlay(stationA)
        val genBridge = bridgeHarness.coordinator.activeStreamGeneration
        bridgeHarness.connections.single().completeSuccess(FakeMediaControllerHandle())
        val itemA = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(genBridge, "st-a"))
            .build()
        val timelineA = singleWindowTimeline(itemA)
        val eventTimeA = singleWindowEventTime(itemA)
        val emptyEventTime = AnalyticsListener.EventTime(1L, Timeline.EMPTY, 0, null, 0L, timelineA, 0, null, 0L, 0L)

        var currentPlayWhenReady = true
        val fakePlayer = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_BUFFERING
                "isPlaying" -> false
                "getPlayWhenReady" -> currentPlayWhenReady
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> itemA
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge = WorldRadioPlayerEventBridge(fakePlayer)

        // Start buffering normally.
        bridge.onPlaybackStateChanged(eventTimeA, Player.STATE_BUFFERING)
        bridgeHarness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, bridgeHarness.state.value.playbackStatus)
        assertTrue(bridgeHarness.watchdogActive)

        // Empty-timeline onPlayWhenReadyChanged(false) MUST be ignored!
        bridge.onPlayWhenReadyChanged(emptyEventTime, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridgeHarness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, bridgeHarness.state.value.playbackStatus)

        // Origin-checked onPlayWhenReadyChanged(false) transitions BUFFERING -> PAUSED and cancels watchdog!
        currentPlayWhenReady = false
        bridge.onPlayWhenReadyChanged(eventTimeA, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridgeHarness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, bridgeHarness.state.value.playbackStatus)
        assertFalse("Confirmed pause during BUFFERING must cancel watchdog", bridgeHarness.watchdogActive)

        // Brief offline -> online preserves PAUSED and keeps watchdog canceled!
        bridgeHarness.coordinator.onNetworkOnlineChanged(false)
        bridgeHarness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        bridgeHarness.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, bridgeHarness.state.value.playbackStatus)
        assertFalse(bridgeHarness.watchdogActive)

        // Confirmed resume via onPlayWhenReadyChanged(true) returns cleanly to BUFFERING.
        currentPlayWhenReady = true
        bridge.onPlayWhenReadyChanged(eventTimeA, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridgeHarness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, bridgeHarness.state.value.playbackStatus)
    }

    @Test
    fun `unchanged online refresh and background reconnect before reset both reduce UI cleanly without stranding generation`() {
        // [P2-2] Connectivity reconciliation MUST share the exact main-thread reset reduction path
        // so it never zeroes activeStreamGeneration without reducing UI state.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")

        // (a) Repro 1: Play A ("Now A") -> error -> bus.reset() -> unchanged-online refresh BEFORE bus collection.
        val harness1 = CoordinatorTestHarness(listOf(stationA))
        harness1.coordinator.beginHttpsStationPlay(stationA)
        val gen1 = harness1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        harness1.connections.single().completeSuccess(ctrl1)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = gen1)
        WorldRadioPlaybackBus.updateIcyTitle("Now A", expectedGeneration = gen1)
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harness1.state.value.playbackStatus)
        assertEquals("Now A", harness1.state.value.icyTitle)
        assertTrue(harness1.timersActive)

        WorldRadioPlaybackBus.reportError("ERR_A", expectedGeneration = gen1)
        WorldRadioPlaybackBus.reset()

        // Unchanged-online refresh runs BEFORE bus collector: MUST reduce UI cleanly to IDLE!
        harness1.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.IDLE, harness1.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, harness1.state.value.networkMode)
        assertEquals("", harness1.state.value.icyTitle)
        assertFalse("Timers must stop after unchanged-online reset reduction", harness1.timersActive)
        assertFalse(harness1.watchdogActive)
        assertTrue("Cached controller must be released on reset", ctrl1.released)
        assertEquals(0L, harness1.coordinator.activeStreamGeneration)

        // Subsequent bus collection stays cleanly IDLE.
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.IDLE, harness1.state.value.playbackStatus)
        assertEquals("", harness1.state.value.icyTitle)
        assertFalse(harness1.timersActive)

        // (b) Repro 2: Reset occurs BETWEEN background reconnect applyNetworkOnlineState(true)
        //     and Main-thread reconcileConnectivityOnMain() -> MUST reduce to IDLE (never stuck in BUFFERING!).
        WorldRadioPlaybackBus.resetForTests()
        val harness2 = CoordinatorTestHarness(listOf(stationA))
        harness2.coordinator.beginHttpsStationPlay(stationA)
        val gen2 = harness2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        harness2.connections.single().completeSuccess(ctrl2)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_BUFFERING, isPlaying = false, playWhenReady = true, expectedGeneration = gen2)
        harness2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        // Go offline -> OFFLINE_BLOCKED.
        harness2.coordinator.onNetworkOnlineChanged(false)
        harness2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness2.state.value.playbackStatus)

        // Background ConnectivityThread runs applyNetworkOnlineState(true), then bus.reset() occurs BEFORE Main runs!
        harness2.coordinator.applyNetworkOnlineState(true)
        WorldRadioPlaybackBus.reset()

        // Main thread runs reconcileConnectivityOnMain(): re-reads latest bus and reduces cleanly to IDLE!
        harness2.coordinator.reconcileConnectivityOnMain()
        assertEquals(WorldRadioPlaybackStatus.IDLE, harness2.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, harness2.state.value.networkMode)
        assertEquals("", harness2.state.value.icyTitle)
        assertTrue("ctrl2 must be released on mid-flight reset", ctrl2.released)
        assertEquals(0L, harness2.coordinator.activeStreamGeneration)
        assertFalse(harness2.watchdogActive)
        assertFalse(harness2.timersActive)
    }

    @Test
    fun `offline stream error with STATE_IDLE triggers single recovery when reconnect precedes bus collection`() {
        // [P2-3] Play A -> offline title-clear collected -> A error + STATE_IDLE -> reconnect online BEFORE
        // collector runs -> unified pipeline MUST recover/auto-skip once (never silently drop active error!).
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) 2-station pool: reconnect runs synchronously on Main BEFORE collector -> auto-skips to B ONCE.
        val harness = CoordinatorTestHarness(listOf(stationA, stationB))
        harness.coordinator.beginHttpsStationPlay(stationA)
        val genA = harness.coordinator.activeStreamGeneration
        val ctrl = FakeMediaControllerHandle()
        harness.connections.single().completeSuccess(ctrl)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = genA)
        WorldRadioPlaybackBus.updateIcyTitle("Track A", expectedGeneration = genA)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        // Offline title-clear collected -> OFFLINE_BLOCKED.
        harness.coordinator.onNetworkOnlineChanged(false)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness.state.value.playbackStatus)

        // A fails with errorSequence=1 + STATE_IDLE while offline.
        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genA)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_IDLE, isPlaying = false, playWhenReady = false, expectedGeneration = genA)
        val errorSnapshot = WorldRadioPlaybackBus.state.value

        // Connectivity returns BEFORE bus collector runs!
        harness.coordinator.onNetworkOnlineChanged(true)
        assertEquals("Active stream error must trigger auto-skip to Station B", stationB, harness.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness.state.value.playbackStatus)
        assertEquals(1, harness.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl.playedCalls.map { it.first.stationUuid })

        // Subsequent collector invocation with the already-consumed error snapshot MUST NOT double-recover!
        harness.coordinator.handleBusSnapshot(errorSnapshot)
        assertEquals(stationB, harness.state.value.currentStation)
        assertEquals(listOf("st-a", "st-b"), ctrl.playedCalls.map { it.first.stationUuid })

        // (b) 1-station pool: background applyNetworkOnlineState(true) sets provisional IDLE, then collector
        //     runs handleBusSnapshot BEFORE reconcileConnectivityOnMain() -> single ERROR transition!
        WorldRadioPlaybackBus.resetForTests()
        val harnessSingle = CoordinatorTestHarness(listOf(stationA))
        harnessSingle.coordinator.beginHttpsStationPlay(stationA)
        val genSingle = harnessSingle.coordinator.activeStreamGeneration
        harnessSingle.connections.single().completeSuccess(FakeMediaControllerHandle())
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = genSingle)
        WorldRadioPlaybackBus.updateIcyTitle("Solo A", expectedGeneration = genSingle)
        harnessSingle.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        harnessSingle.coordinator.onNetworkOnlineChanged(false)
        harnessSingle.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genSingle)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_IDLE, isPlaying = false, playWhenReady = false, expectedGeneration = genSingle)

        harnessSingle.coordinator.applyNetworkOnlineState(true)
        harnessSingle.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        harnessSingle.coordinator.reconcileConnectivityOnMain()
        assertEquals(WorldRadioPlaybackStatus.ERROR, harnessSingle.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, harnessSingle.state.value.playbackReason)
        assertFalse(harnessSingle.timersActive)
    }

    @Test
    fun `controller connection completing while offline retires unplayed request cleanly without phantom watchdog error`() {
        // [P2-4] Start A -> lose network -> controller future completes while offline -> reconnect online
        // -> advance past watchdog -> 0 play calls, watchdog canceled, UI transitions OFFLINE_BLOCKED -> IDLE (NEVER ERROR!).
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")

        // (a) Background applyNetworkOnlineState(false) runs before future completes on Main.
        val harness1 = CoordinatorTestHarness(listOf(stationA))
        harness1.coordinator.beginHttpsStationPlay(stationA)
        val genA1 = harness1.coordinator.activeStreamGeneration
        // Collect initial empty-title bus snapshot while online.
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertTrue(harness1.watchdogActive)
        assertTrue(harness1.coordinator.hasPendingPlayIntentForTest())

        // Lose network (background callback updates isOnline=false), then controller future completes while offline.
        harness1.coordinator.applyNetworkOnlineState(false)
        val ctrl1 = FakeMediaControllerHandle()
        harness1.connections.single().completeSuccess(ctrl1)

        assertTrue("Offline completion must NOT dispatch playStation", ctrl1.playedCalls.isEmpty())
        assertFalse("Unplayed request retirement must cancel watchdog", harness1.watchdogActive)
        assertFalse("Pending play intent must be cleared", harness1.coordinator.hasPendingPlayIntentForTest())
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness1.state.value.playbackStatus)

        // Reconnect online and fire original watchdog deadline: MUST stay IDLE, NEVER ERROR!
        harness1.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.IDLE, harness1.state.value.playbackStatus)
        assertFalse(harness1.watchdogActive)
        harness1.coordinator.onBufferingWatchdogTimeout(stationA, genA1)
        assertEquals("Unplayed retired station must NEVER time out into ERROR", WorldRadioPlaybackStatus.IDLE, harness1.state.value.playbackStatus)
        assertTrue(ctrl1.playedCalls.isEmpty())

        // (b) Main-thread onNetworkOnlineChanged(false) BEFORE future completes also retires immediately.
        WorldRadioPlaybackBus.resetForTests()
        val harness2 = CoordinatorTestHarness(listOf(stationA))
        harness2.coordinator.beginHttpsStationPlay(stationA)
        val genA2 = harness2.coordinator.activeStreamGeneration
        harness2.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness2.state.value.playbackStatus)
        assertFalse(harness2.watchdogActive)
        assertFalse(harness2.coordinator.hasPendingPlayIntentForTest())

        val ctrl2 = FakeMediaControllerHandle()
        harness2.connections.single().completeSuccess(ctrl2)
        assertTrue(ctrl2.playedCalls.isEmpty())

        harness2.coordinator.onNetworkOnlineChanged(true)
        harness2.coordinator.onBufferingWatchdogTimeout(stationA, genA2)
        assertEquals(WorldRadioPlaybackStatus.IDLE, harness2.state.value.playbackStatus)
        assertTrue(ctrl2.playedCalls.isEmpty())
    }

    @Test
    fun `failed local ambient startup clears stopped playing or buffering stream state and stops timers`() {
        // [P2-5] If ambientEngine.start() fails after stopping radio playback, UI must transition to IDLE
        // (or OFFLINE_BLOCKED when offline), clear title, stop timers, and keep watchdog canceled.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")

        // (a) A is PLAYING with title "Now A" and ticker active -> ambient start returns false -> IDLE!
        val harnessPlaying = CoordinatorTestHarness(listOf(stationA))
        harnessPlaying.coordinator.beginHttpsStationPlay(stationA)
        val genPlaying = harnessPlaying.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        harnessPlaying.connections.single().completeSuccess(ctrl1)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = genPlaying)
        WorldRadioPlaybackBus.updateIcyTitle("Now A", expectedGeneration = genPlaying)
        harnessPlaying.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harnessPlaying.state.value.playbackStatus)
        assertEquals("Now A", harnessPlaying.state.value.icyTitle)
        assertTrue(harnessPlaying.timersActive)

        assertFalse(harnessPlaying.coordinator.switchToAmbientLocal { false })
        assertEquals(1, ctrl1.stoppedCount)
        assertFalse(harnessPlaying.state.value.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.IDLE, harnessPlaying.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, harnessPlaying.state.value.networkMode)
        assertEquals("", harnessPlaying.state.value.icyTitle)
        assertFalse("Timers must stop when ambient startup fails after stopping stream", harnessPlaying.timersActive)
        assertFalse("Bus streamActive must be cleared", WorldRadioPlaybackBus.state.value.streamActive)

        // (a2) Offline variant -> OFFLINE_BLOCKED.
        harnessPlaying.coordinator.onNetworkOnlineChanged(false)
        assertFalse(harnessPlaying.coordinator.switchToAmbientLocal { false })
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harnessPlaying.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.OFFLINE_BLOCKED, harnessPlaying.state.value.networkMode)
        assertFalse(harnessPlaying.timersActive)

        // (b) A is connecting (BUFFERING with pending future and active watchdog) -> ambient fails -> IDLE!
        WorldRadioPlaybackBus.resetForTests()
        val harnessBuffering = CoordinatorTestHarness(listOf(stationA))
        harnessBuffering.coordinator.beginHttpsStationPlay(stationA)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harnessBuffering.state.value.playbackStatus)
        assertTrue(harnessBuffering.watchdogActive)
        assertTrue(harnessBuffering.coordinator.hasPendingPlayIntentForTest())

        assertFalse(harnessBuffering.coordinator.switchToAmbientLocal { false })
        assertEquals(WorldRadioPlaybackStatus.IDLE, harnessBuffering.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, harnessBuffering.state.value.networkMode)
        assertFalse("Watchdog must stay canceled after failed ambient startup", harnessBuffering.watchdogActive)
        assertFalse("Pending play intent must stay cleared", harnessBuffering.coordinator.hasPendingPlayIntentForTest())
        assertFalse(harnessBuffering.timersActive)

        // Settling the superseded pending future afterwards must NOT start playback.
        val ctrl2 = FakeMediaControllerHandle()
        harnessBuffering.connections.single().completeSuccess(ctrl2)
        assertTrue(ctrl2.playedCalls.isEmpty())
        assertEquals(WorldRadioPlaybackStatus.IDLE, harnessBuffering.state.value.playbackStatus)
    }

    @Test
    fun `app pause latch clears on newer lock screen resume and keeps stale pre pause snapshots paused`() {
        // [P2-1] App pause captures playWhenReadySequence so stale pre-pause snapshots keep PAUSED,
        // while a strictly newer lock-screen/notification resume clears the latch into PLAYING or BUFFERING.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) Buffer A -> app pause -> stale pre-pause snapshot stays PAUSED -> onPlayWhenReadyChanged(false) ->
        //     lock-screen resume onPlayWhenReadyChanged(true) + isPlaying=true -> PLAYING with active timers!
        val harness1 = CoordinatorTestHarness(listOf(stationA, stationB))
        harness1.coordinator.requestPlayStation(stationA)
        val gen1 = harness1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        harness1.connections.single().completeSuccess(ctrl1)
        val item1 = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen1, "st-a"))
            .build()
        val eventTime1 = singleWindowEventTime(item1)

        var p1State = Player.STATE_BUFFERING
        var p1Playing = false
        var p1Pwr = true
        val fakePlayer1 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p1State
                "isPlaying" -> p1Playing
                "getPlayWhenReady" -> p1Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item1
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge1 = WorldRadioPlayerEventBridge(fakePlayer1)

        bridge1.onPlaybackStateChanged(eventTime1, Player.STATE_BUFFERING)
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val stalePrePauseSnapshot = WorldRadioPlaybackBus.state.value
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness1.state.value.playbackStatus)

        harness1.coordinator.pauseActivePlayback()
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness1.state.value.playbackStatus)
        assertFalse(harness1.watchdogActive)

        // Stale pre-pause playWhenReady=true snapshot MUST keep PAUSED latch intact!
        harness1.coordinator.handleBusSnapshot(stalePrePauseSnapshot)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness1.state.value.playbackStatus)
        assertFalse(harness1.watchdogActive)

        // ExoPlayer confirms pause via onPlayWhenReadyChanged(false).
        p1Pwr = false
        bridge1.onPlayWhenReadyChanged(eventTime1, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness1.state.value.playbackStatus)

        // Lock-screen / notification resumes with onPlayWhenReadyChanged(true) while still BUFFERING ->
        // MUST clear app pause latch, transition PAUSED -> BUFFERING, and rearm watchdog!
        p1Pwr = true
        bridge1.onPlayWhenReadyChanged(eventTime1, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness1.state.value.playbackStatus)
        assertTrue("Lock-screen resume into BUFFERING must rearm watchdog", harness1.watchdogActive)

        // Then playback starts (isPlaying=true) -> PLAYING with active timers!
        p1State = Player.STATE_READY
        p1Playing = true
        bridge1.onIsPlayingChanged(eventTime1, true)
        harness1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harness1.state.value.playbackStatus)
        assertTrue("Lock-screen resume to PLAYING must activate timers", harness1.timersActive)
        assertFalse(harness1.watchdogActive)

        // (b) Same lock-screen resume WITH a brief offline interval before reconnect -> PLAYING with active timers!
        WorldRadioPlaybackBus.resetForTests()
        val harness2 = CoordinatorTestHarness(listOf(stationA))
        harness2.coordinator.requestPlayStation(stationA)
        val gen2 = harness2.coordinator.activeStreamGeneration
        harness2.connections.single().completeSuccess(FakeMediaControllerHandle())
        val item2 = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a"))
            .build()
        val eventTime2 = singleWindowEventTime(item2)

        var p2State = Player.STATE_BUFFERING
        var p2Playing = false
        var p2Pwr = true
        val fakePlayer2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p2State
                "isPlaying" -> p2Playing
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(fakePlayer2)

        bridge2.onPlaybackStateChanged(eventTime2, Player.STATE_BUFFERING)
        harness2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        harness2.coordinator.pauseActivePlayback()
        p2Pwr = false
        bridge2.onPlayWhenReadyChanged(eventTime2, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        harness2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        // Brief offline interval.
        harness2.networkOnline = false
        harness2.coordinator.onNetworkOnlineChanged(false)
        harness2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, harness2.state.value.playbackStatus)

        // Lock-screen resumes and starts playing from buffer, then online returns.
        p2Pwr = true
        bridge2.onPlayWhenReadyChanged(eventTime2, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        p2State = Player.STATE_READY
        p2Playing = true
        bridge2.onIsPlayingChanged(eventTime2, true)
        harness2.networkOnline = true
        harness2.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harness2.state.value.playbackStatus)
        assertTrue(harness2.timersActive)
        assertFalse(harness2.watchdogActive)
    }

    @Test
    fun `startup watchdog reconciles queued pause playing reset and unseen error before firing timeout`() {
        // [P2-2] Watchdog timeout MUST reconcile the latest bus snapshot on Main BEFORE declaring timeout.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) Queued notification pause before collector drains -> watchdog stays PAUSED, calls [A].
        val hPause = CoordinatorTestHarness(listOf(stationA, stationB))
        hPause.coordinator.requestPlayStation(stationA)
        val genPause = hPause.coordinator.activeStreamGeneration
        val ctrlPause = FakeMediaControllerHandle()
        hPause.connections.single().completeSuccess(ctrlPause)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genPause,
            explicitPlayWhenReadyChange = true,
        )
        hPause.coordinator.onBufferingWatchdogTimeout(stationA, genPause)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, hPause.state.value.playbackStatus)
        assertFalse(hPause.watchdogActive)
        assertEquals(listOf("st-a"), ctrlPause.playedCalls.map { it.first.stationUuid })

        // (b) Queued PLAYING before collector drains -> watchdog transitions to PLAYING, calls [A].
        WorldRadioPlaybackBus.resetForTests()
        val hPlaying = CoordinatorTestHarness(listOf(stationA, stationB))
        hPlaying.coordinator.requestPlayStation(stationA)
        val genPlaying = hPlaying.coordinator.activeStreamGeneration
        val ctrlPlaying = FakeMediaControllerHandle()
        hPlaying.connections.single().completeSuccess(ctrlPlaying)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = genPlaying,
        )
        hPlaying.coordinator.onBufferingWatchdogTimeout(stationA, genPlaying)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, hPlaying.state.value.playbackStatus)
        assertTrue(hPlaying.timersActive)
        assertFalse(hPlaying.watchdogActive)
        assertEquals(listOf("st-a"), ctrlPlaying.playedCalls.map { it.first.stationUuid })

        // (c) Queued bus.reset() before collector drains -> watchdog transitions to IDLE, calls [A].
        WorldRadioPlaybackBus.resetForTests()
        val hReset = CoordinatorTestHarness(listOf(stationA, stationB))
        hReset.coordinator.requestPlayStation(stationA)
        val genReset = hReset.coordinator.activeStreamGeneration
        val ctrlReset = FakeMediaControllerHandle()
        hReset.connections.single().completeSuccess(ctrlReset)
        WorldRadioPlaybackBus.reset()
        hReset.coordinator.onBufferingWatchdogTimeout(stationA, genReset)
        assertEquals(WorldRadioPlaybackStatus.IDLE, hReset.state.value.playbackStatus)
        assertTrue(ctrlReset.released)
        assertEquals(0L, hReset.coordinator.activeStreamGeneration)
        assertFalse(hReset.watchdogActive)
        assertEquals(1, hReset.connections.size)
        assertEquals(listOf("st-a"), ctrlReset.playedCalls.map { it.first.stationUuid })

        // (d) Queued unseen A error + STATE_IDLE before collector drains -> recovers ONCE to [A, B], retryAttempt=1!
        WorldRadioPlaybackBus.resetForTests()
        val hError = CoordinatorTestHarness(listOf(stationA, stationB))
        hError.coordinator.requestPlayStation(stationA)
        val genErr = hError.coordinator.activeStreamGeneration
        val ctrlErr = FakeMediaControllerHandle()
        hError.connections.single().completeSuccess(ctrlErr)
        WorldRadioPlaybackBus.reportError("ERR_A", expectedGeneration = genErr)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = genErr,
        )
        val staleErrSnapshot = WorldRadioPlaybackBus.state.value
        hError.coordinator.onBufferingWatchdogTimeout(stationA, genErr)
        assertEquals(stationB, hError.state.value.currentStation)
        assertEquals(1, hError.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrlErr.playedCalls.map { it.first.stationUuid })
        // Subsequent collector drain MUST NOT recover a second time!
        hError.coordinator.handleBusSnapshot(staleErrSnapshot)
        assertEquals(1, hError.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrlErr.playedCalls.map { it.first.stationUuid })

        // (e) Genuine pre-prepare initial STATE_IDLE timeout STILL recovers to [A, B]!
        WorldRadioPlaybackBus.resetForTests()
        val hGenuine = CoordinatorTestHarness(listOf(stationA, stationB))
        hGenuine.coordinator.requestPlayStation(stationA)
        val genGenuine = hGenuine.coordinator.activeStreamGeneration
        val ctrlGenuine = FakeMediaControllerHandle()
        hGenuine.connections.single().completeSuccess(ctrlGenuine)
        hGenuine.coordinator.onBufferingWatchdogTimeout(stationA, genGenuine)
        assertEquals(stationB, hGenuine.state.value.currentStation)
        assertEquals(1, hGenuine.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrlGenuine.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `conflated resume plus error while UI is paused triggers single recovery while paused errors remain suppressed`() {
        // [P2-3] Bridge-only pause collected as PAUSED -> conflated resume (playWhenReady=true, explicitPaused=false)
        // + A error + STATE_IDLE MUST supersede stale UI PAUSED and recover ONCE to [A, B].
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val harness = CoordinatorTestHarness(listOf(stationA, stationB))
        harness.coordinator.requestPlayStation(stationA)
        val genA = harness.coordinator.activeStreamGeneration
        val ctrl = FakeMediaControllerHandle()
        harness.connections.single().completeSuccess(ctrl)
        val itemA = MediaItem.Builder()
            .setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(genA, "st-a"))
            .build()
        val eventTimeA = singleWindowEventTime(itemA)

        var pState = Player.STATE_BUFFERING
        var pPwr = true
        val fakePlayer = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> pState
                "isPlaying" -> false
                "getPlayWhenReady" -> pPwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> itemA
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge = WorldRadioPlayerEventBridge(fakePlayer)

        // Bridge-only pause -> collect PAUSED.
        pPwr = false
        bridge.onPlayWhenReadyChanged(eventTimeA, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness.state.value.playbackStatus)
        assertFalse(harness.watchdogActive)

        // Negative check: error arriving while STILL genuinely paused (explicitPaused=true) remains suppressed!
        bridge.onPlayerError(
            eventTimeA,
            TestPlaybackException("paused-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED),
        )
        harness.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, harness.state.value.playbackStatus)
        assertEquals(listOf("st-a"), ctrl.playedCalls.map { it.first.stationUuid })

        // Conflated resume (playWhenReady=true, explicitPaused=false) + A error + STATE_IDLE BEFORE next collection!
        pPwr = true
        bridge.onPlayWhenReadyChanged(eventTimeA, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridge.onPlayerError(
            eventTimeA,
            TestPlaybackException("resumed-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED),
        )
        pState = Player.STATE_IDLE
        bridge.onPlaybackStateChanged(eventTimeA, Player.STATE_IDLE)

        // Single collection MUST recover ONCE to [A, B]!
        val conflatedSnapshot = WorldRadioPlaybackBus.state.value
        assertTrue(conflatedSnapshot.playWhenReady)
        assertFalse(conflatedSnapshot.explicitPaused)
        harness.coordinator.handleBusSnapshot(conflatedSnapshot)
        assertEquals(stationB, harness.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, harness.state.value.playbackStatus)
        assertEquals(1, harness.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `play time connectivity refresh never reprocesses outgoing station preserving retry limit and avoiding double dispatch`() {
        // [P2-4] Exercises the ACTUAL play-time connectivity refresh path (requestPlayStation + sampleOnlineConnectivity).
        val stations = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/s$i.mp3")
        }

        // (a) st-1 reaches PLAYING, then fails with error + STATE_IDLE, and every auto-skipped station fails in turn:
        //     auto-skip MUST stop strictly at MAX_AUTO_SKIP_ATTEMPTS (5 skips / 6 total plays), NEVER 6 skips / 7 plays!
        val harnessRetry = CoordinatorTestHarness(stations)
        harnessRetry.coordinator.requestPlayStation(stations[0])
        val ctrlRetry = FakeMediaControllerHandle()
        harnessRetry.connections.single().completeSuccess(ctrlRetry)
        val gen1 = harnessRetry.coordinator.activeStreamGeneration
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = gen1,
        )
        harnessRetry.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, harnessRetry.state.value.playbackStatus)

        val observedSkipRetryAttempts = mutableListOf<Int>()
        for (step in 1..6) {
            val activeGen = harnessRetry.coordinator.activeStreamGeneration
            assertTrue("Expected active stream generation before failure #$step", activeGen > 0L)
            WorldRadioPlaybackBus.reportError("ERR_$step", expectedGeneration = activeGen)
            WorldRadioPlaybackBus.updatePlayerSnapshot(
                playbackState = Player.STATE_IDLE,
                isPlaying = false,
                playWhenReady = true,
                expectedGeneration = activeGen,
            )
            harnessRetry.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
            if (step <= WorldRadioPlaybackMachine.MAX_AUTO_SKIP_ATTEMPTS) {
                assertEquals(WorldRadioPlaybackStatus.BUFFERING, harnessRetry.state.value.playbackStatus)
                observedSkipRetryAttempts.add(harnessRetry.state.value.retryAttempt)
            }
        }

        assertEquals(listOf(1, 2, 3, 4, 5), observedSkipRetryAttempts)
        assertEquals(WorldRadioPlaybackStatus.ERROR, harnessRetry.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, harnessRetry.state.value.playbackReason)
        assertEquals(
            "Expected strictly 1 initial play + 5 auto-skips = 6 total plays",
            6,
            ctrlRetry.playedCalls.size,
        )
        assertEquals(
            "Play-time connectivity sampling must have run for all 6 plays",
            6,
            harnessRetry.connectivitySamplesCount,
        )

        // (b) Manual requestPlayStation(st-2) while st-1 has an uncollected pending error + STATE_IDLE:
        //     MUST dispatch strictly [st-1, st-2] ONCE (NEVER [st-1, st-2, st-2]!).
        WorldRadioPlaybackBus.resetForTests()
        val harnessManual = CoordinatorTestHarness(listOf(stations[0], stations[1]))
        harnessManual.coordinator.requestPlayStation(stations[0])
        val ctrlManual = FakeMediaControllerHandle()
        harnessManual.connections.single().completeSuccess(ctrlManual)
        val genManual1 = harnessManual.coordinator.activeStreamGeneration
        WorldRadioPlaybackBus.reportError("PENDING_ERR_A", expectedGeneration = genManual1)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = genManual1,
        )

        harnessManual.coordinator.requestPlayStation(stations[1], resetRetries = true)
        harnessManual.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(stations[1], harnessManual.state.value.currentStation)
        assertEquals(0, harnessManual.state.value.retryAttempt)
        assertEquals(
            "Manual playStation(B) with uncollected A error must dispatch strictly [st-1, st-2]",
            listOf("st-1", "st-2"),
            ctrlManual.playedCalls.map { it.first.stationUuid },
        )
        assertEquals(2, harnessManual.connectivitySamplesCount)
    }

    @Test
    fun `confirmed bridge pause with STATE_IDLE stops active UI and prevents watchdog skip while unpaused idle still times out`() {
        // [P2-1] Conflated explicitPaused=true + STATE_IDLE (with or without error) MUST reduce
        // BOTH BUFFERING and PLAYING cleanly to PAUSED with timers/watchdog stopped.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a1) A in BUFFERING -> conflated explicit false + error + STATE_IDLE -> timeout BEFORE collector -> PAUSED on [A]!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_BUFFERING, isPlaying = false, playWhenReady = false, expectedGeneration = gen1, explicitPlayWhenReadyChange = true)
        WorldRadioPlaybackBus.reportError("PAUSED_ERR_1", expectedGeneration = gen1)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_IDLE, isPlaying = false, playWhenReady = false, expectedGeneration = gen1)

        h1.coordinator.onBufferingWatchdogTimeout(stationA, gen1)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h1.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, h1.state.value.networkMode)
        assertEquals(0, h1.state.value.retryAttempt)
        assertFalse(h1.watchdogActive)
        assertFalse(h1.timersActive)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (a2) A in BUFFERING -> conflated explicit false + error + STATE_IDLE -> collector THEN timeout -> PAUSED on [A]!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_BUFFERING, isPlaying = false, playWhenReady = false, expectedGeneration = gen2, explicitPlayWhenReadyChange = true)
        WorldRadioPlaybackBus.reportError("PAUSED_ERR_2", expectedGeneration = gen2)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_IDLE, isPlaying = false, playWhenReady = false, expectedGeneration = gen2)

        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h2.coordinator.onBufferingWatchdogTimeout(stationA, gen2)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h2.state.value.playbackStatus)
        assertEquals(0, h2.state.value.retryAttempt)
        assertFalse(h2.watchdogActive)
        assertEquals(listOf("st-a"), ctrl2.playedCalls.map { it.first.stationUuid })

        // (a3) A in BUFFERING -> confirmed pause + STATE_IDLE WITHOUT error -> PAUSED on [A], no watchdog skip!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(listOf(stationA, stationB))
        h3.coordinator.requestPlayStation(stationA)
        val gen3 = h3.coordinator.activeStreamGeneration
        val ctrl3 = FakeMediaControllerHandle()
        h3.connections.single().completeSuccess(ctrl3)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_IDLE, isPlaying = false, playWhenReady = false, expectedGeneration = gen3, explicitPlayWhenReadyChange = true)

        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h3.coordinator.onBufferingWatchdogTimeout(stationA, gen3)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h3.state.value.playbackStatus)
        assertFalse(h3.watchdogActive)
        assertEquals(listOf("st-a"), ctrl3.playedCalls.map { it.first.stationUuid })

        // (a4) Control: unpaused pre-prepare STATE_IDLE still times out cleanly to [A, B]!
        WorldRadioPlaybackBus.resetForTests()
        val hControl = CoordinatorTestHarness(listOf(stationA, stationB))
        hControl.coordinator.requestPlayStation(stationA)
        val genCtrl = hControl.coordinator.activeStreamGeneration
        val ctrlControl = FakeMediaControllerHandle()
        hControl.connections.single().completeSuccess(ctrlControl)
        hControl.coordinator.onBufferingWatchdogTimeout(stationA, genCtrl)
        assertEquals(stationB, hControl.state.value.currentStation)
        assertEquals(1, hControl.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrlControl.playedCalls.map { it.first.stationUuid })

        // (b) A in PLAYING -> conflated explicit false + error + STATE_IDLE -> transitions PLAYING -> PAUSED with timers stopped!
        WorldRadioPlaybackBus.resetForTests()
        val hPlaying = CoordinatorTestHarness(listOf(stationA, stationB))
        hPlaying.coordinator.requestPlayStation(stationA)
        val genPlay = hPlaying.coordinator.activeStreamGeneration
        val ctrlPlay = FakeMediaControllerHandle()
        hPlaying.connections.single().completeSuccess(ctrlPlay)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = true, playWhenReady = true, expectedGeneration = genPlay)
        hPlaying.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, hPlaying.state.value.playbackStatus)
        assertTrue(hPlaying.timersActive)

        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_READY, isPlaying = false, playWhenReady = false, expectedGeneration = genPlay, explicitPlayWhenReadyChange = true)
        WorldRadioPlaybackBus.reportError("PAUSED_WHILE_PLAYING_ERR", expectedGeneration = genPlay)
        WorldRadioPlaybackBus.updatePlayerSnapshot(Player.STATE_IDLE, isPlaying = false, playWhenReady = false, expectedGeneration = genPlay)

        hPlaying.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, hPlaying.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, hPlaying.state.value.networkMode)
        assertFalse("Timers must stop when conflated pause+error+IDLE transitions PLAYING to PAUSED", hPlaying.timersActive)
        assertEquals(0, hPlaying.state.value.retryAttempt)
        assertEquals(listOf("st-a"), ctrlPlay.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `delayed playWhenReady true from original Play cannot clear newer app pause while acked resume clears cleanly`() {
        // [P2-2] Delayed onPlayWhenReadyChanged(true) from the original Play (with no pause false ack)
        // must NEVER clear a newer app pause latch, while acked false+true or already-paused+true clears cleanly.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) Dispatch A -> BUFFERING (playWhenReady=false, explicitPaused=false, seq=0) -> app pause() ->
        //     delayed onPlayWhenReadyChanged(true) (seq=1, lastExplicitPauseSeq=0) -> stays PAUSED, watchdog off,
        //     and an A error right then stays [A], retry=0!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        val item1 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen1, "st-a")).build()
        val et1 = singleWindowEventTime(item1)

        var p1Pwr = false
        val player1 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_BUFFERING
                "isPlaying" -> false
                "getPlayWhenReady" -> p1Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item1
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge1 = WorldRadioPlayerEventBridge(player1)

        // Initial BUFFERING before playWhenReady flipped true (seq=0, lastExplicitPauseSeq=0).
        bridge1.onPlaybackStateChanged(et1, Player.STATE_BUFFERING)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(0L, WorldRadioPlaybackBus.state.value.playWhenReadySequence)
        assertEquals(0L, WorldRadioPlaybackBus.state.value.lastExplicitPauseSeq)

        h1.coordinator.pauseActivePlayback()
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h1.state.value.playbackStatus)
        assertFalse(h1.watchdogActive)

        // Delayed true from the ORIGINAL Play arrives BEFORE false ack!
        p1Pwr = true
        bridge1.onPlayWhenReadyChanged(et1, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Delayed true from original Play must keep PAUSED latch", WorldRadioPlaybackStatus.PAUSED, h1.state.value.playbackStatus)
        assertFalse("Watchdog must remain off when delayed original true arrives", h1.watchdogActive)

        // Even an A error arriving before false ack MUST NOT skip to B!
        bridge1.onPlayerError(et1, TestPlaybackException("err-before-false-ack", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h1.state.value.playbackStatus)
        assertEquals(0, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (b) App pause() -> conflated false (seq=1, lastExplicitPauseSeq=1) + true (seq=2, lastExplicitPauseSeq=1)
        //     delivered together BEFORE collection -> clears latch and resumes into BUFFERING with watchdog!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        h2.connections.single().completeSuccess(FakeMediaControllerHandle())
        val item2 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a")).build()
        val et2 = singleWindowEventTime(item2)

        var p2Pwr = false
        val player2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_BUFFERING
                "isPlaying" -> false
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(player2)

        bridge2.onPlaybackStateChanged(et2, Player.STATE_BUFFERING)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h2.coordinator.pauseActivePlayback()

        // Conflated pause ack (false) + newer lock-screen resume (true) BEFORE collection!
        p2Pwr = false
        bridge2.onPlayWhenReadyChanged(et2, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        p2Pwr = true
        bridge2.onPlayWhenReadyChanged(et2, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        assertEquals(1L, WorldRadioPlaybackBus.state.value.lastExplicitPauseSeq)
        assertEquals(2L, WorldRadioPlaybackBus.state.value.playWhenReadySequence)

        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertTrue("Acked conflated resume must clear latch and rearm watchdog", h2.watchdogActive)

        // (c) Already explicitly bridge-paused -> app pause() -> lock-screen true resume -> clears latch cleanly!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(listOf(stationA, stationB))
        h3.coordinator.requestPlayStation(stationA)
        val gen3 = h3.coordinator.activeStreamGeneration
        h3.connections.single().completeSuccess(FakeMediaControllerHandle())
        val item3 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen3, "st-a")).build()
        val et3 = singleWindowEventTime(item3)

        var p3State = Player.STATE_BUFFERING
        var p3Playing = false
        var p3Pwr = false
        val player3 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p3State
                "isPlaying" -> p3Playing
                "getPlayWhenReady" -> p3Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item3
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge3 = WorldRadioPlayerEventBridge(player3)

        bridge3.onPlayWhenReadyChanged(et3, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertTrue(WorldRadioPlaybackBus.state.value.explicitPaused)

        // App calls pause() while player is already explicitly paused (no second false ack expected).
        h3.coordinator.pauseActivePlayback()

        p3Pwr = true
        bridge3.onPlayWhenReadyChanged(et3, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        p3State = Player.STATE_READY
        p3Playing = true
        bridge3.onIsPlayingChanged(et3, true)
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h3.state.value.playbackStatus)
        assertTrue(h3.timersActive)
    }

    @Test
    fun `paused error collected after subsequent reprepare and resume does not skip while post resume error still recovers`() {
        // [P2-3] Error recorded while explicitly paused and collected ONLY AFTER reprepare + resume
        // MUST be consumed without skipping, whereas an error AFTER resume still recovers once.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (a) Notification pause collected -> error + IDLE while paused -> reprepare BUFFERING + resume ->
        //     single collection stays on [A], retry=0, BUFFERING, watchdog armed!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        val item1 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen1, "st-a")).build()
        val et1 = singleWindowEventTime(item1)

        var p1State = Player.STATE_BUFFERING
        var p1Pwr = false
        val player1 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p1State
                "isPlaying" -> false
                "getPlayWhenReady" -> p1Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item1
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge1 = WorldRadioPlayerEventBridge(player1)

        // Collect notification pause on A.
        bridge1.onPlayWhenReadyChanged(et1, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h1.state.value.playbackStatus)
        assertFalse(h1.watchdogActive)

        // Emit error + STATE_IDLE while STILL explicitly paused!
        bridge1.onPlayerError(et1, TestPlaybackException("paused-err-before-reprepare", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p1State = Player.STATE_IDLE
        bridge1.onPlaybackStateChanged(et1, Player.STATE_IDLE)

        // BEFORE collection, reprepare A into BUFFERING and resume (playWhenReady=true, explicitPaused=false)!
        p1State = Player.STATE_BUFFERING
        bridge1.onPlaybackStateChanged(et1, Player.STATE_BUFFERING)
        p1Pwr = true
        bridge1.onPlayWhenReadyChanged(et1, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        val snap = WorldRadioPlaybackBus.state.value
        assertTrue(snap.lastErrorExplicitPaused)
        assertTrue(snap.playWhenReadySequence > snap.lastErrorPlayWhenReadySeq)

        h1.coordinator.handleBusSnapshot(snap)
        assertEquals("Superseded paused error must NOT skip A", stationA, h1.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(0, h1.state.value.retryAttempt)
        assertTrue("Resumed BUFFERING must arm watchdog", h1.watchdogActive)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (b) Reverse order control: pause collected -> resume THEN error + STATE_IDLE -> recovers ONCE to [A, B], retry=1!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        val item2 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a")).build()
        val et2 = singleWindowEventTime(item2)

        var p2State = Player.STATE_BUFFERING
        var p2Pwr = false
        val player2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p2State
                "isPlaying" -> false
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(player2)

        bridge2.onPlayWhenReadyChanged(et2, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h2.state.value.playbackStatus)

        p2Pwr = true
        bridge2.onPlayWhenReadyChanged(et2, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridge2.onPlayerError(et2, TestPlaybackException("post-resume-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p2State = Player.STATE_IDLE
        bridge2.onPlaybackStateChanged(et2, Player.STATE_IDLE)

        val snap2 = WorldRadioPlaybackBus.state.value
        assertFalse(snap2.lastErrorExplicitPaused)
        assertEquals(snap2.playWhenReadySequence, snap2.lastErrorPlayWhenReadySeq)

        h2.coordinator.handleBusSnapshot(snap2)
        assertEquals(stationB, h2.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(1, h2.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl2.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `unpaused active error is not suppressed by playWhenReady toggle in STATE_IDLE and only post error reprepare supersedes it`() {
        // [P2-1] Unpaused errors MUST still recover when player remains STATE_IDLE (even after delayed
        // playWhenReady=true or false+true), and are superseded ONLY by actual post-error reprepare/playback.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (1) A buffering at seq=0 -> offline collected -> unpaused error + STATE_IDLE -> delayed playWhenReady=true
        //     (seq=1, NO pause and NO reprepare) -> reconnect -> MUST recover ONCE to [A, B], retry=1!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        val item1 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen1, "st-a")).build()
        val et1 = singleWindowEventTime(item1)

        var p1State = Player.STATE_BUFFERING
        var p1Pwr = false
        val player1 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p1State
                "isPlaying" -> false
                "getPlayWhenReady" -> p1Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item1
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge1 = WorldRadioPlayerEventBridge(player1)

        bridge1.onPlaybackStateChanged(et1, Player.STATE_BUFFERING)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h1.networkOnline = false
        h1.coordinator.onNetworkOnlineChanged(false)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h1.state.value.playbackStatus)

        // Unpaused error + STATE_IDLE, then delayed playWhenReady=true while STILL STATE_IDLE!
        bridge1.onPlayerError(et1, TestPlaybackException("offline-err-1", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p1State = Player.STATE_IDLE
        bridge1.onPlaybackStateChanged(et1, Player.STATE_IDLE)
        p1Pwr = true
        bridge1.onPlayWhenReadyChanged(et1, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        h1.networkOnline = true
        h1.coordinator.onNetworkOnlineChanged(true)
        assertEquals("Unpaused error in STATE_IDLE must recover to B on reconnect", stationB, h1.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(1, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (2) A PLAYING -> unpaused error + STATE_IDLE -> false + true while STILL STATE_IDLE (no reprepare) ->
        //     collected -> MUST recover ONCE to [A, B], retry=1 (timers NOT left ticking on silent A)!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        val item2 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a")).build()
        val et2 = singleWindowEventTime(item2)

        var p2State = Player.STATE_READY
        var p2Playing = true
        var p2Pwr = true
        val player2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p2State
                "isPlaying" -> p2Playing
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(player2)

        bridge2.onIsPlayingChanged(et2, true)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h2.state.value.playbackStatus)
        assertTrue(h2.timersActive)

        // Unpaused error + STATE_IDLE + conflated false + true while STILL STATE_IDLE!
        p2Playing = false
        bridge2.onPlayerError(et2, TestPlaybackException("playing-err-2", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p2State = Player.STATE_IDLE
        bridge2.onPlaybackStateChanged(et2, Player.STATE_IDLE)
        p2Pwr = false
        bridge2.onPlayWhenReadyChanged(et2, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        p2Pwr = true
        bridge2.onPlayWhenReadyChanged(et2, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Unpaused PLAYING error + false/true in STATE_IDLE must recover to B", stationB, h2.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(1, h2.state.value.retryAttempt)
        assertFalse("Timers must NOT stay ticking on silent A", h2.timersActive)
        assertEquals(listOf("st-a", "st-b"), ctrl2.playedCalls.map { it.first.stationUuid })

        // (3) Unpaused active error + STATE_IDLE -> ACTUAL post-error reprepare into STATE_BUFFERING + true ->
        //     superseded cleanly, stays on [A], retry=0 in BUFFERING with a refreshed watchdog key!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(listOf(stationA, stationB))
        h3.coordinator.requestPlayStation(stationA)
        val gen3 = h3.coordinator.activeStreamGeneration
        val ctrl3 = FakeMediaControllerHandle()
        h3.connections.single().completeSuccess(ctrl3)
        val initialKey3 = h3.armedWatchdogKey
        assertEquals(WorldRadioWatchdogKey(gen3, 0L, 0L), initialKey3)
        val item3 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen3, "st-a")).build()
        val et3 = singleWindowEventTime(item3)

        var p3State = Player.STATE_BUFFERING
        var p3Pwr = true
        val player3 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p3State
                "isPlaying" -> false
                "getPlayWhenReady" -> p3Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item3
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge3 = WorldRadioPlayerEventBridge(player3)

        bridge3.onPlaybackStateChanged(et3, Player.STATE_BUFFERING)
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        bridge3.onPlayerError(et3, TestPlaybackException("err-before-reprepare", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p3State = Player.STATE_IDLE
        bridge3.onPlaybackStateChanged(et3, Player.STATE_IDLE)
        // Actual post-error reprepare into STATE_BUFFERING!
        p3State = Player.STATE_BUFFERING
        bridge3.onPlaybackStateChanged(et3, Player.STATE_BUFFERING)
        bridge3.onPlayWhenReadyChanged(et3, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Actual post-error reprepare must supersede older error without skipping", stationA, h3.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h3.state.value.playbackStatus)
        assertEquals(0, h3.state.value.retryAttempt)
        assertEquals(listOf("st-a"), ctrl3.playedCalls.map { it.first.stationUuid })
        assertTrue("Watchdog must rearm under a new key after superseded error reprepare", h3.armedWatchdogKey != initialKey3)
    }

    @Test
    fun `keyed buffering watchdog rearms on conflated pause reprepare resume and ignores repeated normal buffering snapshots`() {
        // [P2-2] Keyed watchdog (generation, pauseAckSeq, supersededErrorSeq):
        // - Normal repeated BUFFERING snapshots under the same key NEVER reset the timer.
        // - Conflated pause -> paused error -> IDLE -> reprepare -> resume during BUFFERING rearms a fresh timer,
        //   discarding the expiring old key callback (both after collector AND inside the expiring callback itself!).
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (1) Normal repeated BUFFERING snapshots MUST NOT rearm/reset the watchdog, AND conflated
        //     pause -> paused error -> IDLE -> reprepare -> resume collected BEFORE old timeout rearms cleanly.
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        val initialKey1 = h1.armedWatchdogKey!!
        assertEquals(WorldRadioWatchdogKey(gen1, 0L, 0L), initialKey1)
        assertEquals(1, h1.scheduledWatchdogKeys.size)

        val item1 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen1, "st-a")).build()
        val et1 = singleWindowEventTime(item1)
        var p1State = Player.STATE_BUFFERING
        var p1Pwr = true
        val player1 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p1State
                "isPlaying" -> false
                "getPlayWhenReady" -> p1Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item1
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge1 = WorldRadioPlayerEventBridge(player1)

        // Repeated normal BUFFERING snapshots under unchanged (gen=1, pauseAckSeq=0) must NOT rearm watchdog!
        bridge1.onPlaybackStateChanged(et1, Player.STATE_BUFFERING)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Repeated normal BUFFERING snapshots must never reset watchdog", 1, h1.scheduledWatchdogKeys.size)
        assertEquals(initialKey1, h1.armedWatchdogKey)

        // While UI stays BUFFERING, conflate notification pause -> paused error + IDLE -> reprepare -> resume!
        p1Pwr = false
        bridge1.onPlayWhenReadyChanged(et1, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridge1.onPlayerError(et1, TestPlaybackException("conflated-paused-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p1State = Player.STATE_IDLE
        bridge1.onPlaybackStateChanged(et1, Player.STATE_IDLE)
        p1State = Player.STATE_BUFFERING
        bridge1.onPlaybackStateChanged(et1, Player.STATE_BUFFERING)
        p1Pwr = true
        bridge1.onPlayWhenReadyChanged(et1, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val rearmedKey1 = h1.armedWatchdogKey!!
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(stationA, h1.state.value.currentStation)
        assertEquals(0, h1.state.value.retryAttempt)
        assertEquals("Watchdog must rearm strictly once with new pauseAckSeq", 2, h1.scheduledWatchdogKeys.size)
        assertEquals(1L, rearmedKey1.pauseAckSeq)
        assertTrue(rearmedKey1 != initialKey1)

        // Repeated BUFFERING snapshots under the new key ALSO must NOT reset watchdog again!
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(2, h1.scheduledWatchdogKeys.size)

        // Expiring OLD (1, 0, 0) callback MUST be discarded cleanly (does NOT skip to B)!
        h1.coordinator.onBufferingWatchdogTimeout(stationA, initialKey1)
        assertEquals(stationA, h1.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(0, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        // Expiring NEW rearmed callback skips cleanly after the full resumed interval!
        h1.coordinator.onBufferingWatchdogTimeout(stationA, rearmedKey1)
        assertEquals(stationB, h1.state.value.currentStation)
        assertEquals(1, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (2) Same conflated sequence when reconciliation happens INSIDE the expiring OLD (1, 0, 0) timeout
        //     callback (BEFORE collector ran) -> reconciles, rearms new key, and returns WITHOUT skipping to B!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        val initialKey2 = h2.armedWatchdogKey!!
        val item2 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a")).build()
        val et2 = singleWindowEventTime(item2)

        var p2State = Player.STATE_BUFFERING
        var p2Pwr = true
        val player2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p2State
                "isPlaying" -> false
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(player2)

        bridge2.onPlaybackStateChanged(et2, Player.STATE_BUFFERING)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        // Conflate pause -> paused error -> IDLE -> reprepare -> resume WITHOUT running collector!
        p2Pwr = false
        bridge2.onPlayWhenReadyChanged(et2, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridge2.onPlayerError(et2, TestPlaybackException("conflated-before-timeout", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p2State = Player.STATE_IDLE
        bridge2.onPlaybackStateChanged(et2, Player.STATE_IDLE)
        p2State = Player.STATE_BUFFERING
        bridge2.onPlaybackStateChanged(et2, Player.STATE_BUFFERING)
        p2Pwr = true
        bridge2.onPlayWhenReadyChanged(et2, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        // Expiring OLD timer fires BEFORE collector: reconciles, rearms fresh key, MUST NOT skip to B!
        h2.coordinator.onBufferingWatchdogTimeout(stationA, initialKey2)
        val rearmedKey2 = h2.armedWatchdogKey!!
        assertEquals(stationA, h2.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(0, h2.state.value.retryAttempt)
        assertEquals(2, h2.scheduledWatchdogKeys.size)
        assertEquals(1L, rearmedKey2.pauseAckSeq)
        assertEquals(listOf("st-a"), ctrl2.playedCalls.map { it.first.stationUuid })

        // Only the NEW rearmed timer skips to B!
        h2.coordinator.onBufferingWatchdogTimeout(stationA, rearmedKey2)
        assertEquals(stationB, h2.state.value.currentStation)
        assertEquals(1, h2.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl2.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `watchdog clears on OFFLINE_BLOCKED with monotonic alarm id across offline expiry and early reconnect`() {
        // [P2-1] Every non-BUFFERING state (including OFFLINE_BLOCKED) cancels and clears the watchdog,
        // and each armed watchdog gets a unique monotonic alarmId so reconnect always arms a fresh timer.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (1) offlineExpiryThenReconnect: A BUFFERING -> go offline -> expiring alarm reconciles OFFLINE_BLOCKED
        //     and clears armed state -> reconnect online -> fresh alarm #2 is armed and skips after full interval!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = gen1,
        )
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val (key1, alarm1) = h1.scheduledWatchdogAlarms.single()
        assertEquals(WorldRadioWatchdogKey(gen1, 0L, 0L), key1)
        assertTrue(h1.watchdogActive)

        // Lose connectivity, then alarm #1 expires while offline!
        h1.networkOnline = false
        h1.coordinator.applyNetworkOnlineState(false)
        h1.coordinator.onBufferingWatchdogTimeout(stationA, key1, alarm1)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h1.state.value.playbackStatus)
        assertFalse("Watchdog must be cleared after offline timeout reconciliation", h1.watchdogActive)
        assertNull(h1.armedWatchdogKey)
        assertEquals(0L, h1.activeWatchdogAlarmId)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        // Reconnect online: MUST schedule a brand-new alarm #2 (never stuck buffering forever without alarm!).
        h1.networkOnline = true
        h1.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertTrue("Reconnect into BUFFERING must arm fresh watchdog", h1.watchdogActive)
        assertEquals(2, h1.scheduledWatchdogAlarms.size)
        val (key2, alarm2) = h1.scheduledWatchdogAlarms[1]
        assertTrue("Fresh alarmId must be strictly newer", alarm2 > alarm1)

        // Stale alarm #1 callback is rejected; only new alarm #2 triggers skip to B!
        h1.coordinator.onBufferingWatchdogTimeout(stationA, key1, alarm1)
        assertEquals(stationA, h1.state.value.currentStation)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        h1.coordinator.onBufferingWatchdogTimeout(stationA, key2, alarm2)
        assertEquals(stationB, h1.state.value.currentStation)
        assertEquals(1, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (2) reconnectBeforeExpiry: A BUFFERING -> collect OFFLINE_BLOCKED (cancels & clears alarm #1!) ->
        //     reconnect 50ms before old deadline -> fresh alarm #2 armed, old alarm #1 rejected!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = gen2,
        )
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val (earlyKey1, earlyAlarm1) = h2.scheduledWatchdogAlarms.single()

        h2.networkOnline = false
        h2.coordinator.onNetworkOnlineChanged(false)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h2.state.value.playbackStatus)
        assertFalse("Collecting OFFLINE_BLOCKED must cancel & clear watchdog immediately", h2.watchdogActive)
        assertEquals(0L, h2.activeWatchdogAlarmId)

        // Reconnect before old deadline: fresh alarm #2 scheduled; old alarm #1 MUST NOT fire!
        h2.networkOnline = true
        h2.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(2, h2.scheduledWatchdogAlarms.size)
        val (earlyKey2, earlyAlarm2) = h2.scheduledWatchdogAlarms[1]
        assertTrue(earlyAlarm2 > earlyAlarm1)

        h2.coordinator.onBufferingWatchdogTimeout(stationA, earlyKey1, earlyAlarm1)
        assertEquals("Old canceled alarm must NOT skip to B after brief reconnect", stationA, h2.state.value.currentStation)
        assertEquals(listOf("st-a"), ctrl2.playedCalls.map { it.first.stationUuid })

        // Ordinary repeated BUFFERING snapshots keep the SAME live alarm without resetting!
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(2, h2.scheduledWatchdogAlarms.size)
        assertEquals(earlyAlarm2, h2.activeWatchdogAlarmId)

        h2.coordinator.onBufferingWatchdogTimeout(stationA, earlyKey2, earlyAlarm2)
        assertEquals(stationB, h2.state.value.currentStation)
        assertEquals(1, h2.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl2.playedCalls.map { it.first.stationUuid })

        // (3) Offline WITHOUT any intervening bus snapshot (icyTitle already empty):
        //     onNetworkOnlineChanged(false) immediately transitions BUFFERING -> OFFLINE_BLOCKED & clears alarm #1;
        //     reconnecting before old deadline arms fresh alarm #2 and rejects stale alarm #1!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(listOf(stationA, stationB))
        h3.coordinator.requestPlayStation(stationA)
        val gen3 = h3.coordinator.activeStreamGeneration
        val ctrl3 = FakeMediaControllerHandle()
        h3.connections.single().completeSuccess(ctrl3)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = gen3,
        )
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val (noSnapKey1, noSnapAlarm1) = h3.scheduledWatchdogAlarms.single()

        h3.networkOnline = false
        h3.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h3.state.value.playbackStatus)
        assertFalse("Offline while BUFFERING must cancel watchdog even with zero bus emissions", h3.watchdogActive)
        assertEquals(0L, h3.activeWatchdogAlarmId)

        h3.networkOnline = true
        h3.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h3.state.value.playbackStatus)
        assertEquals(2, h3.scheduledWatchdogAlarms.size)
        val (noSnapKey2, noSnapAlarm2) = h3.scheduledWatchdogAlarms[1]
        assertTrue(noSnapAlarm2 > noSnapAlarm1)
        h3.coordinator.onBufferingWatchdogTimeout(stationA, noSnapKey1, noSnapAlarm1)
        assertEquals(stationA, h3.state.value.currentStation)
        h3.coordinator.onBufferingWatchdogTimeout(stationA, noSnapKey2, noSnapAlarm2)
        assertEquals(stationB, h3.state.value.currentStation)

        // (4) Coalesced background ConnectivityManager offline -> online blip before Main runs:
        //     offlineTransitionEpoch ensures stale alarm #1 rearms alarm #2 instead of skipping after 50ms!
        WorldRadioPlaybackBus.resetForTests()
        val h4 = CoordinatorTestHarness(listOf(stationA, stationB))
        h4.coordinator.requestPlayStation(stationA)
        val gen4 = h4.coordinator.activeStreamGeneration
        val ctrl4 = FakeMediaControllerHandle()
        h4.connections.single().completeSuccess(ctrl4)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = gen4,
        )
        h4.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val (blipKey1, blipAlarm1) = h4.scheduledWatchdogAlarms.single()

        h4.networkOnline = false
        h4.coordinator.applyNetworkOnlineState(false)
        h4.networkOnline = true
        h4.coordinator.applyNetworkOnlineState(true)

        // Stale alarm #1 arrives before reconcileConnectivityOnMain(): MUST rearm alarm #2 without skipping!
        h4.coordinator.onBufferingWatchdogTimeout(stationA, blipKey1, blipAlarm1)
        assertEquals(stationA, h4.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h4.state.value.playbackStatus)
        assertEquals(2, h4.scheduledWatchdogAlarms.size)
        val (blipKey2, blipAlarm2) = h4.scheduledWatchdogAlarms[1]
        assertTrue(blipAlarm2 > blipAlarm1)
        assertEquals(listOf("st-a"), ctrl4.playedCalls.map { it.first.stationUuid })

        h4.coordinator.onBufferingWatchdogTimeout(stationA, blipKey2, blipAlarm2)
        assertEquals(stationB, h4.state.value.currentStation)
        assertEquals(listOf("st-a", "st-b"), ctrl4.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `unpaused active error deferred during later pause still recovers on resume in split collection`() {
        // [P2-2] Split collection: A PLAYING -> unpaused error + STATE_IDLE -> later playWhenReady=false ->
        // collect #1 (PAUSED, error deferred!) -> playWhenReady=true while still STATE_IDLE -> collect #2
        // MUST still recover ONCE to [A, B], retry=1!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        // (1) playingIdleToggleSplitCollection -> recovers ONCE to [A, B], retry=1!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        val item1 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen1, "st-a")).build()
        val et1 = singleWindowEventTime(item1)

        var p1State = Player.STATE_READY
        var p1Playing = true
        var p1Pwr = true
        val player1 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p1State
                "isPlaying" -> p1Playing
                "getPlayWhenReady" -> p1Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item1
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge1 = WorldRadioPlayerEventBridge(player1)

        bridge1.onIsPlayingChanged(et1, true)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h1.state.value.playbackStatus)

        // Unpaused active error + STATE_IDLE + later notification pause (false), then COLLECT #1!
        p1Playing = false
        bridge1.onPlayerError(et1, TestPlaybackException("split-unpaused-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p1State = Player.STATE_IDLE
        bridge1.onPlaybackStateChanged(et1, Player.STATE_IDLE)
        p1Pwr = false
        bridge1.onPlayWhenReadyChanged(et1, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)

        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h1.state.value.playbackStatus)
        assertEquals(stationA, h1.state.value.currentStation)
        assertFalse(h1.timersActive)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        // Resume (true) while STILL STATE_IDLE (no reprepare), then COLLECT #2 -> MUST recover ONCE to B!
        p1Pwr = true
        bridge1.onPlayWhenReadyChanged(et1, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Deferred unpaused error must recover when resumed in STATE_IDLE", stationB, h1.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(1, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (2) Control: if collect #2 instead has genuine reprepare (STATE_BUFFERING + true), deferred error
        //     is superseded cleanly without skipping!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        val item2 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a")).build()
        val et2 = singleWindowEventTime(item2)

        var p2State = Player.STATE_READY
        var p2Playing = true
        var p2Pwr = true
        val player2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p2State
                "isPlaying" -> p2Playing
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(player2)

        bridge2.onIsPlayingChanged(et2, true)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        p2Playing = false
        bridge2.onPlayerError(et2, TestPlaybackException("split-err-reprepared", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p2State = Player.STATE_IDLE
        bridge2.onPlaybackStateChanged(et2, Player.STATE_IDLE)
        p2Pwr = false
        bridge2.onPlayWhenReadyChanged(et2, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h2.state.value.playbackStatus)

        p2State = Player.STATE_BUFFERING
        bridge2.onPlaybackStateChanged(et2, Player.STATE_BUFFERING)
        p2Pwr = true
        bridge2.onPlayWhenReadyChanged(et2, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(stationA, h2.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(0, h2.state.value.retryAttempt)
        assertTrue(h2.watchdogActive)
        assertEquals(listOf("st-a"), ctrl2.playedCalls.map { it.first.stationUuid })

        // (3) Control: error recorded WHILE explicitly paused (lastErrorExplicitPaused=true) is consumed
        //     immediately without skipping even if resumed while still STATE_IDLE!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(listOf(stationA, stationB))
        h3.coordinator.requestPlayStation(stationA)
        val gen3 = h3.coordinator.activeStreamGeneration
        val ctrl3 = FakeMediaControllerHandle()
        h3.connections.single().completeSuccess(ctrl3)
        val item3 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen3, "st-a")).build()
        val et3 = singleWindowEventTime(item3)

        var p3State = Player.STATE_BUFFERING
        var p3Pwr = false
        val player3 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p3State
                "isPlaying" -> false
                "getPlayWhenReady" -> p3Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item3
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge3 = WorldRadioPlayerEventBridge(player3)

        bridge3.onPlayWhenReadyChanged(et3, false, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        bridge3.onPlayerError(et3, TestPlaybackException("recorded-while-paused", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p3State = Player.STATE_IDLE
        bridge3.onPlaybackStateChanged(et3, Player.STATE_IDLE)
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h3.state.value.playbackStatus)

        p3Pwr = true
        bridge3.onPlayWhenReadyChanged(et3, true, Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST)
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Error recorded while paused must remain consumed without skipping", stationA, h3.state.value.currentStation)
        assertEquals(0, h3.state.value.retryAttempt)
        assertEquals(listOf("st-a"), ctrl3.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `suppressed STATE_READY with playWhenReady true and isPlaying false pauses timers without user pause latch`() {
        // [P2-3] suppressedReadyAfterActiveFailure: A PLAYING -> active error -> IDLE -> reprepare BUFFERING ->
        // STATE_READY (playWhenReady=true, isPlaying=false) -> PAUSED with timers stopped and NO user-pause latch ->
        // subsequent isPlaying=true immediately restores PLAYING and restarts timers!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val gen = h.coordinator.activeStreamGeneration
        val ctrl = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrl)
        val item = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen, "st-a")).build()
        val et = singleWindowEventTime(item)

        var pState = Player.STATE_READY
        var pPlaying = true
        val player = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> pState
                "isPlaying" -> pPlaying
                "getPlayWhenReady" -> true
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge = WorldRadioPlayerEventBridge(player)

        bridge.onIsPlayingChanged(et, true)
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h.state.value.playbackStatus)
        assertTrue(h.timersActive)

        // Conflated active error -> IDLE -> genuine reprepare BUFFERING -> suppressed READY (playWhenReady=true, isPlaying=false)!
        pPlaying = false
        bridge.onPlayerError(et, TestPlaybackException("transient-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        pState = Player.STATE_IDLE
        bridge.onPlaybackStateChanged(et, Player.STATE_IDLE)
        pState = Player.STATE_BUFFERING
        bridge.onPlaybackStateChanged(et, Player.STATE_BUFFERING)
        pState = Player.STATE_READY
        bridge.onPlaybackStateChanged(et, Player.STATE_READY)

        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals("Suppressed READY (isPlaying=false) must reduce to PAUSED so timers stop", WorldRadioPlaybackStatus.PAUSED, h.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)
        assertEquals(stationA, h.state.value.currentStation)
        assertEquals(0, h.state.value.retryAttempt)
        assertFalse("Timers must NOT tick while audio is suppressed/silent", h.timersActive)
        assertFalse(h.watchdogActive)
        assertEquals(listOf("st-a"), ctrl.playedCalls.map { it.first.stationUuid })

        // Audio focus regained (isPlaying=true): immediately transitions back to PLAYING and restarts timers!
        pPlaying = true
        bridge.onIsPlayingChanged(et, true)
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.STREAMING_HTTPS, h.state.value.networkMode)
        assertTrue("Timers must restart once isPlaying becomes true again", h.timersActive)
        assertEquals(listOf("st-a"), ctrl.playedCalls.map { it.first.stationUuid })

        // (2) Active failure + STATE_IDLE (with playWhenReady=false, NOT an explicit pause) right after
        //     suppressed STATE_READY MUST still recover ONCE to [A, B], retry=1 (no phantom user-pause latch)!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        val item2 = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(gen2, "st-a")).build()
        val et2 = singleWindowEventTime(item2)

        var p2State = Player.STATE_READY
        var p2Playing = true
        var p2Pwr = true
        val player2 = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> p2State
                "isPlaying" -> p2Playing
                "getPlayWhenReady" -> p2Pwr
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> item2
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        val bridge2 = WorldRadioPlayerEventBridge(player2)

        bridge2.onIsPlayingChanged(et2, true)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h2.state.value.playbackStatus)

        // Audio focus suppressed -> PAUSED with timers off, NO user pause latch.
        p2Playing = false
        bridge2.onIsPlayingChanged(et2, false)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, h2.state.value.playbackStatus)
        assertFalse(h2.timersActive)

        // Unpaused error + STATE_IDLE with playWhenReady=false (not an explicit user pause) -> recovers ONCE!
        bridge2.onPlayerError(et2, TestPlaybackException("suppressed-active-err", PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED))
        p2State = Player.STATE_IDLE
        p2Pwr = false
        bridge2.onPlaybackStateChanged(et2, Player.STATE_IDLE)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(stationB, h2.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(1, h2.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl2.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `brief offline blip during unacknowledged startup restores buffering and arms fresh watchdog`() {
        // [R11 P2] Dispatched startup play A in unacknowledged STATE_BUFFERING (playWhenReady=false)
        // or pre-prepare STATE_IDLE (playWhenReady=false or true) MUST restore BUFFERING with a
        // fresh full-interval watchdog after offline -> online, while pauses and retired unplayed
        // requests never arm a watchdog on reconnect.
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")
        val stationC = testStation("st-c", "Station C", "https://origin.radio.test/c.mp3")

        // (1) Unacknowledged STATE_BUFFERING (playWhenReady=false, explicitPaused=false, seq=0):
        //     offline cancels alarm #1 -> reconnect restores BUFFERING + fresh alarm #2 ->
        //     stale alarm #1 ignored -> live snapshots keep alarm #2 -> alarm #2 skips ONCE to B!
        val h1 = CoordinatorTestHarness(listOf(stationA, stationB))
        h1.coordinator.requestPlayStation(stationA)
        val gen1 = h1.coordinator.activeStreamGeneration
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })

        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = gen1,
        )
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        val (key1, alarm1) = h1.scheduledWatchdogAlarms.single()

        // Network drops at 3,900ms: OFFLINE_BLOCKED, original alarm #1 canceled & cleared.
        h1.networkOnline = false
        h1.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h1.state.value.playbackStatus)
        assertFalse(h1.watchdogActive)
        assertEquals(0L, h1.activeWatchdogAlarmId)

        // Network reconnects at 3,950ms: restores BUFFERING + fresh alarm #2!
        h1.networkOnline = true
        h1.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.STREAMING_HTTPS, h1.state.value.networkMode)
        assertEquals("", h1.state.value.icyTitle)
        assertEquals(0, h1.state.value.retryAttempt)
        assertTrue(h1.watchdogActive)
        assertEquals(2, h1.scheduledWatchdogAlarms.size)
        val (key2, alarm2) = h1.scheduledWatchdogAlarms[1]
        assertTrue(alarm2 > alarm1)

        // Stale alarm #1 is rejected; repeated live snapshots keep alarm #2 without resetting it.
        h1.coordinator.onBufferingWatchdogTimeout(stationA, key1, alarm1)
        assertEquals(stationA, h1.state.value.currentStation)
        assertEquals(listOf("st-a"), ctrl1.playedCalls.map { it.first.stationUuid })
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(2, h1.scheduledWatchdogAlarms.size)
        assertEquals(alarm2, h1.activeWatchdogAlarmId)

        // Full fresh interval expires on alarm #2 -> skips ONCE to [A, B], retry=1!
        h1.coordinator.onBufferingWatchdogTimeout(stationA, key2, alarm2)
        assertEquals(stationB, h1.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(1, h1.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl1.playedCalls.map { it.first.stationUuid })

        // (2) Pre-prepare STATE_IDLE with playWhenReady=false, explicitPaused=false ->
        //     offline -> online restores BUFFERING + fresh alarm #2 -> skips ONCE to [A, B]!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(listOf(stationA, stationB))
        h2.coordinator.requestPlayStation(stationA)
        val gen2 = h2.coordinator.activeStreamGeneration
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = gen2,
        )
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val (idleFKey1, idleFAlarm1) = h2.scheduledWatchdogAlarms.single()

        h2.networkOnline = false
        h2.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h2.state.value.playbackStatus)
        assertFalse(h2.watchdogActive)

        h2.networkOnline = true
        h2.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertTrue(h2.watchdogActive)
        assertEquals(2, h2.scheduledWatchdogAlarms.size)
        val (idleFKey2, idleFAlarm2) = h2.scheduledWatchdogAlarms[1]
        assertTrue(idleFAlarm2 > idleFAlarm1)
        h2.coordinator.onBufferingWatchdogTimeout(stationA, idleFKey1, idleFAlarm1)
        assertEquals(stationA, h2.state.value.currentStation)
        assertEquals(listOf("st-a"), ctrl2.playedCalls.map { it.first.stationUuid })
        h2.coordinator.onBufferingWatchdogTimeout(stationA, idleFKey2, idleFAlarm2)
        assertEquals(stationB, h2.state.value.currentStation)
        assertEquals(1, h2.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl2.playedCalls.map { it.first.stationUuid })

        // (3) Pre-prepare STATE_IDLE with playWhenReady=true, explicitPaused=false ->
        //     offline -> online restores BUFFERING + fresh alarm #2 -> skips ONCE to [A, B]!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(listOf(stationA, stationB))
        h3.coordinator.requestPlayStation(stationA)
        val gen3 = h3.coordinator.activeStreamGeneration
        val ctrl3 = FakeMediaControllerHandle()
        h3.connections.single().completeSuccess(ctrl3)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = true,
            expectedGeneration = gen3,
        )
        h3.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        val (idleTKey1, idleTAlarm1) = h3.scheduledWatchdogAlarms.single()

        h3.networkOnline = false
        h3.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h3.state.value.playbackStatus)
        assertFalse(h3.watchdogActive)

        h3.networkOnline = true
        h3.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h3.state.value.playbackStatus)
        assertTrue(h3.watchdogActive)
        assertEquals(2, h3.scheduledWatchdogAlarms.size)
        val (idleTKey2, idleTAlarm2) = h3.scheduledWatchdogAlarms[1]
        assertTrue(idleTAlarm2 > idleTAlarm1)
        h3.coordinator.onBufferingWatchdogTimeout(stationA, idleTKey1, idleTAlarm1)
        assertEquals(stationA, h3.state.value.currentStation)
        assertEquals(listOf("st-a"), ctrl3.playedCalls.map { it.first.stationUuid })
        h3.coordinator.onBufferingWatchdogTimeout(stationA, idleTKey2, idleTAlarm2)
        assertEquals(stationB, h3.state.value.currentStation)
        assertEquals(1, h3.state.value.retryAttempt)
        assertEquals(listOf("st-a", "st-b"), ctrl3.playedCalls.map { it.first.stationUuid })

        // (4a) Timeout-first offline expiry during unacknowledged STATE_BUFFERING + retryAttempt preservation:
        //      Play A -> skip to B (retryAttempt=1, STREAM_RETRYING) -> unacknowledged STATE_BUFFERING ->
        //      background offline -> alarm expires to OFFLINE_BLOCKED -> reconnect restores BUFFERING with
        //      retryAttempt=1, STREAM_RETRYING, and fresh alarm -> expires to C (retryAttempt=2)!
        WorldRadioPlaybackBus.resetForTests()
        val h4 = CoordinatorTestHarness(listOf(stationA, stationB, stationC))
        h4.coordinator.requestPlayStation(stationA)
        val ctrl4 = FakeMediaControllerHandle()
        h4.connections.single().completeSuccess(ctrl4)
        val (aKey, aAlarm) = h4.scheduledWatchdogAlarms.single()
        h4.coordinator.onBufferingWatchdogTimeout(stationA, aKey, aAlarm)
        val secondStation = h4.state.value.currentStation!!
        assertTrue("First skip must advance to another candidate in pool", secondStation.stationUuid in setOf("st-b", "st-c"))
        val thirdStation = if (secondStation.stationUuid == "st-b") stationC else stationB
        assertEquals(1, h4.state.value.retryAttempt)
        val gen4b = h4.coordinator.activeStreamGeneration
        val (bKey1, bAlarm1) = h4.scheduledWatchdogAlarms.last()

        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = gen4b,
        )
        h4.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        // Background offline, then timeout reconciles OFFLINE_BLOCKED and clears watchdog.
        h4.networkOnline = false
        h4.coordinator.applyNetworkOnlineState(false)
        h4.coordinator.onBufferingWatchdogTimeout(secondStation, bKey1, bAlarm1)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h4.state.value.playbackStatus)
        assertFalse(h4.watchdogActive)
        assertEquals(0L, h4.activeWatchdogAlarmId)

        // Reconnect at 4,200ms: restores BUFFERING with preserved retryAttempt=1 and fresh alarm #2!
        h4.networkOnline = true
        h4.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h4.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.STREAM_RETRYING, h4.state.value.playbackReason)
        assertEquals(1, h4.state.value.retryAttempt)
        assertTrue(h4.watchdogActive)
        val (bKey2, bAlarm2) = h4.scheduledWatchdogAlarms.last()
        assertTrue(bAlarm2 > bAlarm1)
        h4.coordinator.onBufferingWatchdogTimeout(secondStation, bKey1, bAlarm1)
        assertEquals(secondStation, h4.state.value.currentStation)
        h4.coordinator.onBufferingWatchdogTimeout(secondStation, bKey2, bAlarm2)
        assertEquals(thirdStation, h4.state.value.currentStation)
        assertEquals(2, h4.state.value.retryAttempt)
        assertEquals(
            listOf("st-a", secondStation.stationUuid, thirdStation.stationUuid),
            ctrl4.playedCalls.map { it.first.stationUuid },
        )

        // (4b) Controls: explicit app pause, explicit bridge pause, and retired unplayed future
        //      all clear dispatchedStartupGeneration so reconnect NEVER arms a watchdog!
        WorldRadioPlaybackBus.resetForTests()
        val hPause = CoordinatorTestHarness(listOf(stationA, stationB))
        hPause.coordinator.requestPlayStation(stationA)
        val genPause = hPause.coordinator.activeStreamGeneration
        val ctrlPause = FakeMediaControllerHandle()
        hPause.connections.single().completeSuccess(ctrlPause)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genPause,
        )
        hPause.coordinator.pauseActivePlayback()
        hPause.networkOnline = false
        hPause.coordinator.onNetworkOnlineChanged(false)
        hPause.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        hPause.networkOnline = true
        hPause.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, hPause.state.value.playbackStatus)
        assertFalse("Explicit app pause must prevent startup watchdog on reconnect", hPause.watchdogActive)

        WorldRadioPlaybackBus.resetForTests()
        val hBridgePause = CoordinatorTestHarness(listOf(stationA, stationB))
        hBridgePause.coordinator.requestPlayStation(stationA)
        val genBp = hBridgePause.coordinator.activeStreamGeneration
        val ctrlBp = FakeMediaControllerHandle()
        hBridgePause.connections.single().completeSuccess(ctrlBp)
        val itemBp = MediaItem.Builder().setMediaId(WorldRadioPlaybackBus.encodeStreamMediaId(genBp, "st-a")).build()
        val etBp = singleWindowEventTime(itemBp)
        val playerBp = Proxy.newProxyInstance(
            Player::class.java.classLoader,
            arrayOf(Player::class.java),
        ) { _, method, _ ->
            when (method.name) {
                "getPlaybackState" -> Player.STATE_IDLE
                "isPlaying" -> false
                "getPlayWhenReady" -> false
                "getMediaItemCount" -> 1
                "getCurrentMediaItem" -> itemBp
                else -> defaultValueForReturnType(method.returnType)
            }
        } as Player
        WorldRadioPlayerEventBridge(playerBp).onPlayWhenReadyChanged(
            etBp,
            false,
            Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST,
        )
        hBridgePause.networkOnline = false
        hBridgePause.coordinator.onNetworkOnlineChanged(false)
        hBridgePause.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        hBridgePause.networkOnline = true
        hBridgePause.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.PAUSED, hBridgePause.state.value.playbackStatus)
        assertFalse("Explicit bridge pause must prevent startup watchdog on reconnect", hBridgePause.watchdogActive)

        WorldRadioPlaybackBus.resetForTests()
        val hUnplayed = CoordinatorTestHarness(listOf(stationA, stationB))
        hUnplayed.coordinator.requestPlayStation(stationA)
        hUnplayed.networkOnline = false
        hUnplayed.coordinator.onNetworkOnlineChanged(false)
        val ctrlUnplayed = FakeMediaControllerHandle()
        hUnplayed.connections.single().completeSuccess(ctrlUnplayed)
        assertTrue(ctrlUnplayed.playedCalls.isEmpty())
        hUnplayed.networkOnline = true
        hUnplayed.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.IDLE, hUnplayed.state.value.playbackStatus)
        assertFalse("Retired unplayed request must NEVER arm startup watchdog on reconnect", hUnplayed.watchdogActive)
        assertTrue(ctrlUnplayed.playedCalls.isEmpty())
    }

    @Test
    fun `queuedErrorAfterOfflineBlipPreservesRetryAttemptAndStopsAtCap`() {
        // [R12 P2-1] Unseen error on reconnect must read saved dispatchedStartupRetryAttempt BEFORE clearing it:
        // (1) B at retry=1 -> offline -> queued error + STATE_IDLE -> reconnect -> C starts strictly at retry=2.
        // (2) 8 candidates at retry=5 -> offline -> queued error + STATE_IDLE -> reconnect -> ERROR/ALL_RETRIES_FAILED
        //     after strictly 6 plays (never play #7).
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        // (1) B at retry=1 -> offline -> queued error + STATE_IDLE -> reconnect -> C at retry=2!
        val h1 = CoordinatorTestHarness(stations8.take(3))
        h1.coordinator.requestPlayStation(stations8[0])
        val ctrl1 = FakeMediaControllerHandle()
        h1.connections.single().completeSuccess(ctrl1)
        val (k1, a1) = h1.scheduledWatchdogAlarms.last()
        h1.coordinator.onBufferingWatchdogTimeout(stations8[0], k1, a1)
        val secondStation = h1.state.value.currentStation!!
        assertTrue(secondStation.stationUuid in setOf("st-2", "st-3"))
        val thirdStation = if (secondStation.stationUuid == "st-2") stations8[2] else stations8[1]
        assertEquals(1, h1.state.value.retryAttempt)
        val genB = h1.coordinator.activeStreamGeneration

        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genB,
        )
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        // Go offline (UI retryAttempt resets to 0), queue matching error + STATE_IDLE before collecting bus.
        h1.networkOnline = false
        h1.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h1.state.value.playbackStatus)
        assertEquals(0, h1.state.value.retryAttempt)

        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genB)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genB,
        )

        // Reconnect and collect: third station MUST start strictly at retry=2!
        h1.networkOnline = true
        h1.coordinator.onNetworkOnlineChanged(true)
        h1.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(thirdStation, h1.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h1.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.STREAM_RETRYING, h1.state.value.playbackReason)
        assertEquals(2, h1.state.value.retryAttempt)
        assertEquals(
            listOf("st-1", secondStation.stationUuid, thirdStation.stationUuid),
            ctrl1.playedCalls.map { it.first.stationUuid },
        )

        // (2) 8 candidates at retry=5 (6 plays dispatched) -> offline -> queued error + STATE_IDLE ->
        //     reconnect -> MUST terminate strictly in ERROR / ALL_RETRIES_FAILED with exactly 6 plays!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(stations8)
        h2.coordinator.requestPlayStation(stations8[0])
        val ctrl2 = FakeMediaControllerHandle()
        h2.connections.single().completeSuccess(ctrl2)
        for (expectedRetry in 1..5) {
            val curStation = h2.state.value.currentStation!!
            val (k, a) = h2.scheduledWatchdogAlarms.last()
            h2.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
            assertEquals(expectedRetry, h2.state.value.retryAttempt)
        }
        assertEquals(6, ctrl2.playedCalls.size)
        val genCap = h2.coordinator.activeStreamGeneration
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genCap,
        )
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        h2.networkOnline = false
        h2.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h2.state.value.playbackStatus)
        assertEquals(0, h2.state.value.retryAttempt)

        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genCap)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genCap,
        )

        h2.networkOnline = true
        h2.coordinator.onNetworkOnlineChanged(true)
        h2.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.ERROR, h2.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, h2.state.value.playbackReason)
        assertEquals("Must NEVER dispatch play #7 past MAX_AUTO_RETRIES cap", 6, ctrl2.playedCalls.size)
        assertFalse(h2.watchdogActive)
    }

    @Test
    fun `collectorBetweenBackgroundOnlineAndMainPreservesRetryCap`() {
        // [R12 P2-1] collectorFirstAtCap: 8 candidates at retry=5 -> offline -> queued error + STATE_IDLE ->
        // background online published -> collector runs BEFORE Main reconciliation -> ERROR/ALL_RETRIES_FAILED
        // with strictly 6 plays!
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }
        val h = CoordinatorTestHarness(stations8)
        h.coordinator.requestPlayStation(stations8[0])
        val ctrl = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrl)
        for (expectedRetry in 1..5) {
            val curStation = h.state.value.currentStation!!
            val (k, a) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
            assertEquals(expectedRetry, h.state.value.retryAttempt)
        }
        assertEquals(6, ctrl.playedCalls.size)
        val genCap = h.coordinator.activeStreamGeneration
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_BUFFERING,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genCap,
        )
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        h.networkOnline = false
        h.coordinator.onNetworkOnlineChanged(false)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertEquals(0, h.state.value.retryAttempt)

        WorldRadioPlaybackBus.reportError("ERROR_CODE_IO_NETWORK_CONNECTION_FAILED", expectedGeneration = genCap)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_IDLE,
            isPlaying = false,
            playWhenReady = false,
            expectedGeneration = genCap,
        )

        // Background online publishes isOnline=true (provisional IDLE, retryAttempt=0); collector runs BEFORE Main!
        h.networkOnline = true
        h.coordinator.applyNetworkOnlineState(true)
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        h.coordinator.reconcileConnectivityOnMain()

        assertEquals(WorldRadioPlaybackStatus.ERROR, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, h.state.value.playbackReason)
        assertEquals("Collector-first reconnect at cap must terminate after strictly 6 plays", 6, ctrl.playedCalls.size)
        assertFalse(h.watchdogActive)
    }

    @Test
    fun `pendingAutoSkipWithOfflineOnlineBlipBeforeMainPreservesRetryCap`() {
        // [R12 P2-2] pendingWithBlipAtCap: 8 candidates -> 4 timeouts -> controller disconnects ->
        // 5th timeout creates pending play request for station #6 at retry=5 -> background offline + online
        // before Main -> run both queued Main reconciliations -> complete controller future online ->
        // play #6 starts strictly at retry=5 (UI BUFFERING, retryAttempt=5) and times out into ERROR (6 plays total)!
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        val h = CoordinatorTestHarness(stations8)
        h.coordinator.requestPlayStation(stations8[0])
        val ctrl1 = FakeMediaControllerHandle()
        val firstConn = h.connections.single()
        firstConn.completeSuccess(ctrl1)

        // 4 timeouts -> 5 plays dispatched so far (stations 1..5, retry=4).
        for (expectedRetry in 1..4) {
            val curStation = h.state.value.currentStation!!
            val (k, a) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
            assertEquals(expectedRetry, h.state.value.retryAttempt)
        }
        assertEquals(5, ctrl1.playedCalls.size)

        // Disconnect controller before 5th timeout so station #6 (retry=5) becomes a PendingPlayRequest.
        firstConn.onDisconnected(firstConn.connectionId)
        assertFalse(h.coordinator.hasCachedControllerForTest())

        val fifthStation = h.state.value.currentStation!!
        val (k5, a5) = h.scheduledWatchdogAlarms.last()
        h.coordinator.onBufferingWatchdogTimeout(fifthStation, k5, a5)
        assertEquals(5, h.state.value.retryAttempt)
        assertTrue(h.coordinator.hasPendingPlayIntentForTest())
        assertEquals(2, h.connections.size)
        assertEquals(5, ctrl1.playedCalls.size)
        val sixthStation = h.state.value.currentStation!!

        // Background offline + online blip BEFORE Main runs both queued reconciliations!
        h.networkOnline = false
        h.coordinator.applyNetworkOnlineState(false)
        assertEquals(0, h.state.value.retryAttempt)
        h.networkOnline = true
        h.coordinator.applyNetworkOnlineState(true)

        // Both queued Main reconciliations see latest isOnline=true; pending request stays live at retry=5!
        h.coordinator.reconcileConnectivityOnMain()
        h.coordinator.reconcileConnectivityOnMain()
        assertTrue(h.coordinator.hasPendingPlayIntentForTest())
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertEquals(5, h.state.value.retryAttempt)
        assertEquals(WorldRadioPlaybackReason.STREAM_RETRYING, h.state.value.playbackReason)

        // Complete second controller future online: play #6 MUST start strictly at retry=5!
        val ctrl2 = FakeMediaControllerHandle()
        h.connections[1].completeSuccess(ctrl2)
        assertEquals(1, ctrl2.playedCalls.size)
        assertEquals(sixthStation.stationUuid, ctrl2.playedCalls.single().first.stationUuid)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertEquals(5, h.state.value.retryAttempt)
        assertEquals(WorldRadioPlaybackReason.STREAM_RETRYING, h.state.value.playbackReason)
        assertTrue(h.watchdogActive)

        // Timeout on play #6 MUST terminate strictly in ERROR / ALL_RETRIES_FAILED with 6 plays total!
        val (k6, a6) = h.scheduledWatchdogAlarms.last()
        h.coordinator.onBufferingWatchdogTimeout(sixthStation, k6, a6)
        assertEquals(WorldRadioPlaybackStatus.ERROR, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, h.state.value.playbackReason)
        assertEquals("Total plays across controllers must stay strictly 6", 6, ctrl1.playedCalls.size + ctrl2.playedCalls.size)
        assertFalse(h.watchdogActive)

        // (2) Pre-dispatch future failure after background offline + online blip at retry=5 also respects cap!
        WorldRadioPlaybackBus.resetForTests()
        val hFail = CoordinatorTestHarness(stations8)
        hFail.coordinator.requestPlayStation(stations8[0])
        val ctrlFail1 = FakeMediaControllerHandle()
        val connFail1 = hFail.connections.single()
        connFail1.completeSuccess(ctrlFail1)
        for (expectedRetry in 1..4) {
            val curStation = hFail.state.value.currentStation!!
            val (k, a) = hFail.scheduledWatchdogAlarms.last()
            hFail.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
        }
        connFail1.onDisconnected(connFail1.connectionId)
        val (kf5, af5) = hFail.scheduledWatchdogAlarms.last()
        hFail.coordinator.onBufferingWatchdogTimeout(hFail.state.value.currentStation!!, kf5, af5)
        assertEquals(5, hFail.state.value.retryAttempt)

        hFail.networkOnline = false
        hFail.coordinator.applyNetworkOnlineState(false)
        hFail.networkOnline = true
        hFail.coordinator.applyNetworkOnlineState(true)
        hFail.connections[1].completeFailure(IllegalStateException("controller bind failed"))
        assertEquals(WorldRadioPlaybackStatus.ERROR, hFail.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, hFail.state.value.playbackReason)
        assertEquals(5, ctrlFail1.playedCalls.size)
        assertFalse(hFail.watchdogActive)
    }

    @Test
    fun `offlineCollectorRetiresPendingRequestPreventingLateStartFromIdle`() {
        // [R13 P2] 5 plays -> pending 6th at retry=5 -> background offline -> Main runs bus collector
        // BEFORE queued connectivity reconciliation -> request retired (OFFLINE_BLOCKED, watchdog and
        // pending connection canceled) -> online + queued reconciliations -> UI IDLE -> late future
        // completion 60s later dispatches 0 new plays and keeps UI IDLE!
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }
        val h = CoordinatorTestHarness(stations8)
        h.coordinator.requestPlayStation(stations8[0])
        val ctrl1 = FakeMediaControllerHandle()
        val conn1 = h.connections.single()
        conn1.completeSuccess(ctrl1)

        for (expectedRetry in 1..4) {
            val curStation = h.state.value.currentStation!!
            val (k, a) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
            assertEquals(expectedRetry, h.state.value.retryAttempt)
        }
        assertEquals(5, ctrl1.playedCalls.size)

        conn1.onDisconnected(conn1.connectionId)
        val (k5, a5) = h.scheduledWatchdogAlarms.last()
        h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, k5, a5)
        assertEquals(5, h.state.value.retryAttempt)
        assertTrue(h.coordinator.hasPendingPlayIntentForTest())
        assertTrue(h.coordinator.hasPendingConnectionForTest())
        val conn2 = h.connections[1]

        // Background offline; Main runs bus collector BEFORE queued connectivity reconciliation!
        h.networkOnline = false
        h.coordinator.applyNetworkOnlineState(false)
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertFalse("Offline bus collector must cancel watchdog", h.watchdogActive)
        assertFalse("Offline bus collector must retire pending play intent", h.coordinator.hasPendingPlayIntentForTest())
        assertFalse("Offline bus collector must cancel pending connection", h.coordinator.hasPendingConnectionForTest())
        assertTrue("Pending connection handle must be canceled", conn2.canceled)

        // Online returns and queued Main reconciliations run -> UI stays IDLE with 0 watchdog!
        h.networkOnline = true
        h.coordinator.applyNetworkOnlineState(true)
        h.coordinator.reconcileConnectivityOnMain()
        h.coordinator.reconcileConnectivityOnMain()
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertFalse(h.watchdogActive)

        // 60 seconds later, old future completes: MUST release handle and dispatch 0 new plays!
        val ctrl2 = FakeMediaControllerHandle()
        conn2.completeSuccess(ctrl2)
        assertTrue("Late future from retired request must be released", ctrl2.released)
        assertTrue("Late future from retired request must NOT start playback", ctrl2.playedCalls.isEmpty())
        assertEquals(5, ctrl1.playedCalls.size)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertFalse(h.watchdogActive)
    }

    @Test
    fun `offlineWatchdogTimeoutRetiresPendingRequestPreventingLateStartFromIdle`() {
        // [R13 P2] Same pending 6th setup -> background offline -> expiring watchdog fires BEFORE
        // queued connectivity reconciliation -> retires pending request + cancels pending connection ->
        // online -> late future completion dispatches 0 new plays and keeps UI IDLE!
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }
        val h = CoordinatorTestHarness(stations8)
        h.coordinator.requestPlayStation(stations8[0])
        val ctrl1 = FakeMediaControllerHandle()
        val conn1 = h.connections.single()
        conn1.completeSuccess(ctrl1)

        for (expectedRetry in 1..4) {
            val curStation = h.state.value.currentStation!!
            val (k, a) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
        }
        assertEquals(5, ctrl1.playedCalls.size)

        conn1.onDisconnected(conn1.connectionId)
        val (k5, a5) = h.scheduledWatchdogAlarms.last()
        h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, k5, a5)
        val sixthStation = h.state.value.currentStation!!
        val (k6, a6) = h.scheduledWatchdogAlarms.last()
        val conn2 = h.connections[1]

        // Background offline; watchdog expires BEFORE queued connectivity reconciliation!
        h.networkOnline = false
        h.coordinator.applyNetworkOnlineState(false)
        h.coordinator.onBufferingWatchdogTimeout(sixthStation, k6, a6)

        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertFalse(h.watchdogActive)
        assertFalse(h.coordinator.hasPendingPlayIntentForTest())
        assertFalse(h.coordinator.hasPendingConnectionForTest())
        assertTrue(conn2.canceled)

        h.networkOnline = true
        h.coordinator.applyNetworkOnlineState(true)
        h.coordinator.reconcileConnectivityOnMain()
        h.coordinator.reconcileConnectivityOnMain()
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertFalse(h.watchdogActive)

        val ctrl2 = FakeMediaControllerHandle()
        conn2.completeSuccess(ctrl2)
        assertTrue(ctrl2.released)
        assertTrue(ctrl2.playedCalls.isEmpty())
        assertEquals(5, ctrl1.playedCalls.size)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
    }

    @Test
    fun `inFlightDisconnectBeforeQueuedFutureListenerFailsImmediatelyAtCap`() {
        // [R13 P3] Matching in-flight onControllerDisconnected BEFORE queued Main future listener:
        // (1) At retry cap (retry=5): terminates IMMEDIATELY in ERROR/ALL_RETRIES_FAILED with 5 plays,
        //     and late queued listener is a complete no-op.
        // (2) Below cap (retry=1): advances immediately to next station at retry=2 with a fresh connection,
        //     while late listener and stale disconnect IDs leave the newer connection + request intact.
        // (3) While offline: retires cleanly as OFFLINE_BLOCKED with 0 extra plays.
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        // (1) At retry cap (retry=5): immediate ERROR/ALL_RETRIES_FAILED before any 4s timeout!
        val h1 = CoordinatorTestHarness(stations8)
        h1.coordinator.requestPlayStation(stations8[0])
        val ctrl1 = FakeMediaControllerHandle()
        val conn1 = h1.connections.single()
        conn1.completeSuccess(ctrl1)
        for (expectedRetry in 1..4) {
            val curStation = h1.state.value.currentStation!!
            val (k, a) = h1.scheduledWatchdogAlarms.last()
            h1.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
        }
        assertEquals(5, ctrl1.playedCalls.size)

        conn1.onDisconnected(conn1.connectionId)
        val (k5, a5) = h1.scheduledWatchdogAlarms.last()
        h1.coordinator.onBufferingWatchdogTimeout(h1.state.value.currentStation!!, k5, a5)
        assertEquals(5, h1.state.value.retryAttempt)
        val conn2 = h1.connections[1]

        // Future finishes on binder thread (listener queued), then onControllerDisconnected runs FIRST!
        val ctrl2 = FakeMediaControllerHandle()
        conn2.finishSuccessWithoutFlushing(ctrl2)
        assertTrue(conn2.isDone)
        conn2.onDisconnected(conn2.connectionId)

        assertEquals(WorldRadioPlaybackStatus.ERROR, h1.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.ALL_RETRIES_FAILED, h1.state.value.playbackReason)
        assertFalse("Watchdog must cancel immediately on in-flight disconnect at cap", h1.watchdogActive)
        assertFalse(h1.coordinator.hasPendingPlayIntentForTest())
        assertFalse(h1.coordinator.hasPendingConnectionForTest())
        assertTrue(conn2.canceled)
        assertEquals(5, ctrl1.playedCalls.size)
        assertTrue(ctrl2.playedCalls.isEmpty())

        // Late queued future listener is a strict no-op (releases ctrl2, zero extra plays/errors).
        conn2.flushQueuedListener()
        assertTrue(ctrl2.released)
        assertTrue(ctrl2.playedCalls.isEmpty())
        assertEquals(WorldRadioPlaybackStatus.ERROR, h1.state.value.playbackStatus)
        assertEquals(5, ctrl1.playedCalls.size)

        // (2) Below cap (retry=1): immediate advance to next station at retry=2; stale IDs ignored!
        WorldRadioPlaybackBus.resetForTests()
        val h2 = CoordinatorTestHarness(stations8.take(4))
        h2.coordinator.requestPlayStation(stations8[0])
        val bCtrl1 = FakeMediaControllerHandle()
        val bConn1 = h2.connections.single()
        bConn1.completeSuccess(bCtrl1)
        bConn1.onDisconnected(bConn1.connectionId)
        val (bk1, ba1) = h2.scheduledWatchdogAlarms.last()
        h2.coordinator.onBufferingWatchdogTimeout(stations8[0], bk1, ba1)
        assertEquals(1, h2.state.value.retryAttempt)
        val station2 = h2.state.value.currentStation!!
        val bConn2 = h2.connections[1]

        val bCtrl2 = FakeMediaControllerHandle()
        bConn2.finishSuccessWithoutFlushing(bCtrl2)
        bConn2.onDisconnected(bConn2.connectionId)

        // Immediately advanced to a third station at retry=2 with a fresh 3rd connection!
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h2.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.STREAM_RETRYING, h2.state.value.playbackReason)
        assertEquals(2, h2.state.value.retryAttempt)
        assertTrue(h2.state.value.currentStation!!.stationUuid != station2.stationUuid)
        assertEquals(3, h2.connections.size)
        assertTrue(h2.coordinator.hasPendingPlayIntentForTest())
        assertTrue(h2.coordinator.hasPendingConnectionForTest())
        val station3 = h2.state.value.currentStation!!
        val bConn3 = h2.connections[2]

        // Late listener + stale disconnect callbacks MUST NOT disturb bConn3 or station3!
        bConn2.flushQueuedListener()
        assertTrue(bCtrl2.released)
        assertTrue(bCtrl2.playedCalls.isEmpty())
        bConn1.onDisconnected(bConn1.connectionId)
        bConn2.onDisconnected(bConn2.connectionId)
        assertTrue(h2.coordinator.hasPendingPlayIntentForTest())
        assertTrue(h2.coordinator.hasPendingConnectionForTest())
        assertFalse(bConn3.canceled)
        assertEquals(station3, h2.state.value.currentStation)
        assertEquals(2, h2.state.value.retryAttempt)

        val bCtrl3 = FakeMediaControllerHandle()
        bConn3.completeSuccess(bCtrl3)
        assertEquals(listOf(station3.stationUuid), bCtrl3.playedCalls.map { it.first.stationUuid })
        assertEquals(2, h2.state.value.retryAttempt)

        // (3) In-flight disconnect while offline retires cleanly as OFFLINE_BLOCKED with 0 extra plays!
        WorldRadioPlaybackBus.resetForTests()
        val h3 = CoordinatorTestHarness(stations8.take(3))
        h3.coordinator.requestPlayStation(stations8[0])
        val oConn = h3.connections.single()
        h3.networkOnline = false
        h3.coordinator.applyNetworkOnlineState(false)
        oConn.onDisconnected(oConn.connectionId)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h3.state.value.playbackStatus)
        assertFalse(h3.watchdogActive)
        assertFalse(h3.coordinator.hasPendingPlayIntentForTest())
        assertFalse(h3.coordinator.hasPendingConnectionForTest())
        assertEquals(1, h3.connections.size)
    }

    @Test
    fun `offlinePublishedMidReductionInCollectorOrTimeoutRetiresPendingRequest`() {
        // [R14 P2] If background offline lands mid-CAS during Main's bus reduction or retry-restoration
        // update (collector-first OR timeout-first), the committed OFFLINE_BLOCKED/offline state MUST
        // immediately retire pendingPlayRequest and cancel pendingConnection so a later reconnect +
        // late future completion 60s later NEVER dispatches a late play from IDLE.
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        fun buildPendingAtCap(
            useInterceptingFlow: Boolean,
        ): Triple<CoordinatorTestHarness, FakeMediaControllerHandle, InterceptingMutableStateFlow<WorldRadioUiState>?> {
            WorldRadioPlaybackBus.resetForTests()
            val base = MutableStateFlow(
                WorldRadioUiState(
                    isOnline = true,
                    allStations = stations8,
                    filteredStations = stations8,
                    currentStation = stations8.first(),
                ),
            )
            val intercepting = if (useInterceptingFlow) InterceptingMutableStateFlow(base) else null
            val h = CoordinatorTestHarness(stations8, customStateFlow = intercepting ?: base)
            h.coordinator.requestPlayStation(stations8[0])
            val ctrl1 = FakeMediaControllerHandle()
            val conn1 = h.connections.single()
            conn1.completeSuccess(ctrl1)
            for (expectedRetry in 1..4) {
                val curStation = h.state.value.currentStation!!
                val (k, a) = h.scheduledWatchdogAlarms.last()
                h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
                assertEquals(expectedRetry, h.state.value.retryAttempt)
            }
            assertEquals(5, ctrl1.playedCalls.size)
            conn1.onDisconnected(conn1.connectionId)
            val (k5, a5) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, k5, a5)
            assertEquals(5, h.state.value.retryAttempt)
            assertTrue(h.coordinator.hasPendingPlayIntentForTest())
            assertTrue(h.coordinator.hasPendingConnectionForTest())
            return Triple(h, ctrl1, intercepting)
        }

        // (1a) Deterministic collector-first mid-reduction CAS race (1st updateAndGet commits OFFLINE_BLOCKED).
        run {
            val (h, ctrl1, flow) = buildPendingAtCap(useInterceptingFlow = true)
            val conn2 = h.connections[1]
            flow!!.onBeforeCompareAndSet = { _, _ ->
                h.networkOnline = false
                h.coordinator.applyNetworkOnlineState(false)
            }
            h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

            assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
            assertFalse(h.watchdogActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(conn2.canceled)

            // Reconnect + queued reconciliations -> UI IDLE; late future 60s later dispatches 0 new plays!
            h.networkOnline = true
            h.coordinator.applyNetworkOnlineState(true)
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.reconcileConnectivityOnMain()
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertFalse(h.watchdogActive)

            val ctrl2 = FakeMediaControllerHandle()
            conn2.completeSuccess(ctrl2)
            assertTrue(ctrl2.released)
            assertTrue(ctrl2.playedCalls.isEmpty())
            assertEquals(5, ctrl1.playedCalls.size)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        }

        // (1b) Deterministic collector-first mid-retry-restoration CAS race (2nd updateAndGet observes offline).
        run {
            val (h, ctrl1, flow) = buildPendingAtCap(useInterceptingFlow = true)
            val conn2 = h.connections[1]
            // Blip resets UI retryAttempt to 0 while keeping isOnline=true so the 2nd updateAndGet runs.
            h.coordinator.applyNetworkOnlineState(false)
            h.coordinator.applyNetworkOnlineState(true)
            assertEquals(0, h.state.value.retryAttempt)
            assertTrue(h.state.value.isOnline)

            var casCalls = 0
            flow!!.onBeforeCompareAndSet = { _, _ ->
                casCalls++
                if (casCalls == 2) {
                    h.networkOnline = false
                    h.coordinator.applyNetworkOnlineState(false)
                }
            }
            flow.keepHookAcrossCalls = true
            h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
            flow.keepHookAcrossCalls = false
            flow.onBeforeCompareAndSet = null

            assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
            assertFalse(h.watchdogActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(conn2.canceled)

            h.networkOnline = true
            h.coordinator.applyNetworkOnlineState(true)
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.reconcileConnectivityOnMain()
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)

            val ctrl2 = FakeMediaControllerHandle()
            conn2.completeSuccess(ctrl2)
            assertTrue(ctrl2.released)
            assertTrue(ctrl2.playedCalls.isEmpty())
            assertEquals(5, ctrl1.playedCalls.size)
        }

        // (1c) Deterministic timeout-first mid-reduction CAS race.
        run {
            val (h, ctrl1, flow) = buildPendingAtCap(useInterceptingFlow = true)
            val sixthStation = h.state.value.currentStation!!
            val (k6, a6) = h.scheduledWatchdogAlarms.last()
            val conn2 = h.connections[1]

            flow!!.onBeforeCompareAndSet = { _, _ ->
                h.networkOnline = false
                h.coordinator.applyNetworkOnlineState(false)
            }
            h.coordinator.onBufferingWatchdogTimeout(sixthStation, k6, a6)

            assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
            assertFalse(h.watchdogActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(conn2.canceled)

            h.networkOnline = true
            h.coordinator.applyNetworkOnlineState(true)
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.reconcileConnectivityOnMain()
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)

            val ctrl2 = FakeMediaControllerHandle()
            conn2.completeSuccess(ctrl2)
            assertTrue(ctrl2.released)
            assertTrue(ctrl2.playedCalls.isEmpty())
            assertEquals(5, ctrl1.playedCalls.size)
        }

        // (2) Real multi-threaded plain MutableStateFlow race stress loop (120 runs):
        //     whenever Main commits OFFLINE_BLOCKED during reduction, pending request & connection
        //     are ALWAYS retired so reconnecting + completing the future NEVER dispatches play #6.
        for (iter in 0 until 120) {
            val (h, ctrl1, _) = buildPendingAtCap(useInterceptingFlow = false)
            val sixthStation = h.state.value.currentStation!!
            val (k6, a6) = h.scheduledWatchdogAlarms.last()
            val conn2 = h.connections[1]
            val ready = CountDownLatch(1)
            val go = CountDownLatch(1)
            val bg = Thread {
                ready.countDown()
                go.await()
                h.coordinator.applyNetworkOnlineState(false)
            }
            bg.start()
            assertTrue(ready.await(2, TimeUnit.SECONDS))
            go.countDown()
            if (iter % 2 == 0) {
                h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
            } else {
                h.coordinator.onBufferingWatchdogTimeout(sixthStation, k6, a6)
            }
            bg.join(2_000)
            assertFalse("Background connectivity thread must finish", bg.isAlive)

            if (h.state.value.playbackStatus == WorldRadioPlaybackStatus.OFFLINE_BLOCKED) {
                assertFalse("OFFLINE_BLOCKED must retire pendingPlayRequest (iter=$iter)", h.coordinator.hasPendingPlayIntentForTest())
                assertFalse("OFFLINE_BLOCKED must cancel pendingConnection (iter=$iter)", h.coordinator.hasPendingConnectionForTest())
                assertTrue("pendingConnection handle must be canceled (iter=$iter)", conn2.canceled)
                assertFalse("watchdog must be canceled (iter=$iter)", h.watchdogActive)

                h.networkOnline = true
                h.coordinator.applyNetworkOnlineState(true)
                h.coordinator.reconcileConnectivityOnMain()
                h.coordinator.reconcileConnectivityOnMain()
                assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)

                val ctrl2 = FakeMediaControllerHandle()
                conn2.completeSuccess(ctrl2)
                assertTrue(ctrl2.released)
                assertTrue("Retired request must NEVER dispatch play #6 (iter=$iter)", ctrl2.playedCalls.isEmpty())
                assertEquals(5, ctrl1.playedCalls.size)
            }
        }
    }

    @Test
    fun `reconnectDuringPendingRetirementDoesNotLeaveOnlineUiBlocked`() {
        // [R14 P3] If online connectivity returns during retireUnplayedRequestAsOffline (e.g. while
        // canceling pendingConnection before retirement's updateAndGet commits), the pending request
        // and connection stay retired (0 late plays) AND online UI commits IDLE/NONE instead of
        // remaining stuck in OFFLINE_BLOCKED/OFFLINE_AIRGAPPED. Ambient control preserves AMBIENT_LOCAL.
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        // (1) Collector-triggered offline retirement with concurrent reconnect during conn.cancel().
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(stations8)
            h.coordinator.requestPlayStation(stations8[0])
            val ctrl1 = FakeMediaControllerHandle()
            val conn1 = h.connections.single()
            conn1.completeSuccess(ctrl1)
            for (expectedRetry in 1..4) {
                val curStation = h.state.value.currentStation!!
                val (k, a) = h.scheduledWatchdogAlarms.last()
                h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
            }
            conn1.onDisconnected(conn1.connectionId)
            val (k5, a5) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, k5, a5)
            val conn2 = h.connections[1]

            // Background offline before collector; reconnect flips online DURING conn2.cancel()!
            h.networkOnline = false
            h.coordinator.applyNetworkOnlineState(false)
            conn2.onCancelHook = {
                h.networkOnline = true
                h.coordinator.applyNetworkOnlineState(true)
            }

            h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)

            assertTrue(h.state.value.isOnline)
            assertFalse(h.state.value.airGappedMode)
            assertEquals("Online UI must commit IDLE, never stuck OFFLINE_BLOCKED", WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertEquals(WorldRadioPlaybackReason.NONE, h.state.value.playbackReason)
            assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)
            assertEquals(0, h.state.value.retryAttempt)
            assertFalse(h.watchdogActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(conn2.canceled)

            // Queued reconciliations + subsequent bus collections keep IDLE/NONE cleanly.
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertEquals(WorldRadioPlaybackReason.NONE, h.state.value.playbackReason)
            assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)

            // Late future completion 60s later is a strict no-op (0 new plays).
            val ctrl2 = FakeMediaControllerHandle()
            conn2.completeSuccess(ctrl2)
            assertTrue(ctrl2.released)
            assertTrue(ctrl2.playedCalls.isEmpty())
            assertEquals(5, ctrl1.playedCalls.size)
        }

        // (2) Timeout-triggered offline retirement with concurrent reconnect during conn.cancel().
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(stations8)
            h.coordinator.requestPlayStation(stations8[0])
            val ctrl1 = FakeMediaControllerHandle()
            val conn1 = h.connections.single()
            conn1.completeSuccess(ctrl1)
            for (expectedRetry in 1..4) {
                val curStation = h.state.value.currentStation!!
                val (k, a) = h.scheduledWatchdogAlarms.last()
                h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
            }
            conn1.onDisconnected(conn1.connectionId)
            val (k5, a5) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, k5, a5)
            val sixthStation = h.state.value.currentStation!!
            val (k6, a6) = h.scheduledWatchdogAlarms.last()
            val conn2 = h.connections[1]

            h.networkOnline = false
            h.coordinator.applyNetworkOnlineState(false)
            conn2.onCancelHook = {
                h.networkOnline = true
                h.coordinator.applyNetworkOnlineState(true)
            }

            h.coordinator.onBufferingWatchdogTimeout(sixthStation, k6, a6)

            assertTrue(h.state.value.isOnline)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertEquals(WorldRadioPlaybackReason.NONE, h.state.value.playbackReason)
            assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)
            assertFalse(h.watchdogActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())

            val ctrl2 = FakeMediaControllerHandle()
            conn2.completeSuccess(ctrl2)
            assertTrue(ctrl2.released)
            assertTrue(ctrl2.playedCalls.isEmpty())
            assertEquals(5, ctrl1.playedCalls.size)
        }

        // (3) Ambient control: retiring a pending request while ambientPlaying == true preserves
        //     AMBIENT_LOCAL / LOCAL_AMBIENT even if online flips during retirement.
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(stations8.take(2))
            h.coordinator.requestPlayStation(stations8[0])
            val conn = h.connections.single()
            h.state.value = h.state.value.copy(
                ambientPlaying = true,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                airGappedMode = true,
                isOnline = false,
            )
            conn.onCancelHook = {
                h.networkOnline = true
                h.coordinator.applyNetworkOnlineState(true)
            }
            h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
            assertTrue(h.state.value.ambientPlaying)
            assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, h.state.value.playbackStatus)
            assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, h.state.value.networkMode)
            assertTrue(h.timersActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
        }
    }

    @Test
    fun `offlineRoamNextRetiresPendingRequestAcrossInitialBelowCapAndAtCap`() {
        // [R15 P2] Across initial pending play (0 plays), below cap (1 play), and at cap (5 plays):
        // background offline -> requestRoamNext() BEFORE queued connectivity reconciliation MUST
        // retire pendingPlayRequest, detach & cancel pendingConnection, cancel watchdog, and keep
        // late future completion 60s after reconnect at 0 new plays with UI IDLE.
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        fun assertOfflineRoamNextRetires(dispatchedBeforePending: Int) {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(stations8)
            h.coordinator.requestPlayStation(stations8[0])
            val ctrl1 = FakeMediaControllerHandle()
            val conn1 = h.connections.single()

            val pendingConn: FakePendingControllerConnection
            if (dispatchedBeforePending == 0) {
                pendingConn = conn1
            } else {
                conn1.completeSuccess(ctrl1)
                for (expectedRetry in 1 until dispatchedBeforePending) {
                    val curStation = h.state.value.currentStation!!
                    val (k, a) = h.scheduledWatchdogAlarms.last()
                    h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
                    assertEquals(expectedRetry, h.state.value.retryAttempt)
                }
                assertEquals(dispatchedBeforePending, ctrl1.playedCalls.size)
                conn1.onDisconnected(conn1.connectionId)
                val (kNext, aNext) = h.scheduledWatchdogAlarms.last()
                h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, kNext, aNext)
                assertEquals(dispatchedBeforePending, h.state.value.retryAttempt)
                pendingConn = h.connections.last()
            }

            assertTrue(h.coordinator.hasPendingPlayIntentForTest())
            assertTrue(h.coordinator.hasPendingConnectionForTest())
            assertTrue(h.watchdogActive)

            // Publish offline on background path, then user taps Next (roamNext) BEFORE Main reconciliation!
            h.networkOnline = false
            h.coordinator.applyNetworkOnlineState(false)
            h.coordinator.requestRoamNext(autoTriggered = false)

            assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
            assertFalse("Offline roamNext must cancel watchdog (plays=$dispatchedBeforePending)", h.watchdogActive)
            assertFalse("Offline roamNext must clear pendingPlayRequest (plays=$dispatchedBeforePending)", h.coordinator.hasPendingPlayIntentForTest())
            assertFalse("Offline roamNext must detach pendingConnection (plays=$dispatchedBeforePending)", h.coordinator.hasPendingConnectionForTest())
            assertTrue("Offline roamNext must cancel pendingConnection handle (plays=$dispatchedBeforePending)", pendingConn.canceled)

            // Network returns online before draining queued reconciliations + bus collection.
            h.networkOnline = true
            h.coordinator.applyNetworkOnlineState(true)
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.reconcileConnectivityOnMain()
            h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertFalse(h.watchdogActive)

            // 60s later, old controller future resolves: MUST release handle and dispatch 0 new plays!
            val lateCtrl = FakeMediaControllerHandle()
            pendingConn.completeSuccess(lateCtrl)
            assertTrue("Late future after offline roamNext must be released", lateCtrl.released)
            assertTrue("Late future after offline roamNext must dispatch 0 new plays", lateCtrl.playedCalls.isEmpty())
            assertEquals(dispatchedBeforePending, ctrl1.playedCalls.size)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertFalse(h.watchdogActive)
        }

        assertOfflineRoamNextRetires(dispatchedBeforePending = 0)
        assertOfflineRoamNextRetires(dispatchedBeforePending = 1)
        assertOfflineRoamNextRetires(dispatchedBeforePending = 5)

        // Concurrent reconnect during offline roamNext's pendingConnection.cancel() commits IDLE/NONE,
        // NOT stuck OFFLINE_BLOCKED, while still keeping request & connection retired!
        WorldRadioPlaybackBus.resetForTests()
        val hRace = CoordinatorTestHarness(stations8)
        hRace.coordinator.requestPlayStation(stations8[0])
        val raceConn = hRace.connections.single()
        hRace.networkOnline = false
        hRace.coordinator.applyNetworkOnlineState(false)
        raceConn.onCancelHook = {
            hRace.networkOnline = true
            hRace.coordinator.applyNetworkOnlineState(true)
        }
        hRace.coordinator.requestRoamNext(autoTriggered = false)

        assertTrue(hRace.state.value.isOnline)
        assertEquals(WorldRadioPlaybackStatus.IDLE, hRace.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, hRace.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.IDLE, hRace.state.value.networkMode)
        assertFalse(hRace.watchdogActive)
        assertFalse(hRace.coordinator.hasPendingPlayIntentForTest())
        assertFalse(hRace.coordinator.hasPendingConnectionForTest())
        val lateRaceCtrl = FakeMediaControllerHandle()
        raceConn.completeSuccess(lateRaceCtrl)
        assertTrue(lateRaceCtrl.released)
        assertTrue(lateRaceCtrl.playedCalls.isEmpty())
    }

    @Test
    fun `offlineStationDenialCancelsUnfinishedPendingConnectionSoNextPlayCreatesFreshConnection`() {
        // [R15 P3] Retry 5 waiting on unfinished connection 2 -> offline -> user selects a station
        // (denied offline) before Main reconciliation -> conn 2 MUST be detached & canceled ->
        // reconnect online with conn 2 still unfinished -> fresh explicit play MUST create conn 3,
        // ignore stale conn 2 callback, and play cleanly!
        val stations8 = (1..8).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        val h = CoordinatorTestHarness(stations8)
        h.coordinator.requestPlayStation(stations8[0])
        val ctrl1 = FakeMediaControllerHandle()
        val conn1 = h.connections.single()
        conn1.completeSuccess(ctrl1)
        for (expectedRetry in 1..4) {
            val curStation = h.state.value.currentStation!!
            val (k, a) = h.scheduledWatchdogAlarms.last()
            h.coordinator.onBufferingWatchdogTimeout(curStation, k, a)
        }
        assertEquals(5, ctrl1.playedCalls.size)

        conn1.onDisconnected(conn1.connectionId)
        val (k5, a5) = h.scheduledWatchdogAlarms.last()
        h.coordinator.onBufferingWatchdogTimeout(h.state.value.currentStation!!, k5, a5)
        assertEquals(5, h.state.value.retryAttempt)
        assertEquals(2, h.connections.size)
        val conn2 = h.connections[1]
        assertFalse(conn2.canceled)

        // Publish offline, then user selects a station BEFORE queued Main reconciliation runs.
        h.networkOnline = false
        h.coordinator.applyNetworkOnlineState(false)
        val deniedTarget = stations8[7]
        h.coordinator.requestPlayStation(deniedTarget, resetRetries = true)

        assertEquals(deniedTarget, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertFalse("Offline denial must cancel watchdog", h.watchdogActive)
        assertFalse("Offline denial must clear pendingPlayRequest", h.coordinator.hasPendingPlayIntentForTest())
        assertFalse("Offline denial must detach pendingConnection", h.coordinator.hasPendingConnectionForTest())
        assertTrue("Offline denial must cancel unfinished conn2", conn2.canceled)

        // Reconnect online & reconcile while conn2's old future never finished.
        h.networkOnline = true
        h.coordinator.onNetworkOnlineChanged(true)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertFalse(h.coordinator.hasPendingConnectionForTest())

        // User taps fresh explicit play: MUST open fresh connection 3 instead of reusing stuck conn2!
        val freshTarget = stations8[6]
        h.coordinator.requestPlayStation(freshTarget, resetRetries = true)
        assertEquals("Fresh explicit play must open connection 3", 3, h.connections.size)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertEquals(0, h.state.value.retryAttempt)
        val conn3 = h.connections[2]

        // Late callback on stale conn2 is released and ignored; conn3 dispatches freshTarget cleanly!
        val staleCtrl2 = FakeMediaControllerHandle()
        conn2.completeSuccess(staleCtrl2)
        assertTrue(staleCtrl2.released)
        assertTrue(staleCtrl2.playedCalls.isEmpty())

        val freshCtrl3 = FakeMediaControllerHandle()
        conn3.completeSuccess(freshCtrl3)
        assertEquals(listOf(freshTarget.stationUuid), freshCtrl3.playedCalls.map { it.first.stationUuid })
        assertFalse(freshCtrl3.released)
        assertEquals(0, h.state.value.retryAttempt)

        // Control: pauseActivePlayback() while waiting on an unfinished connection also detaches &
        // cancels it so a later explicit play opens a fresh connection instead of reusing a stuck one.
        WorldRadioPlaybackBus.resetForTests()
        val hPause = CoordinatorTestHarness(stations8.take(2))
        hPause.coordinator.requestPlayStation(stations8[0])
        val pConn1 = hPause.connections.single()
        hPause.coordinator.pauseActivePlayback()
        assertFalse(hPause.coordinator.hasPendingPlayIntentForTest())
        assertFalse(hPause.coordinator.hasPendingConnectionForTest())
        assertTrue(pConn1.canceled)
        hPause.coordinator.requestPlayStation(stations8[1])
        assertEquals("Play after pausing unfinished bind must open fresh connection 2", 2, hPause.connections.size)
        val pCtrl2 = FakeMediaControllerHandle()
        hPause.connections[1].completeSuccess(pCtrl2)
        assertEquals(listOf(stations8[1].stationUuid), pCtrl2.playedCalls.map { it.first.stationUuid })
    }

    @Test
    fun `ambientOfflineRoamNextAndStationDenialPreserveAmbientAndCancelStalePendingConnection`() {
        // [R15 Audit] Ambient playback + offline roamNext or offline station denial MUST preserve
        // AMBIENT_LOCAL / LOCAL_AMBIENT with ambient timers active while canceling any stale
        // unfinished HTTPS pendingConnection.
        val stations = (1..3).map { i ->
            testStation("st-$i", "Station $i", "https://origin.radio.test/$i.mp3")
        }

        // (1) Ambient + offline requestRoamNext cancels stale unfinished pendingConnection.
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(stations)
            h.coordinator.requestPlayStation(stations[0])
            val staleConn = h.connections.single()
            h.state.value = h.state.value.copy(
                ambientPlaying = true,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                isOnline = false,
            )
            h.networkOnline = false

            h.coordinator.requestRoamNext(autoTriggered = false)
            assertTrue(h.state.value.ambientPlaying)
            assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, h.state.value.playbackStatus)
            assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, h.state.value.networkMode)
            assertTrue(h.timersActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(staleConn.canceled)
        }

        // (2) Ambient + offline station denial preserves AMBIENT_LOCAL and cancels stale pendingConnection.
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(stations)
            h.coordinator.requestPlayStation(stations[0])
            val staleConn = h.connections.single()
            h.state.value = h.state.value.copy(
                ambientPlaying = true,
                playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
                networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
                isOnline = false,
            )
            h.networkOnline = false

            h.coordinator.requestPlayStation(stations[1], resetRetries = true)
            assertTrue(h.state.value.ambientPlaying)
            assertEquals(stations[1], h.state.value.currentStation)
            assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, h.state.value.playbackStatus)
            assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, h.state.value.networkMode)
            assertTrue(h.timersActive)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(staleConn.canceled)
        }
    }

    @Test
    fun `cachedPlayerStoppedWhenOfflineFlipsBetweenSampleAndPlayCommit`() {
        // [R16 P2-1] Play A on a connected cached controller (PLAYING) -> user selects B while online
        // sample returns true -> background network callback publishes offline AFTER sample and BEFORE
        // the BUFFERING CAS commits -> cached player MUST receive 1 stopAndClear call, UI shows B +
        // OFFLINE_BLOCKED (and IDLE after reconnect), and A does NOT keep playing!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val base = MutableStateFlow(
            WorldRadioUiState(
                isOnline = true,
                allStations = listOf(stationA, stationB),
                filteredStations = listOf(stationA, stationB),
                currentStation = stationA,
            ),
        )
        val flow = InterceptingMutableStateFlow(base)
        val h = CoordinatorTestHarness(listOf(stationA, stationB), customStateFlow = flow)

        // Start A on a connected cached controller and reach PLAYING.
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        val ctrlA = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrlA)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = genA,
        )
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h.state.value.playbackStatus)
        assertTrue(h.timersActive)
        assertEquals(0, ctrlA.stoppedCount)
        assertEquals(listOf("st-a"), ctrlA.playedCalls.map { it.first.stationUuid })

        // User selects B while sampleOnlineConnectivity() still returns true; offline lands BEFORE
        // beginHttpsStationPlay's BUFFERING CAS commits!
        flow.onBeforeCompareAndSet = { _, _ ->
            h.networkOnline = false
            h.coordinator.applyNetworkOnlineState(false)
        }
        h.coordinator.requestPlayStation(stationB, resetRetries = true)

        assertEquals("Previous cached player MUST be stopped once", 1, ctrlA.stoppedCount)
        assertEquals("Station B must NOT be dispatched while offline", listOf("st-a"), ctrlA.playedCalls.map { it.first.stationUuid })
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.OFFLINE_AIRGAPPED, h.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.OFFLINE_BLOCKED, h.state.value.networkMode)
        assertNotEquals(genA, h.coordinator.activeStreamGeneration)
        assertFalse(WorldRadioPlaybackBus.state.value.streamActive)
        assertFalse(h.watchdogActive)
        assertFalse(h.timersActive)

        // Reconnect online: UI cleanly shows B in IDLE while A remains stopped.
        h.networkOnline = true
        h.coordinator.onNetworkOnlineChanged(true)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals(1, ctrlA.stoppedCount)
        assertFalse(h.timersActive)

        // Control: ambient mode active + offline flips between sample and BUFFERING CAS -> preserves AMBIENT_LOCAL!
        WorldRadioPlaybackBus.resetForTests()
        val ambBase = MutableStateFlow(
            WorldRadioUiState(
                isOnline = true,
                allStations = listOf(stationA, stationB),
                filteredStations = listOf(stationA, stationB),
                currentStation = stationA,
            ),
        )
        val ambFlow = InterceptingMutableStateFlow(ambBase)
        val hAmb = CoordinatorTestHarness(listOf(stationA, stationB), customStateFlow = ambFlow)
        assertTrue(hAmb.coordinator.switchToAmbientLocal { true })
        ambFlow.onBeforeCompareAndSet = { _, _ ->
            hAmb.networkOnline = false
            hAmb.coordinator.applyNetworkOnlineState(false)
        }
        hAmb.coordinator.requestPlayStation(stationB, resetRetries = true)
        assertEquals(stationB, hAmb.state.value.currentStation)
        assertTrue(hAmb.state.value.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, hAmb.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, hAmb.state.value.networkMode)
        assertTrue(hAmb.timersActive)
    }

    @Test
    fun `offlineTunerSubmissionRetiresPendingBindForPreviousStation`() {
        // [R16 P2-2] A's controller bind is pending -> publish offline -> submit tuner query matching
        // only B BEFORE queued connectivity reconciliation -> publish online & drain reconciliations ->
        // complete A's old future at +1s -> B stays selected in IDLE with 0 plays of A and conn1 canceled!
        val stationA = testStation("st-a", "Tokyo Jazz", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Berlin Ambient", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        assertTrue(h.coordinator.hasPendingPlayIntentForTest())
        assertTrue(h.coordinator.hasPendingConnectionForTest())
        val conn1 = h.connections.single()

        // Publish offline on background path, then submit tuner query matching only B BEFORE reconciliation!
        h.networkOnline = false
        h.coordinator.applyNetworkOnlineState(false)
        h.coordinator.applyFilteredStations(filtered = listOf(stationB), selectFirstIfMissing = false)
        h.coordinator.submitTunerSelection(stationB)

        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertFalse("Offline tuner submission must retire A's pendingPlayRequest", h.coordinator.hasPendingPlayIntentForTest())
        assertFalse("Offline tuner submission must detach A's pendingConnection", h.coordinator.hasPendingConnectionForTest())
        assertTrue("Offline tuner submission must cancel A's pendingConnection", conn1.canceled)
        assertFalse(h.watchdogActive)
        assertNotEquals(genA, h.coordinator.activeStreamGeneration)
        assertFalse(WorldRadioPlaybackBus.state.value.streamActive)
        val samplesAfterOfflineTuner = h.connectivitySamplesCount

        // Publish online and drain both queued reconciliations -> B stays selected in IDLE, 0 resamples.
        h.networkOnline = true
        h.coordinator.applyNetworkOnlineState(true)
        h.coordinator.reconcileConnectivityOnMain()
        h.coordinator.reconcileConnectivityOnMain()
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals(samplesAfterOfflineTuner, h.connectivitySamplesCount)
        assertFalse(h.watchdogActive)

        // +1s later, A's old future completes: MUST release handle, dispatch 0 plays, and keep B selected!
        val ctrlA = FakeMediaControllerHandle()
        conn1.completeSuccess(ctrlA)
        assertTrue(ctrlA.released)
        assertTrue("A's old future must NEVER start playing A after offline tuner selection of B", ctrlA.playedCalls.isEmpty())
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
    }

    @Test
    fun `dialSelectionWithoutAutoPlayDuringPendingBindRetiresPreviousBind`() {
        // [R16 P2-3] A is binding (BUFFERING, pendingPlayRequest + pendingConnection active) ->
        // dial/globe selects B with autoPlay=false -> A's pending request, connection, and watchdog
        // MUST be retired/canceled immediately and UI shows B + IDLE (not stuck BUFFERING!) ->
        // completing A's old future at +60s dispatches 0 plays of A and keeps B selected!
        val stationA = testStation("st-a", "Tokyo Jazz", "https://origin.radio.test/a.mp3").copy(lat = 35.68, lon = 139.76)
        val stationB = testStation("st-b", "London Soul", "https://origin.radio.test/b.mp3").copy(lat = 51.50, lon = -0.12)

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertTrue(h.coordinator.hasPendingPlayIntentForTest())
        assertTrue(h.coordinator.hasPendingConnectionForTest())
        assertTrue(h.watchdogActive)
        val connA = h.connections.single()

        // Scrub dial / drag globe near London (station B) with autoPlay=false.
        h.coordinator.tuneNearestToCoordinates(latDeg = 51.50, lonDeg = -0.12, autoPlay = false)

        assertEquals(stationB, h.state.value.currentStation)
        assertEquals("Selecting B without autoPlay must not leave B stuck in BUFFERING", WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)
        assertFalse("A's pendingPlayRequest must be retired", h.coordinator.hasPendingPlayIntentForTest())
        assertFalse("A's pendingConnection must be detached", h.coordinator.hasPendingConnectionForTest())
        assertTrue("A's pendingConnection must be canceled", connA.canceled)
        assertFalse("A's watchdog must be canceled", h.watchdogActive)
        assertNotEquals(genA, h.coordinator.activeStreamGeneration)
        assertFalse(WorldRadioPlaybackBus.state.value.streamActive)

        // +60s later, A's old future resolves: MUST release handle and dispatch 0 plays of A!
        val ctrlA = FakeMediaControllerHandle()
        connA.completeSuccess(ctrlA)
        assertTrue(ctrlA.released)
        assertTrue(ctrlA.playedCalls.isEmpty())
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
    }

    @Test
    fun `countryLockAndFavoritesFilterDuringPendingBindRetirePreviousBind`() {
        // [R16 P2-3] Country lock or favorites-only filter switching currentStation from pending A to B
        // MUST cleanly retire A's pending bind + watchdog, leave B in IDLE (never stuck BUFFERING
        // without watchdog), and ignore A's old future resolving at +60s!
        val stationA = testStation("st-a", "Berlin Beat", "https://origin.radio.test/a.mp3").copy(countryCode = "DE")
        val stationB = testStation("st-b", "Tokyo Wave", "https://origin.radio.test/b.mp3").copy(countryCode = "JP")

        // (1) Country lock switching from DE (station A) to JP (station B) while A is binding.
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(listOf(stationA, stationB))
            h.coordinator.requestPlayStation(stationA)
            val genA = h.coordinator.activeStreamGeneration
            assertTrue(h.coordinator.hasPendingPlayIntentForTest())
            assertTrue(h.coordinator.hasPendingConnectionForTest())
            assertTrue(h.watchdogActive)
            val connA = h.connections.single()

            h.state.value = h.state.value.copy(lockedCountryCode = "JP")
            val match = WorldRadioCatalogEngine.filterStations(
                stations = h.state.value.allStations,
                prefs = h.state.value.prefs,
                lockedCountryCode = "JP",
                favoritesOnly = false,
                tunerQuery = "",
            )
            h.coordinator.applyFilteredStations(filtered = match.stations, selectFirstIfMissing = true)

            assertEquals(stationB, h.state.value.currentStation)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(connA.canceled)
            assertFalse(h.watchdogActive)
            assertNotEquals(genA, h.coordinator.activeStreamGeneration)
            assertFalse(WorldRadioPlaybackBus.state.value.streamActive)

            val ctrlA = FakeMediaControllerHandle()
            connA.completeSuccess(ctrlA)
            assertTrue(ctrlA.released)
            assertTrue(ctrlA.playedCalls.isEmpty())
            assertEquals(stationB, h.state.value.currentStation)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        }

        // (2) Favorites-only filter switching from non-favorite A to favorite B while A is binding.
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(listOf(stationA, stationB))
            val prefsWithFavB = WorldRadioPreferencesDto(favorites = listOf(stationB.toFavoriteDto()))
            h.state.value = h.state.value.copy(prefs = prefsWithFavB)
            h.coordinator.requestPlayStation(stationA)
            val genA = h.coordinator.activeStreamGeneration
            assertTrue(h.coordinator.hasPendingPlayIntentForTest())
            assertTrue(h.coordinator.hasPendingConnectionForTest())
            assertTrue(h.watchdogActive)
            val connA = h.connections.single()

            h.state.value = h.state.value.copy(favoritesOnly = true)
            val match = WorldRadioCatalogEngine.filterStations(
                stations = h.state.value.allStations,
                prefs = prefsWithFavB,
                lockedCountryCode = null,
                favoritesOnly = true,
                tunerQuery = "",
            )
            h.coordinator.applyFilteredStations(filtered = match.stations, selectFirstIfMissing = true)

            assertEquals(stationB, h.state.value.currentStation)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
            assertFalse(h.coordinator.hasPendingPlayIntentForTest())
            assertFalse(h.coordinator.hasPendingConnectionForTest())
            assertTrue(connA.canceled)
            assertFalse(h.watchdogActive)
            assertNotEquals(genA, h.coordinator.activeStreamGeneration)
            assertFalse(WorldRadioPlaybackBus.state.value.streamActive)

            val ctrlA = FakeMediaControllerHandle()
            connA.completeSuccess(ctrlA)
            assertTrue(ctrlA.released)
            assertTrue(ctrlA.playedCalls.isEmpty())
            assertEquals(stationB, h.state.value.currentStation)
            assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        }

        // (3) Control: filter that keeps A selected (A is in JP) leaves A's active bind untouched!
        run {
            WorldRadioPlaybackBus.resetForTests()
            val h = CoordinatorTestHarness(listOf(stationA, stationB))
            h.coordinator.requestPlayStation(stationB)
            val connB = h.connections.single()
            h.coordinator.applyFilteredStations(filtered = listOf(stationB), selectFirstIfMissing = true)
            assertEquals(stationB, h.state.value.currentStation)
            assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
            assertTrue(h.coordinator.hasPendingPlayIntentForTest())
            assertTrue(h.coordinator.hasPendingConnectionForTest())
            assertFalse(connB.canceled)
            assertTrue(h.watchdogActive)
        }
    }

    @Test
    fun `staleOnlineSampleSupersededByOfflineCallbackStopsPreviousPlayerAndBlocksNewStation`() {
        // [R17 P2] Play A on connected cached controller -> select B -> sampler returns true ->
        // background applyNetworkOnlineState(false) completes BEFORE sampleConnectivityForPlay commits ->
        // MUST preserve isOnline=false, commit B as OFFLINE_BLOCKED, stop A once, keep history=[A],
        // inactive bus, and 0 watchdog alarm!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        val ctrlA = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrlA)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = genA,
        )
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h.state.value.playbackStatus)
        assertEquals(0, ctrlA.stoppedCount)

        // Sampler reads true, then offline callback completes BEFORE sampleConnectivityForPlay commits!
        h.onAfterSampleConnectivity = {
            h.networkOnline = false
            h.coordinator.applyNetworkOnlineState(false)
        }
        h.coordinator.requestPlayStation(stationB, resetRetries = true)

        assertFalse("Stale true sample must NEVER overwrite newer offline callback", h.state.value.isOnline)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.OFFLINE_BLOCKED, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.OFFLINE_AIRGAPPED, h.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.OFFLINE_BLOCKED, h.state.value.networkMode)
        assertEquals(listOf("st-a"), ctrlA.playedCalls.map { it.first.stationUuid })
        assertEquals(1, ctrlA.stoppedCount)
        assertFalse("Bus stream must be inactive", WorldRadioPlaybackBus.state.value.streamActive)
        assertFalse("No watchdog alarm may remain armed", h.watchdogActive)
        assertFalse(h.timersActive)
    }

    @Test
    fun `staleOfflineSampleSupersededByOnlineCallbackPreservesOnlineIdleState`() {
        // [R17 P2] Reverse direction: start offline -> select B -> sampler returns false ->
        // background applyNetworkOnlineState(true) completes BEFORE sampleConnectivityForPlay commits ->
        // MUST preserve isOnline=true, commit B as IDLE/NONE (NEVER stuck OFFLINE_BLOCKED!), 0 plays of B!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.networkOnline = false
        h.coordinator.onNetworkOnlineChanged(false)
        assertFalse(h.state.value.isOnline)

        // Sampler reads false, then online callback completes BEFORE sampleConnectivityForPlay commits!
        h.onAfterSampleConnectivity = {
            h.networkOnline = true
            h.coordinator.applyNetworkOnlineState(true)
        }
        h.coordinator.requestPlayStation(stationB, resetRetries = true)

        assertTrue("Stale false sample must NEVER overwrite newer online callback", h.state.value.isOnline)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, h.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)
        assertTrue("Superseded stale sample must not start B", h.connections.isEmpty())
        assertFalse(h.watchdogActive)
        assertFalse(h.timersActive)
    }

    @Test
    fun `idleStationSelectionAndFilterChangesAfterStopDoNotIssueExtraStops`() {
        // [R17 P3] Start A -> select B without autoplay -> IDLE, stopCount==1, bus inactive ->
        // select C without autoplay -> filter selecting D -> stopCount MUST remain strictly 1
        // and bus streamGeneration MUST NOT advance!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3").copy(lat = 10.0, lon = 10.0, countryCode = "DE")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3").copy(lat = 20.0, lon = 20.0, countryCode = "FR")
        val stationC = testStation("st-c", "Station C", "https://origin.radio.test/c.mp3").copy(lat = 30.0, lon = 30.0, countryCode = "GB")
        val stationD = testStation("st-d", "Station D", "https://origin.radio.test/d.mp3").copy(lat = 40.0, lon = 40.0, countryCode = "JP")

        val h = CoordinatorTestHarness(listOf(stationA, stationB, stationC, stationD))
        h.coordinator.requestPlayStation(stationA)
        val ctrlA = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrlA)
        assertEquals(0, ctrlA.stoppedCount)

        // Select B without autoplay -> stops A once, sets IDLE, bus inactive.
        h.coordinator.selectStationWithoutAutoPlay(stationB)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals(1, ctrlA.stoppedCount)
        assertFalse(WorldRadioPlaybackBus.state.value.streamActive)
        val genAfterStop = WorldRadioPlaybackBus.state.value.streamGeneration

        // Select C without autoplay (via dial/globe coordinates) -> ZERO extra stops, bus gen unchanged!
        h.coordinator.tuneNearestToCoordinates(latDeg = 30.0, lonDeg = 30.0, autoPlay = false)
        assertEquals(stationC, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals("Idle selection C must not issue extra stopAndClear", 1, ctrlA.stoppedCount)
        assertEquals("Idle selection C must not advance bus generation", genAfterStop, WorldRadioPlaybackBus.state.value.streamGeneration)

        // Apply filter selecting D -> ZERO extra stops, bus gen unchanged!
        h.coordinator.applyFilteredStations(filtered = listOf(stationD), selectFirstIfMissing = true)
        assertEquals(stationD, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals("Idle filter change to D must not issue extra stopAndClear", 1, ctrlA.stoppedCount)
        assertEquals("Idle filter change to D must not advance bus generation", genAfterStop, WorldRadioPlaybackBus.state.value.streamGeneration)
    }

    @Test
    fun `duplicateOnlineCallbackDuringManualSwitchSampleAllowsPlayback`() {
        // [R18 P2] Start A -> request B -> sampler returns true -> another thread publishes
        // duplicate applyNetworkOnlineState(true) before sample commits -> MUST allow playback:
        // [A, B], BUFFERING, 0 stops, watchdog armed!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        val ctrlA = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrlA)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = genA,
        )
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h.state.value.playbackStatus)
        assertEquals(0, ctrlA.stoppedCount)

        val callbackError = AtomicReference<Throwable?>(null)
        h.onAfterSampleConnectivity = {
            val worker = Thread {
                try {
                    h.coordinator.applyNetworkOnlineState(true)
                } catch (t: Throwable) {
                    callbackError.set(t)
                }
            }
            worker.start()
            worker.join(5_000L)
            assertFalse("Callback thread must complete before sample commits", worker.isAlive)
        }
        h.coordinator.requestPlayStation(stationB, resetRetries = true)

        assertNull("Background online callback must not throw", callbackError.get())
        assertTrue(h.state.value.isOnline)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, h.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.STREAMING_HTTPS, h.state.value.networkMode)
        assertEquals(listOf("st-a", "st-b"), ctrlA.playedCalls.map { it.first.stationUuid })
        assertEquals(0, ctrlA.stoppedCount)
        assertTrue("Watchdog must be armed for station B", h.watchdogActive)
        assertNotEquals(genA, h.coordinator.activeStreamGeneration)
        assertEquals(h.coordinator.activeStreamGeneration, h.armedWatchdogKey?.generation)
    }

    @Test
    fun `duplicateOnlineCallbackDuringAutoSkipRecoverySampleAllowsRecovery`() {
        // [R18 P2] Start A -> 4s startup timeout triggers auto-skip recovery to B -> sampler
        // returns true -> duplicate applyNetworkOnlineState(true) published before sample commits ->
        // MUST allow recovery: [A, B], retry=1, BUFFERING, watchdog armed!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        val ctrlA = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrlA)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertTrue(h.watchdogActive)
        assertEquals(0, ctrlA.stoppedCount)

        val callbackError = AtomicReference<Throwable?>(null)
        h.onAfterSampleConnectivity = {
            val worker = Thread {
                try {
                    h.coordinator.applyNetworkOnlineState(true)
                } catch (t: Throwable) {
                    callbackError.set(t)
                }
            }
            worker.start()
            worker.join(5_000L)
            assertFalse("Callback thread must complete before sample commits", worker.isAlive)
        }
        h.coordinator.onBufferingWatchdogTimeout(stationA, genA)

        assertNull("Background online callback must not throw", callbackError.get())
        assertTrue(h.state.value.isOnline)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(1, h.state.value.retryAttempt)
        assertEquals(WorldRadioPlaybackStatus.BUFFERING, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.STREAM_RETRYING, h.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.STREAMING_HTTPS, h.state.value.networkMode)
        assertEquals(listOf("st-a", "st-b"), ctrlA.playedCalls.map { it.first.stationUuid })
        assertEquals(0, ctrlA.stoppedCount)
        assertTrue("Watchdog must be armed for recovery station B", h.watchdogActive)
        assertNotEquals(genA, h.coordinator.activeStreamGeneration)
        assertEquals(h.coordinator.activeStreamGeneration, h.armedWatchdogKey?.generation)
    }

    @Test
    fun `interveningOfflineThenOnlineDuringOnlineSampleStillDeniesCleanlyIntoOnlineIdle`() {
        // [R18 P2] Start A -> request B -> sampler returns true -> applyNetworkOnlineState(false)
        // followed by applyNetworkOnlineState(true) (true -> false -> true) before sample commits ->
        // MUST still deny cleanly via denyStationPlayOffline: isOnline=true, B in IDLE/NONE,
        // history=[A], 1 stop, inactive bus, 0 alarm!
        val stationA = testStation("st-a", "Station A", "https://origin.radio.test/a.mp3")
        val stationB = testStation("st-b", "Station B", "https://origin.radio.test/b.mp3")

        val h = CoordinatorTestHarness(listOf(stationA, stationB))
        h.coordinator.requestPlayStation(stationA)
        val genA = h.coordinator.activeStreamGeneration
        val ctrlA = FakeMediaControllerHandle()
        h.connections.single().completeSuccess(ctrlA)
        WorldRadioPlaybackBus.updatePlayerSnapshot(
            playbackState = Player.STATE_READY,
            isPlaying = true,
            playWhenReady = true,
            expectedGeneration = genA,
        )
        h.coordinator.handleBusSnapshot(WorldRadioPlaybackBus.state.value)
        assertEquals(WorldRadioPlaybackStatus.PLAYING, h.state.value.playbackStatus)
        assertEquals(0, ctrlA.stoppedCount)

        val callbackError = AtomicReference<Throwable?>(null)
        h.onAfterSampleConnectivity = {
            val worker = Thread {
                try {
                    h.coordinator.applyNetworkOnlineState(false)
                    h.coordinator.applyNetworkOnlineState(true)
                } catch (t: Throwable) {
                    callbackError.set(t)
                }
            }
            worker.start()
            worker.join(5_000L)
            assertFalse("Callback thread must complete before sample commits", worker.isAlive)
        }
        h.coordinator.requestPlayStation(stationB, resetRetries = true)

        assertNull("Background offline->online callbacks must not throw", callbackError.get())
        assertTrue("Online state after reconnect must be preserved", h.state.value.isOnline)
        assertEquals(stationB, h.state.value.currentStation)
        assertEquals(WorldRadioPlaybackStatus.IDLE, h.state.value.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, h.state.value.playbackReason)
        assertEquals(WorldRadioNetworkMode.IDLE, h.state.value.networkMode)
        assertEquals(listOf("st-a"), ctrlA.playedCalls.map { it.first.stationUuid })
        assertEquals(1, ctrlA.stoppedCount)
        assertFalse("Bus stream must be inactive", WorldRadioPlaybackBus.state.value.streamActive)
        assertFalse("No watchdog alarm may remain armed", h.watchdogActive)
        assertEquals(0L, h.activeWatchdogAlarmId)
        assertFalse(h.timersActive)
    }

    private fun testStation(uuid: String, name: String, url: String): WorldRadioStation =
        WorldRadioStation(
            stationUuid = uuid,
            name = name,
            country = "Testland",
            countryCode = "TS",
            city = "Testville",
            lat = 0.0,
            lon = 0.0,
            url = url,
            httpsReady = true,
        )

    private class FakeMediaControllerHandle : WorldRadioMediaControllerHandle {
        var connected: Boolean = true
        var released: Boolean = false
        var pausedCount: Int = 0
        var stoppedCount: Int = 0
        val playedCalls = mutableListOf<Pair<WorldRadioStation, Long>>()

        override val isConnected: Boolean get() = connected

        override fun playStation(station: WorldRadioStation, streamGeneration: Long) {
            playedCalls.add(station to streamGeneration)
        }

        override fun pause() {
            pausedCount++
        }

        override fun stopAndClear() {
            stoppedCount++
        }

        override fun release() {
            released = true
            connected = false
        }
    }

    private class FakePendingControllerConnection(
        val connectionId: Long,
        val onDisconnected: (Long) -> Unit,
    ) : WorldRadioPendingControllerConnection {
        private var listener: ((Result<WorldRadioMediaControllerHandle>) -> Unit)? = null
        private var settledResult: Result<WorldRadioMediaControllerHandle>? = null
        var canceled: Boolean = false
        var onCancelHook: (() -> Unit)? = null

        override val isDone: Boolean
            get() = settledResult != null || canceled

        override fun addListener(onResult: (Result<WorldRadioMediaControllerHandle>) -> Unit) {
            listener = onResult
            settledResult?.let { onResult(it) }
        }

        override fun cancel() {
            canceled = true
            val hook = onCancelHook
            if (hook != null) {
                onCancelHook = null
                hook()
            }
        }

        fun completeSuccess(handle: WorldRadioMediaControllerHandle) {
            val res = Result.success(handle)
            settledResult = res
            listener?.invoke(res)
        }

        fun finishSuccessWithoutFlushing(handle: WorldRadioMediaControllerHandle) {
            settledResult = Result.success(handle)
        }

        fun flushQueuedListener() {
            val res = settledResult ?: return
            listener?.invoke(res)
        }

        fun completeFailure(error: Throwable) {
            val res = Result.failure<WorldRadioMediaControllerHandle>(error)
            settledResult = res
            listener?.invoke(res)
        }
    }

    @OptIn(kotlinx.coroutines.ExperimentalForInheritanceCoroutinesApi::class)
    private class InterceptingMutableStateFlow<T>(
        private val delegate: MutableStateFlow<T>,
    ) : MutableStateFlow<T> by delegate {
        var onBeforeCompareAndSet: ((expect: T, update: T) -> Unit)? = null
        var keepHookAcrossCalls: Boolean = false
        private var insideHook: Boolean = false

        override fun compareAndSet(expect: T, update: T): Boolean {
            val hook = onBeforeCompareAndSet
            if (hook != null && !insideHook) {
                if (!keepHookAcrossCalls) {
                    onBeforeCompareAndSet = null
                }
                insideHook = true
                try {
                    hook(expect, update)
                } finally {
                    insideHook = false
                }
            }
            return delegate.compareAndSet(expect, update)
        }
    }

    private inner class CoordinatorTestHarness(
        stations: List<WorldRadioStation>,
        customStateFlow: MutableStateFlow<WorldRadioUiState>? = null,
    ) {
        val state: MutableStateFlow<WorldRadioUiState> = customStateFlow ?: MutableStateFlow(
            WorldRadioUiState(
                isOnline = true,
                allStations = stations,
                filteredStations = stations,
                currentStation = stations.firstOrNull(),
            ),
        )
        val connections = mutableListOf<FakePendingControllerConnection>()
        var armedWatchdogKey: WorldRadioWatchdogKey? = null
        var activeWatchdogAlarmId: Long = 0L
        val scheduledWatchdogKeys = mutableListOf<WorldRadioWatchdogKey>()
        val scheduledWatchdogAlarms = mutableListOf<Pair<WorldRadioWatchdogKey, Long>>()
        val watchdogActive: Boolean get() = armedWatchdogKey != null && activeWatchdogAlarmId > 0L
        var timersActive: Boolean = false
        var networkOnline: Boolean = true
        var connectivitySamplesCount: Int = 0
        var onAfterSampleConnectivity: (() -> Unit)? = null

        val coordinator: WorldRadioPlaybackCoordinator = WorldRadioPlaybackCoordinator(
            stateFlow = state,
            failedSessionUuids = mutableSetOf(),
            recentStationUuids = ArrayDeque(),
            connectController = { connId, onDisconnected ->
                FakePendingControllerConnection(connId, onDisconnected).also { connections.add(it) }
            },
            onScheduleWatchdog = { _, key, alarmId ->
                armedWatchdogKey = key
                activeWatchdogAlarmId = alarmId
                scheduledWatchdogKeys.add(key)
                scheduledWatchdogAlarms.add(key to alarmId)
            },
            onCancelWatchdog = {
                armedWatchdogKey = null
                activeWatchdogAlarmId = 0L
            },
            onSyncTimers = { committed ->
                timersActive = committed.playbackStatus == WorldRadioPlaybackStatus.PLAYING ||
                    committed.playbackStatus == WorldRadioPlaybackStatus.AMBIENT_LOCAL
            },
            sampleOnlineConnectivity = {
                connectivitySamplesCount++
                val sampled = networkOnline
                val hook = onAfterSampleConnectivity
                if (hook != null) {
                    onAfterSampleConnectivity = null
                    hook()
                }
                sampled
            },
        )
    }

    private class TestPlaybackException(
        message: String,
        errorCode: Int,
    ) : PlaybackException(message, null, errorCode, JvmTestUri.emptyBundle(), 0L)

    private fun singleWindowTimeline(mediaItem: MediaItem): Timeline = object : Timeline() {
        override fun getWindowCount(): Int = 1
        override fun getWindow(windowIndex: Int, window: Window, defaultPositionProjectionUs: Long): Window {
            window.set(
                /* uid = */ mediaItem.mediaId,
                /* mediaItem = */ mediaItem,
                /* manifest = */ null,
                /* presentationStartTimeMs = */ C.TIME_UNSET,
                /* windowStartTimeMs = */ C.TIME_UNSET,
                /* elapsedRealtimeEpochOffsetMs = */ C.TIME_UNSET,
                /* isSeekable = */ false,
                /* isDynamic = */ true,
                /* liveConfiguration = */ null,
                /* defaultPositionUs = */ 0L,
                /* durationUs = */ C.TIME_UNSET,
                /* firstPeriodIndex = */ 0,
                /* lastPeriodIndex = */ 0,
                /* positionInFirstPeriodUs = */ 0L,
            )
            return window
        }
        override fun getPeriodCount(): Int = 1
        override fun getPeriod(periodIndex: Int, period: Period, setIds: Boolean): Period =
            period.set(mediaItem.mediaId, mediaItem.mediaId, 0, C.TIME_UNSET, 0L)
        override fun getIndexOfPeriod(uid: Any): Int = if (uid == mediaItem.mediaId) 0 else C.INDEX_UNSET
        override fun getUidOfPeriod(periodIndex: Int): Any = mediaItem.mediaId
    }

    private fun singleWindowEventTime(mediaItem: MediaItem): AnalyticsListener.EventTime {
        val timeline = singleWindowTimeline(mediaItem)
        return AnalyticsListener.EventTime(
            /* realtimeMs = */ 1L,
            /* timeline = */ timeline,
            /* windowIndex = */ 0,
            /* mediaPeriodId = */ null,
            /* eventPlaybackPositionMs = */ 0L,
            /* currentTimeline = */ timeline,
            /* currentWindowIndex = */ 0,
            /* currentMediaPeriodId = */ null,
            /* currentPlaybackPositionMs = */ 0L,
            /* totalBufferedDurationMs = */ 0L,
        )
    }

    private fun defaultValueForReturnType(returnType: Class<*>): Any? = when (returnType) {
        java.lang.Boolean.TYPE -> false
        java.lang.Integer.TYPE -> 0
        java.lang.Long.TYPE -> 0L
        java.lang.Float.TYPE -> 0f
        java.lang.Double.TYPE -> 0.0
        else -> null
    }

    private fun recordingListener(target: MutableList<String>): TransferListener = object : TransferListener {
        override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
            target.add("init")
        }
        override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
            target.add("start")
        }
        override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
            target.add("bytes")
        }
        override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
            target.add("end")
        }
    }

    private fun gzipBytes(plain: ByteArray): ByteArray {
        val baos = ByteArrayOutputStream()
        GZIPOutputStream(baos).use { it.write(plain) }
        return baos.toByteArray()
    }

    private fun readFully(input: InputStream, count: Int): ByteArray {
        val out = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = input.read(out, offset, count - offset)
            assertTrue("Unexpected EOF after $offset/$count bytes", n > 0)
            offset += n
        }
        return out
    }

    private fun readFullyFromDataSource(ds: DataSource, count: Int): ByteArray {
        val out = ByteArray(count)
        var offset = 0
        while (offset < count) {
            val n = ds.read(out, offset, count - offset)
            assertTrue("Unexpected DataSource EOF after $offset/$count bytes", n > 0)
            offset += n
        }
        return out
    }

    private fun readAllFromDataSource(ds: DataSource): ByteArray {
        val baos = ByteArrayOutputStream()
        val buf = ByteArray(64)
        while (true) {
            val n = ds.read(buf, 0, buf.size)
            if (n == C.RESULT_END_OF_INPUT) break
            assertTrue("Expected positive read count, got $n", n > 0)
            baos.write(buf, 0, n)
        }
        return baos.toByteArray()
    }

    private fun assertBlocked(block: () -> Unit): WorldRadioBlockedException {
        try {
            block()
            fail("Expected WorldRadioBlockedException to be thrown")
            throw AssertionError("Unreachable")
        } catch (ex: WorldRadioBlockedException) {
            return ex
        }
    }

    private fun buildTestTlsStreamClient(
        publicServerPort: Int,
        isAirGapped: () -> Boolean = { false },
        dnsOverrides: Map<String, List<InetAddress>>,
        onDnsLookup: (String) -> Unit = {},
        onSocketReadEntered: (() -> Unit)? = null,
    ): WorldRadioHttpStreamClient {
        val rawDns = object : Dns {
            override fun lookup(hostname: String): List<InetAddress> {
                onDnsLookup(hostname)
                return dnsOverrides[hostname.lowercase()]
                    ?: throw java.net.UnknownHostException("Unmapped test host: $hostname")
            }
        }
        // Maps ONLY the already-validated synthetic public IP 93.184.216.34 onto our local TLS test server,
        // keeping WorldRadioUrlGuard.validateHttpsStreamUrl, resolveRedirectUrl, and validateResolvedAddresses
        // running 100% unmodified in production mode while guaranteeing zero external network dials.
        val syntheticPublicRedirectSocketFactory = object : SocketFactory() {
            private fun rewriteEndpoint(endpoint: SocketAddress): SocketAddress {
                if (endpoint is InetSocketAddress) {
                    val addr = endpoint.address
                    if (addr != null && addr.hostAddress == SYNTHETIC_PUBLIC_IP.hostAddress) {
                        return InetSocketAddress(InetAddress.getByName("127.0.0.1"), publicServerPort)
                    }
                    throw AssertionError("Test socket attempted unexpected dial to $endpoint")
                }
                return endpoint
            }

            override fun createSocket(): Socket = object : Socket() {
                override fun connect(endpoint: SocketAddress) {
                    super.connect(rewriteEndpoint(endpoint))
                }

                override fun connect(endpoint: SocketAddress, timeout: Int) {
                    super.connect(rewriteEndpoint(endpoint), timeout)
                }

                override fun getInputStream(): InputStream {
                    val raw = super.getInputStream()
                    val hook = onSocketReadEntered ?: return raw
                    return object : FilterInputStream(raw) {
                        override fun read(): Int {
                            hook()
                            return super.read()
                        }

                        override fun read(b: ByteArray, off: Int, len: Int): Int {
                            hook()
                            return super.read(b, off, len)
                        }
                    }
                }
            }

            override fun createSocket(host: String, port: Int): Socket =
                createSocket().apply { connect(InetSocketAddress(host, port)) }

            override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
                createSocket().apply {
                    bind(InetSocketAddress(localHost, localPort))
                    connect(InetSocketAddress(host, port))
                }

            override fun createSocket(host: InetAddress, port: Int): Socket =
                createSocket().apply { connect(InetSocketAddress(host, port)) }

            override fun createSocket(
                address: InetAddress,
                port: Int,
                localAddress: InetAddress,
                localPort: Int,
            ): Socket = createSocket().apply {
                bind(InetSocketAddress(localAddress, localPort))
                connect(InetSocketAddress(address, port))
            }
        }

        return WorldRadioHttpStreamClient.createInternal(
            connectTimeoutMs = 3_000L,
            readTimeoutMs = 3_000L,
            isAirGapped = isAirGapped,
            rawDns = rawDns,
            hasActiveTunFakeIp = { false },
            socketFactory = syntheticPublicRedirectSocketFactory,
            sslSocketFactory = testTlsFixture.clientSslContext.socketFactory to testTlsFixture.trustManager,
        )
    }

    private data class CapturedHttpRequest(
        val method: String,
        val path: String,
        val headers: Map<String, String>,
        val serverPort: Int,
    )

    private data class LocalTlsReply(
        val statusLine: String,
        val headers: Map<String, String> = emptyMap(),
        val body: ByteArray = ByteArray(0),
    )

    private class SocketWriteIoException(val ioCause: java.io.IOException) : java.io.IOException(ioCause)

    private class LocalTlsServer(
        private val serverSocket: SSLServerSocket,
        private val running: AtomicBoolean,
        private val shuttingDown: AtomicBoolean,
        private val activeConnectionCancels: CopyOnWriteArrayList<AtomicBoolean>,
        private val pendingCancelTokens: AtomicInteger,
        private val acceptThread: Thread,
        private val acceptedSockets: CopyOnWriteArrayList<Socket>,
        private val workerThreads: CopyOnWriteArrayList<Thread>,
        private val workerErrors: CopyOnWriteArrayList<Throwable>,
    ) : AutoCloseable {
        val port: Int get() = serverSocket.localPort

        /** Marks ONLY currently open connections as intentionally canceled by the client. */
        fun markActiveConnectionsCanceled() {
            for (flag in activeConnectionCancels) {
                flag.set(true)
            }
        }

        /** Arms connection-scoped cancellation tolerance for the next [count] accepted connections only. */
        fun expectNextClientCancellation(count: Int = 1) {
            pendingCancelTokens.addAndGet(count)
        }

        override fun close() {
            shuttingDown.set(true)
            running.set(false)
            // 1. Close listening ServerSocket and join acceptThread BEFORE iterating acceptedSockets
            //    so no newly accepted socket can slip past cleanup.
            runCatching { serverSocket.close() }
            runCatching { acceptThread.join(2_000L) }
            // 2. Close every accepted socket and join all worker threads (socket soTimeout <= join timeout).
            for (sock in acceptedSockets) {
                runCatching { sock.close() }
            }
            for (worker in workerThreads) {
                runCatching { worker.join(2_000L) }
            }
            assertFalse("LocalTlsServer accept thread must terminate cleanly", acceptThread.isAlive)
            val aliveWorkers = workerThreads.filter { it.isAlive }
            assertTrue("All LocalTlsServer worker threads must terminate cleanly (alive=${aliveWorkers.size})", aliveWorkers.isEmpty())
            if (workerErrors.isNotEmpty()) {
                val first = workerErrors.first()
                throw AssertionError("Unexpected TLS server worker errors (${workerErrors.size}): $first", first)
            }
        }
    }

    private fun isSocketCloseIo(t: Throwable): Boolean = when (t) {
        is java.net.SocketException,
        is java.io.EOFException,
        is java.nio.channels.ClosedChannelException,
        is java.net.SocketTimeoutException,
        -> true
        is javax.net.ssl.SSLProtocolException,
        is javax.net.ssl.SSLHandshakeException,
        -> false
        is java.io.IOException -> t.cause?.let(::isSocketCloseIo) == true
        else -> false
    }

    private fun startLocalTlsServer(
        allowClientCancellationIo: Boolean = false,
        handler: (CapturedHttpRequest) -> LocalTlsReply,
    ): LocalTlsServer =
        startRawLocalTlsServer(allowClientCancellationIo = allowClientCancellationIo) { reqLine, out ->
            val parts = reqLine.split(' ')
            val method = parts.getOrElse(0) { "GET" }
            val path = parts.getOrElse(1) { "/" }
            val reply = handler(CapturedHttpRequest(method, path, currentParsedHeaders.get() ?: emptyMap(), currentServerPort.get() ?: 0))
            val headerText = buildString {
                append("HTTP/1.1 ").append(reply.statusLine).append("\r\n")
                append("Content-Length: ").append(reply.body.size).append("\r\n")
                append("Connection: close\r\n")
                for ((k, v) in reply.headers) {
                    append(k).append(": ").append(v).append("\r\n")
                }
                append("\r\n")
            }
            out.write(headerText.toByteArray(StandardCharsets.US_ASCII))
            if (reply.body.isNotEmpty()) {
                out.write(reply.body)
            }
            out.flush()
        }

    private val currentParsedHeaders = ThreadLocal<Map<String, String>>()
    private val currentServerPort = ThreadLocal<Int>()

    private fun startRawLocalTlsServer(
        sslContext: SSLContext = testTlsFixture.serverSslContext,
        allowClientCancellationIo: Boolean = false,
        allowHandshakeFailure: Boolean = false,
        handler: (reqLine: String, out: OutputStream) -> Unit,
    ): LocalTlsServer {
        val srv = sslContext.serverSocketFactory
            .createServerSocket(0, 16, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        srv.enabledProtocols = arrayOf("TLSv1.3", "TLSv1.2")
        val running = AtomicBoolean(true)
        val shuttingDown = AtomicBoolean(false)
        val activeConnectionCancels = CopyOnWriteArrayList<AtomicBoolean>()
        val pendingCancelTokens = AtomicInteger(0)
        val acceptedSockets = CopyOnWriteArrayList<Socket>()
        val workerThreads = CopyOnWriteArrayList<Thread>()
        val workerErrors = CopyOnWriteArrayList<Throwable>()

        fun consumeCancelToken(): Boolean {
            while (true) {
                val cur = pendingCancelTokens.get()
                if (cur <= 0) return false
                if (pendingCancelTokens.compareAndSet(cur, cur - 1)) return true
            }
        }

        val acceptThread = Thread({
            while (running.get() && !srv.isClosed) {
                val sock = try {
                    srv.accept()
                } catch (_: Throwable) {
                    break
                }
                acceptedSockets.add(sock)
                val connectionCanceled = AtomicBoolean(consumeCancelToken())
                activeConnectionCancels.add(connectionCanceled)
                val worker = Thread({
                    try {
                        sock.soTimeout = 1_500
                        val reader = BufferedReader(InputStreamReader(sock.getInputStream(), StandardCharsets.US_ASCII))
                        val reqLine = try {
                            reader.readLine()
                        } catch (t: Throwable) {
                            val expectedCancel = connectionCanceled.get() || shuttingDown.get()
                            val expectedHandshake = allowHandshakeFailure && t is javax.net.ssl.SSLException
                            val expectedReadClose = expectedCancel &&
                                (shuttingDown.get() || allowClientCancellationIo) &&
                                isSocketCloseIo(t)
                            if (!expectedHandshake && !expectedReadClose) {
                                workerErrors.add(t)
                            }
                            return@Thread
                        } ?: return@Thread
                        val headers = LinkedHashMap<String, String>()
                        try {
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                val colon = line.indexOf(':')
                                if (colon > 0) {
                                    headers[line.substring(0, colon).trim().lowercase()] =
                                        line.substring(colon + 1).trim()
                                }
                            }
                        } catch (t: Throwable) {
                            val expectedCancel = connectionCanceled.get() || shuttingDown.get()
                            val expectedReadClose = expectedCancel &&
                                (shuttingDown.get() || allowClientCancellationIo) &&
                                isSocketCloseIo(t)
                            if (!expectedReadClose) {
                                workerErrors.add(t)
                            }
                            return@Thread
                        }
                        val trackedOut = object : FilterOutputStream(sock.getOutputStream()) {
                            override fun write(b: Int) {
                                try {
                                    out.write(b)
                                } catch (e: java.io.IOException) {
                                    throw SocketWriteIoException(e)
                                }
                            }

                            override fun write(b: ByteArray, off: Int, len: Int) {
                                try {
                                    out.write(b, off, len)
                                } catch (e: java.io.IOException) {
                                    throw SocketWriteIoException(e)
                                }
                            }

                            override fun flush() {
                                try {
                                    out.flush()
                                } catch (e: java.io.IOException) {
                                    throw SocketWriteIoException(e)
                                }
                            }
                        }
                        currentParsedHeaders.set(headers)
                        currentServerPort.set(srv.localPort)
                        try {
                            handler(reqLine, trackedOut)
                        } catch (t: Throwable) {
                            // Capture cancellation snapshot IMMEDIATELY BEFORE finally closes the socket.
                            val cancelSnapshot = connectionCanceled.get() || shuttingDown.get()
                            val expectedWriteClose = t is SocketWriteIoException &&
                                cancelSnapshot &&
                                (shuttingDown.get() || allowClientCancellationIo) &&
                                isSocketCloseIo(t.ioCause)
                            if (!expectedWriteClose) {
                                workerErrors.add(if (t is SocketWriteIoException) t.ioCause else t)
                            }
                        } finally {
                            currentParsedHeaders.remove()
                            currentServerPort.remove()
                        }
                    } catch (t: Throwable) {
                        workerErrors.add(t)
                    } finally {
                        activeConnectionCancels.remove(connectionCanceled)
                        runCatching { sock.close() }
                    }
                }, "world-radio-tls-worker").apply { isDaemon = true }
                workerThreads.add(worker)
                worker.start()
            }
        }, "world-radio-tls-accept").apply { isDaemon = true }
        acceptThread.start()
        return LocalTlsServer(
            serverSocket = srv,
            running = running,
            shuttingDown = shuttingDown,
            activeConnectionCancels = activeConnectionCancels,
            pendingCancelTokens = pendingCancelTokens,
            acceptThread = acceptThread,
            acceptedSockets = acceptedSockets,
            workerThreads = workerThreads,
            workerErrors = workerErrors,
        )
    }

    private data class EphemeralTlsFixture(
        val tempDir: File,
        val serverSslContext: SSLContext,
        val wrongHostServerSslContext: SSLContext,
        val clientSslContext: SSLContext,
        val trustManager: X509TrustManager,
    ) : AutoCloseable {
        override fun close() {
            tempDir.deleteRecursively()
        }
    }

    companion object {
        private val SYNTHETIC_PUBLIC_IP: InetAddress =
            InetAddress.getByAddress("origin.radio.test", byteArrayOf(93, 184.toByte(), 216.toByte(), 34))

        private lateinit var testTlsFixture: EphemeralTlsFixture

        @JvmStatic
        @BeforeClass
        fun setUpTlsFixture() {
            val dir = Files.createTempDirectory("lingerx-worldradio-tls-test").toFile()
            val password = "test-ephemeral-password".toCharArray()
            val keytoolBin = resolveKeytoolPath()

            val primaryKeystoreFile = File(dir, "test-radio.p12")
            generateEphemeralKeystore(
                keytoolBin = keytoolBin,
                keystoreFile = primaryKeystoreFile,
                alias = "radio",
                password = password,
                dname = "CN=origin.radio.test",
                sanExt = "SAN=dns:origin.radio.test,dns:cdn.radio.test,dns:rebind.radio.test,ip:127.0.0.1",
            )
            val wrongHostKeystoreFile = File(dir, "test-wrong-host.p12")
            generateEphemeralKeystore(
                keytoolBin = keytoolBin,
                keystoreFile = wrongHostKeystoreFile,
                alias = "wronghost",
                password = password,
                dname = "CN=other.radio.test",
                sanExt = "SAN=dns:other.radio.test",
            )

            val primaryKs = KeyStore.getInstance("PKCS12")
            primaryKeystoreFile.inputStream().use { primaryKs.load(it, password) }
            val wrongHostKs = KeyStore.getInstance("PKCS12")
            wrongHostKeystoreFile.inputStream().use { wrongHostKs.load(it, password) }

            // Client TrustStore trusts BOTH certificates so wrong-host test exercises hostname verification strictly.
            val trustKs = KeyStore.getInstance("PKCS12").apply { load(null, password) }
            trustKs.setCertificateEntry("radio", primaryKs.getCertificate("radio"))
            trustKs.setCertificateEntry("wronghost", wrongHostKs.getCertificate("wronghost"))

            val primaryKmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                init(primaryKs, password)
            }
            val wrongHostKmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                init(wrongHostKs, password)
            }
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
                init(trustKs)
            }
            val tm = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
            val serverCtx = SSLContext.getInstance("TLS").apply {
                init(primaryKmf.keyManagers, null, null)
            }
            val wrongHostServerCtx = SSLContext.getInstance("TLS").apply {
                init(wrongHostKmf.keyManagers, null, null)
            }
            val clientCtx = SSLContext.getInstance("TLS").apply {
                init(null, arrayOf(tm), null)
            }
            testTlsFixture = EphemeralTlsFixture(dir, serverCtx, wrongHostServerCtx, clientCtx, tm)
        }

        private fun generateEphemeralKeystore(
            keytoolBin: String,
            keystoreFile: File,
            alias: String,
            password: CharArray,
            dname: String,
            sanExt: String,
        ) {
            val proc = ProcessBuilder(
                keytoolBin,
                "-genkeypair",
                "-alias", alias,
                "-keyalg", "EC",
                "-groupname", "secp256r1",
                "-sigalg", "SHA256withECDSA",
                "-validity", "2",
                "-storetype", "PKCS12",
                "-keystore", keystoreFile.absolutePath,
                "-storepass", String(password),
                "-keypass", String(password),
                "-dname", dname,
                "-ext", sanExt,
            ).redirectErrorStream(true).start()
            val out = proc.inputStream.bufferedReader().readText()
            val exit = proc.waitFor()
            assertEquals("keytool failed: $out", 0, exit)
        }

        @JvmStatic
        @AfterClass
        fun tearDownTlsFixture() {
            if (::testTlsFixture.isInitialized) {
                testTlsFixture.close()
            }
        }

        private fun resolveKeytoolPath(): String {
            val javaHome = System.getProperty("java.home").orEmpty()
            val isWindows = System.getProperty("os.name").orEmpty().lowercase().contains("win")
            val exe = if (isWindows) "keytool.exe" else "keytool"
            val direct = File(File(javaHome, "bin"), exe)
            if (direct.isFile) return direct.absolutePath
            val parentBin = File(File(File(javaHome).parentFile, "bin"), exe)
            if (parentBin.isFile) return parentBin.absolutePath
            return exe
        }
    }
}
