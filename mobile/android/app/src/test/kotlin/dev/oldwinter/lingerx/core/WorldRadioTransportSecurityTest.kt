package dev.oldwinter.lingerx.core

import android.net.JvmTestUri
import androidx.media3.common.C
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import okhttp3.ConnectionSpec
import okhttp3.CookieJar
import okhttp3.Dns
import org.junit.After
import org.junit.AfterClass
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.BeforeClass
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStream
import java.io.InputStreamReader
import java.net.Inet6Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Proxy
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
import javax.net.SocketFactory
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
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
        assertEquals(Proxy.NO_PROXY, prod.client.proxy)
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
        val srv = testTlsFixture.serverSslContext.serverSocketFactory
            .createServerSocket(0, 8, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        srv.enabledProtocols = arrayOf("TLSv1.3", "TLSv1.2")
        val releaseServer = CountDownLatch(1)
        val serverThread = Thread({
            runCatching {
                srv.accept().use { conn ->
                    conn.soTimeout = 5_000
                    val reader = BufferedReader(InputStreamReader(conn.getInputStream(), StandardCharsets.US_ASCII))
                    while (true) {
                        val line = reader.readLine() ?: break
                        if (line.isEmpty()) break
                    }
                    val out = conn.getOutputStream()
                    // Write HTTP 200 streaming headers and 5 bytes, then stall like an infinite live radio stream.
                    out.write(
                        ("HTTP/1.1 200 OK\r\nContent-Type: audio/mpeg\r\nConnection: close\r\n\r\nAUDIO")
                            .toByteArray(StandardCharsets.US_ASCII),
                    )
                    out.flush()
                    releaseServer.await(5, TimeUnit.SECONDS)
                }
            }
        }, "world-radio-streaming-stall").apply { isDaemon = true }
        serverThread.start()

        val readyToTrigger = CountDownLatch(1)
        val triggerStarted = CountDownLatch(1)
        val triggerThread = Thread({
            triggerStarted.countDown()
            if (readyToTrigger.await(5, TimeUnit.SECONDS)) {
                Thread.sleep(75)
                WorldRadioPlaybackBus.setAirGapped(true)
            }
        }, "airgap-trigger").apply { isDaemon = true }

        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = srv.localPort,
                isAirGapped = WorldRadioPlaybackBus::isAirGapped,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )
            WorldRadioPlaybackBus.setAirGapCancelListener { streamClient.cancelAll() }

            streamClient.openStream("https://origin.radio.test:${srv.localPort}/live").use { opened ->
                val bodyStream = opened.response.body!!.byteStream()
                val firstChunk = readFully(bodyStream, 5)
                assertEquals("AUDIO", String(firstChunk, StandardCharsets.US_ASCII))

                triggerThread.start()
                assertTrue("trigger thread failed to start", triggerStarted.await(2, TimeUnit.SECONDS))
                val startNs = System.nanoTime()
                readyToTrigger.countDown()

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
            readyToTrigger.countDown()
            releaseServer.countDown()
            runCatching { srv.close() }
            runCatching { triggerThread.join(2_000L) }
            runCatching { serverThread.join(2_000L) }
            assertFalse("Air-Gap trigger thread must terminate cleanly", triggerThread.isAlive)
        }
    }

    @Test
    fun `dot-segment redirect normalizes getUri and resolves subsequent relative redirect against normalized path`() {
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
                "/start-chain" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "/jazz/live/.."),
                )
                "/jazz/chain/" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "stream.aac"),
                )
                "/start-chain-dot" -> LocalTlsReply(
                    statusLine = "302 Found",
                    headers = mapOf("Location" to "/jazz/chain/live/.."),
                )
                "/jazz/chain/stream.aac" -> LocalTlsReply(
                    statusLine = "200 OK",
                    headers = mapOf("Content-Type" to "audio/aac"),
                    body = "AAC_OK".toByteArray(StandardCharsets.UTF_8),
                )
                else -> LocalTlsReply(statusLine = "404 Not Found")
            }
        }
        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = server.port,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )

            // Case 1: Redirect to /jazz/live/.. updates DataSource.getUri() to normalized /jazz/.
            val ds1 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val len = ds1.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/start-playlist")))
                assertEquals("#EXTM3U\nseg.ts\n".length.toLong(), len)
                assertEquals(
                    "https://origin.radio.test:${server.port}/jazz/",
                    ds1.uri?.toString(),
                )
            } finally {
                ds1.close()
            }

            // Case 2: Redirect to /jazz/chain/live/.. followed by relative redirect stream.aac resolves
            // to /jazz/chain/stream.aac (NOT /jazz/chain/live/stream.aac).
            val ds2 = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val len = ds2.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/start-chain-dot")))
                assertEquals(6L, len)
                assertEquals(
                    "https://origin.radio.test:${server.port}/jazz/chain/stream.aac",
                    ds2.uri?.toString(),
                )
                val payload = readFullyFromDataSource(ds2, 6)
                assertEquals("AAC_OK", String(payload, StandardCharsets.UTF_8))
            } finally {
                ds2.close()
            }
            assertTrue(
                "Expected relative redirect to hit /jazz/chain/stream.aac, observed=$observedPaths",
                "/jazz/chain/stream.aac" in observedPaths,
            )
            assertFalse(
                "Must never resolve relative redirect under unnormalized /jazz/chain/live/",
                observedPaths.any { it.contains("/live/") },
            )
        } finally {
            server.close()
        }
    }

    @Test
    fun `concurrent close during paused onTransferStart and onBytesTransferred preserves strict listener order without deadlock`() {
        val server = startLocalTlsServer {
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

            // Scenario A: Pause listener #1 inside onTransferStart while another thread calls close().
            repeat(3) {
                val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
                val enteredStart = CountDownLatch(1)
                val releaseStart = CountDownLatch(1)
                val events1 = CopyOnWriteArrayList<String>()
                val events2 = CopyOnWriteArrayList<String>()

                ds.addTransferListener(object : TransferListener {
                    override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events1.add("init")
                    }
                    override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events1.add("start")
                        enteredStart.countDown()
                        assertTrue("Timed out releasing onTransferStart", releaseStart.await(5, TimeUnit.SECONDS))
                    }
                    override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                        events1.add("bytes")
                    }
                    override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events1.add("end")
                    }
                })
                ds.addTransferListener(object : TransferListener {
                    override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events2.add("init")
                    }
                    override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events2.add("start")
                    }
                    override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                        events2.add("bytes")
                    }
                    override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events2.add("end")
                    }
                })

                val closerAboutToClose = CountDownLatch(1)
                val closeCompleted = CountDownLatch(1)
                val closerError = AtomicReference<Throwable?>(null)
                val closer = Thread({
                    try {
                        assertTrue(enteredStart.await(5, TimeUnit.SECONDS))
                        closerAboutToClose.countDown()
                        ds.close()
                    } catch (t: Throwable) {
                        closerError.set(t)
                    } finally {
                        closeCompleted.countDown()
                    }
                }, "close-during-start").apply { isDaemon = true }

                val releaser = Thread({
                    if (closerAboutToClose.await(5, TimeUnit.SECONDS)) {
                        awaitThreadBlocked(closer, timeoutMs = 2_000L)
                        releaseStart.countDown()
                    }
                }, "release-start").apply { isDaemon = true }

                closer.start()
                releaser.start()
                try {
                    ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/audio")))
                } catch (_: androidx.media3.datasource.HttpDataSource.HttpDataSourceException) {
                    // Expected because concurrent close() aborted open().
                } finally {
                    releaseStart.countDown()
                    closer.join(5_000L)
                    releaser.join(5_000L)
                }

                assertNull("Closer thread threw unexpectedly: ${closerError.get()}", closerError.get())
                assertTrue("close() must finish without deadlock", closeCompleted.await(1, TimeUnit.SECONDS))
                assertEquals("Listener #1 must observe init -> start -> end", listOf("init", "start", "end"), events1)
                assertEquals("Listener #2 must observe init -> start -> end", listOf("init", "start", "end"), events2)
            }

            // Scenario B: Pause listener #1 inside onBytesTransferred while another thread calls close().
            repeat(3) {
                val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
                val enteredBytes = CountDownLatch(1)
                val releaseBytes = CountDownLatch(1)
                val events1 = CopyOnWriteArrayList<String>()
                val events2 = CopyOnWriteArrayList<String>()

                ds.addTransferListener(object : TransferListener {
                    override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events1.add("init")
                    }
                    override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events1.add("start")
                    }
                    override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                        events1.add("bytes")
                        enteredBytes.countDown()
                        assertTrue("Timed out releasing onBytesTransferred", releaseBytes.await(5, TimeUnit.SECONDS))
                    }
                    override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events1.add("end")
                    }
                })
                ds.addTransferListener(object : TransferListener {
                    override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events2.add("init")
                    }
                    override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events2.add("start")
                    }
                    override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                        events2.add("bytes")
                    }
                    override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                        events2.add("end")
                    }
                })

                val closerAboutToClose = CountDownLatch(1)
                val closeCompleted = CountDownLatch(1)
                val closerError = AtomicReference<Throwable?>(null)
                val closer = Thread({
                    try {
                        assertTrue(enteredBytes.await(5, TimeUnit.SECONDS))
                        closerAboutToClose.countDown()
                        ds.close()
                    } catch (t: Throwable) {
                        closerError.set(t)
                    } finally {
                        closeCompleted.countDown()
                    }
                }, "close-during-bytes").apply { isDaemon = true }

                val releaser = Thread({
                    if (closerAboutToClose.await(5, TimeUnit.SECONDS)) {
                        awaitThreadBlocked(closer, timeoutMs = 2_000L)
                        releaseBytes.countDown()
                    }
                }, "release-bytes").apply { isDaemon = true }

                ds.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/audio")))
                closer.start()
                releaser.start()
                try {
                    val buf = ByteArray(4)
                    val n = ds.read(buf, 0, buf.size)
                    assertTrue("Initial read before close completes should return bytes or EOF", n > 0 || n == C.RESULT_END_OF_INPUT)
                    // Subsequent read after close must return END_OF_INPUT and emit ZERO post-end bytes events.
                    assertEquals(C.RESULT_END_OF_INPUT, ds.read(buf, 0, buf.size))
                } finally {
                    releaseBytes.countDown()
                    closer.join(5_000L)
                    releaser.join(5_000L)
                }

                assertNull("Closer thread threw unexpectedly: ${closerError.get()}", closerError.get())
                assertTrue("close() must finish without deadlock", closeCompleted.await(1, TimeUnit.SECONDS))
                assertEquals("Listener #1 must observe init -> start -> bytes -> end", listOf("init", "start", "bytes", "end"), events1)
                assertEquals("Listener #2 must observe init -> start -> bytes -> end", listOf("init", "start", "bytes", "end"), events2)
            }

            // Scenario C: Re-entrant close() invoked BY listener #1 inside onTransferStart does not deadlock
            // and still delivers init -> start -> end to listener #2 in strict order.
            val dsReentrant = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            val reEvents1 = CopyOnWriteArrayList<String>()
            val reEvents2 = CopyOnWriteArrayList<String>()
            dsReentrant.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    reEvents1.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    reEvents1.add("start")
                    dsReentrant.close()
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    reEvents1.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    reEvents1.add("end")
                }
            })
            dsReentrant.addTransferListener(object : TransferListener {
                override fun onTransferInitializing(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    reEvents2.add("init")
                }
                override fun onTransferStart(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    reEvents2.add("start")
                }
                override fun onBytesTransferred(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean, bytesTransferred: Int) {
                    reEvents2.add("bytes")
                }
                override fun onTransferEnd(source: DataSource, dataSpec: DataSpec, isNetwork: Boolean) {
                    reEvents2.add("end")
                }
            })
            try {
                dsReentrant.open(DataSpec(JvmTestUri.of("https://origin.radio.test:${server.port}/audio")))
                fail("Expected re-entrant close() inside onTransferStart to abort open()")
            } catch (_: androidx.media3.datasource.HttpDataSource.HttpDataSourceException) {
                // Expected.
            }
            assertEquals(listOf("init", "start", "end"), reEvents1)
            assertEquals(listOf("init", "start", "end"), reEvents2)
        } finally {
            server.close()
        }
    }

    @Test
    fun `206 chunked response with Content-Range returns exact range length and reads cleanly`() {
        val srv = testTlsFixture.serverSslContext.serverSocketFactory
            .createServerSocket(0, 8, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        srv.enabledProtocols = arrayOf("TLSv1.3", "TLSv1.2")
        val running = AtomicBoolean(true)
        val serverThread = Thread({
            while (running.get() && !srv.isClosed) {
                val sock = try {
                    srv.accept()
                } catch (_: Throwable) {
                    break
                }
                Thread({
                    sock.use { conn ->
                        runCatching {
                            conn.soTimeout = 3_000
                            val reader = BufferedReader(InputStreamReader(conn.getInputStream(), StandardCharsets.US_ASCII))
                            val reqLine = reader.readLine() ?: return@runCatching
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                            }
                            val out = conn.getOutputStream()
                            val rawReply = when {
                                reqLine.contains("/chunked-206-wildcard") ->
                                    "HTTP/1.1 206 Partial Content\r\n" +
                                        "Content-Type: audio/mpeg\r\n" +
                                        "Content-Range: bytes 10-15/*\r\n" +
                                        "Transfer-Encoding: chunked\r\n" +
                                        "Connection: close\r\n\r\n" +
                                        "6\r\nUVWXYZ\r\n0\r\n\r\n"
                                reqLine.contains("/chunked-206-gzip") ->
                                    "HTTP/1.1 206 Partial Content\r\n" +
                                        "Content-Type: audio/mpeg\r\n" +
                                        "Content-Encoding: gzip\r\n" +
                                        "Content-Range: bytes 10-15/16\r\n" +
                                        "Transfer-Encoding: chunked\r\n" +
                                        "Connection: close\r\n\r\n" +
                                        "6\r\nABCDEF\r\n0\r\n\r\n"
                                reqLine.contains("/chunked-206") ->
                                    // Uncompressed 206 Partial Content using Transfer-Encoding: chunked (no Content-Length).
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
                    }
                }, "world-radio-chunked-206-worker").apply { isDaemon = true }.start()
            }
        }, "world-radio-chunked-206-accept").apply { isDaemon = true }
        serverThread.start()

        try {
            val streamClient = buildTestTlsStreamClient(
                publicServerPort = srv.localPort,
                dnsOverrides = mapOf("origin.radio.test" to listOf(SYNTHETIC_PUBLIC_IP)),
            )
            val ds = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                // Request open-ended range starting at offset 10 (length = C.LENGTH_UNSET).
                val openedLen = ds.open(
                    DataSpec(JvmTestUri.of("https://origin.radio.test:${srv.localPort}/chunked-206"), 10L, C.LENGTH_UNSET.toLong()),
                )
                assertEquals(6L, openedLen)
                val body = readFullyFromDataSource(ds, 6)
                assertEquals("ABCDEF", String(body, StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, ds.read(ByteArray(4), 0, 4))
            } finally {
                ds.close()
            }

            // Wildcard total size Content-Range: bytes 10-15/* also yields 6L.
            val dsWildcard = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val openedLen = dsWildcard.open(
                    DataSpec(JvmTestUri.of("https://origin.radio.test:${srv.localPort}/chunked-206-wildcard"), 10L, C.LENGTH_UNSET.toLong()),
                )
                assertEquals(6L, openedLen)
                assertEquals("UVWXYZ", String(readFullyFromDataSource(dsWildcard, 6), StandardCharsets.US_ASCII))
                assertEquals(C.RESULT_END_OF_INPUT, dsWildcard.read(ByteArray(4), 0, 4))
            } finally {
                dsWildcard.close()
            }

            // Compressed response (Content-Encoding: gzip) MUST keep LENGTH_UNSET instead of trusting wire Content-Range.
            val dsGzip = WorldRadioHttpDataSource(streamClient, uriParser = JvmTestUri::of)
            try {
                val openedLen = dsGzip.open(
                    DataSpec(JvmTestUri.of("https://origin.radio.test:${srv.localPort}/chunked-206-gzip"), 10L, C.LENGTH_UNSET.toLong()),
                )
                assertEquals(C.LENGTH_UNSET.toLong(), openedLen)
            } finally {
                dsGzip.close()
            }
        } finally {
            running.set(false)
            runCatching { srv.close() }
            runCatching { serverThread.join(1_000L) }
        }
    }

    @Test
    fun `air-gap toggle on then off restores IDLE when online preserves offline state and keeps ambient active`() {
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

        // When network returns online after Air-Gap is OFF, OFFLINE_BLOCKED clears back to IDLE.
        val reconnected = WorldRadioPlaybackMachine.applyNetworkOnlineChange(offlineAirGapOff, online = true)
        assertTrue(reconnected.isOnline)
        assertEquals(WorldRadioPlaybackStatus.IDLE, reconnected.playbackStatus)
        assertEquals(WorldRadioPlaybackReason.NONE, reconnected.playbackReason)
        assertEquals(WorldRadioNetworkMode.IDLE, reconnected.networkMode)

        // 3. Active local ambient playback is preserved across Air-Gap ON and OFF.
        val ambientPlaying = onlineIdle.copy(
            ambientPlaying = true,
            playbackStatus = WorldRadioPlaybackStatus.AMBIENT_LOCAL,
            networkMode = WorldRadioNetworkMode.LOCAL_AMBIENT,
        )
        val ambientAirGapOn = WorldRadioPlaybackMachine.applyAirGappedMode(ambientPlaying, enabled = true)
        assertTrue(ambientAirGapOn.airGappedMode)
        assertTrue(ambientAirGapOn.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, ambientAirGapOn.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, ambientAirGapOn.networkMode)

        val ambientAirGapOff = WorldRadioPlaybackMachine.applyAirGappedMode(ambientAirGapOn, enabled = false)
        assertFalse(ambientAirGapOff.airGappedMode)
        assertTrue(ambientAirGapOff.ambientPlaying)
        assertEquals(WorldRadioPlaybackStatus.AMBIENT_LOCAL, ambientAirGapOff.playbackStatus)
        assertEquals(WorldRadioNetworkMode.LOCAL_AMBIENT, ambientAirGapOff.networkMode)
        assertEquals(WorldRadioPlaybackReason.NONE, ambientAirGapOff.playbackReason)
    }

    private fun awaitThreadBlocked(thread: Thread, timeoutMs: Long) {
        val deadline = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs)
        while (System.nanoTime() < deadline) {
            if (thread.state == Thread.State.BLOCKED) return
            Thread.sleep(5)
        }
        fail("Timed out waiting for ${thread.name} to block on transferLock (state=${thread.state})")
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

    private class LocalTlsServer(
        private val serverSocket: SSLServerSocket,
        private val running: AtomicBoolean,
        private val thread: Thread,
    ) : AutoCloseable {
        val port: Int get() = serverSocket.localPort

        override fun close() {
            running.set(false)
            runCatching { serverSocket.close() }
            runCatching { thread.join(1_000L) }
        }
    }

    private fun startLocalTlsServer(handler: (CapturedHttpRequest) -> LocalTlsReply): LocalTlsServer {
        val srv = testTlsFixture.serverSslContext.serverSocketFactory
            .createServerSocket(0, 16, InetAddress.getByName("127.0.0.1")) as SSLServerSocket
        srv.enabledProtocols = arrayOf("TLSv1.3", "TLSv1.2")
        val running = AtomicBoolean(true)
        val thread = Thread({
            while (running.get() && !srv.isClosed) {
                val sock = try {
                    srv.accept()
                } catch (_: Throwable) {
                    break
                }
                Thread({
                    sock.use { conn ->
                        runCatching {
                            conn.soTimeout = 3_000
                            val reader = BufferedReader(InputStreamReader(conn.getInputStream(), StandardCharsets.US_ASCII))
                            val reqLine = reader.readLine() ?: return@runCatching
                            val parts = reqLine.split(' ')
                            val method = parts.getOrElse(0) { "GET" }
                            val path = parts.getOrElse(1) { "/" }
                            val headers = LinkedHashMap<String, String>()
                            while (true) {
                                val line = reader.readLine() ?: break
                                if (line.isEmpty()) break
                                val colon = line.indexOf(':')
                                if (colon > 0) {
                                    headers[line.substring(0, colon).trim().lowercase()] =
                                        line.substring(colon + 1).trim()
                                }
                            }
                            val reply = handler(CapturedHttpRequest(method, path, headers, srv.localPort))
                            val out = conn.getOutputStream()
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
                    }
                }, "world-radio-tls-worker").apply { isDaemon = true }.start()
            }
        }, "world-radio-tls-accept").apply { isDaemon = true }
        thread.start()
        return LocalTlsServer(srv, running, thread)
    }

    private data class EphemeralTlsFixture(
        val tempDir: File,
        val serverSslContext: SSLContext,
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
            val keystoreFile = File(dir, "test-radio.p12")
            val password = "test-ephemeral-password".toCharArray()
            val keytoolBin = resolveKeytoolPath()
            val proc = ProcessBuilder(
                keytoolBin,
                "-genkeypair",
                "-alias", "radio",
                "-keyalg", "EC",
                "-groupname", "secp256r1",
                "-sigalg", "SHA256withECDSA",
                "-validity", "2",
                "-storetype", "PKCS12",
                "-keystore", keystoreFile.absolutePath,
                "-storepass", String(password),
                "-keypass", String(password),
                "-dname", "CN=origin.radio.test",
                "-ext", "SAN=dns:origin.radio.test,dns:cdn.radio.test,dns:rebind.radio.test,ip:127.0.0.1",
            ).redirectErrorStream(true).start()
            val out = proc.inputStream.bufferedReader().readText()
            val exit = proc.waitFor()
            assertEquals("keytool failed: $out", 0, exit)

            val ks = KeyStore.getInstance("PKCS12")
            keystoreFile.inputStream().use { ks.load(it, password) }

            val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                init(ks, password)
            }
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
                init(ks)
            }
            val tm = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
            val serverCtx = SSLContext.getInstance("TLS").apply {
                init(kmf.keyManagers, null, null)
            }
            val clientCtx = SSLContext.getInstance("TLS").apply {
                init(null, arrayOf(tm), null)
            }
            testTlsFixture = EphemeralTlsFixture(dir, serverCtx, clientCtx, tm)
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
