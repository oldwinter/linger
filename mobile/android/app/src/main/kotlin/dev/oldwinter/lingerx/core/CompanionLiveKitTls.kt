package dev.oldwinter.lingerx.core

import okhttp3.OkHttpClient
import java.net.URI
import java.security.MessageDigest
import java.security.SecureRandom
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Base64 as JavaBase64
import javax.net.ssl.SSLContext
import javax.net.ssl.X509TrustManager

/**
 * Builds an SPKI-pinned TLS 1.3 [OkHttpClient] when LiveKit signaling is proxied
 * through the Desktop Companion Gateway (`wss://<host>:<port>/companion/v1/livekit-rtc`),
 * allowing Android to verify the Companion's self-signed TLS 1.3 leaf cert strictly
 * by pinned SPKI SHA-256 without ever disabling `usesCleartextTraffic="false"`.
 */
object CompanionLiveKitTls {
    const val COMPANION_LIVEKIT_PATH_MARKER: String = "/companion/v1/livekit-rtc"

    fun shouldUseCompanionPin(endpoint: String, tlsFingerprint: String?): Boolean {
        val pin = tlsFingerprint?.trim().orEmpty()
        if (pin.isEmpty()) return false
        val uri = runCatching { URI(endpoint.trim()) }.getOrNull() ?: return false
        if (!uri.scheme.equals("wss", ignoreCase = true)) return false
        val path = uri.path.orEmpty()
        return path == COMPANION_LIVEKIT_PATH_MARKER || path.startsWith("$COMPANION_LIVEKIT_PATH_MARKER/")
    }

    fun decodeSpkiPin(pin: String): ByteArray? {
        val cleaned = pin.trim().removePrefix("sha256:")
        if (cleaned.isEmpty()) return null
        val decoded = runCatching {
            JavaBase64.getUrlDecoder().decode(cleaned)
        }.getOrElse {
            runCatching { JavaBase64.getDecoder().decode(cleaned) }.getOrNull()
        } ?: return null
        return decoded.takeIf { it.size == 32 }
    }

    fun buildPinnedOkHttpClient(endpoint: String, tlsFingerprint: String?): OkHttpClient? {
        if (!shouldUseCompanionPin(endpoint, tlsFingerprint)) return null
        val expectedPin = decodeSpkiPin(tlsFingerprint.orEmpty()) ?: return null
        val targetHost = runCatching { URI(endpoint.trim()).host }.getOrNull()?.trim().orEmpty()
        if (targetHost.isEmpty()) return null

        val trustManager = object : X509TrustManager {
            override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                throw CertificateException("Client certificates not supported")
            }

            override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) {
                val leaf = chain?.firstOrNull()
                    ?: throw CertificateException("Companion LiveKit TLS chain is empty")
                val actual = MessageDigest.getInstance("SHA-256").digest(leaf.publicKey.encoded)
                if (!MessageDigest.isEqual(actual, expectedPin)) {
                    throw CertificateException("Companion LiveKit TLS SPKI fingerprint mismatch")
                }
            }

            override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
        }

        val sslContext = SSLContext.getInstance("TLSv1.3").apply {
            init(null, arrayOf(trustManager), SecureRandom())
        }
        return OkHttpClient.Builder()
            .sslSocketFactory(sslContext.socketFactory, trustManager)
            .hostnameVerifier { hostname, _ -> hostname.equals(targetHost, ignoreCase = true) }
            .build()
    }
}
