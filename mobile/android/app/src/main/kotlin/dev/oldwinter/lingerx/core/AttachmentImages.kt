package dev.oldwinter.lingerx.core

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.util.Base64
import android.util.LruCache
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.util.Locale

/** Longest side, in pixels, for inline chat thumbnails and the full-screen lightbox. */
const val ATTACHMENT_THUMB_MAX_SIDE: Int = 900
const val ATTACHMENT_FULL_MAX_SIDE: Int = 2048

/** Largest power-of-two sample size that keeps both sides at or above [maxSide] where possible. */
fun imageSampleSize(width: Int, height: Int, maxSide: Int): Int {
    if (width <= 0 || height <= 0 || maxSide <= 0) return 1
    var sample = 1
    while (maxOf(width, height) / (sample * 2) >= maxSide) sample *= 2
    return sample
}

/** Compact attachment size label such as "820 B", "4.2 KB", or "12 MB". */
fun formatAttachmentSize(bytes: Long): String {
    if (bytes < 1024) return "${bytes.coerceAtLeast(0)} B"
    val kb = bytes / 1024.0
    if (kb < 1024) return if (kb < 10) String.format(Locale.ROOT, "%.1f KB", kb) else "${kb.toLong()} KB"
    val mb = kb / 1024.0
    return if (mb < 10) String.format(Locale.ROOT, "%.1f MB", mb) else "${mb.toLong()} MB"
}

/**
 * Loads message image attachments through the core's authenticated `media.fetch`
 * (which keeps its own on-disk cache) and keeps decoded bitmaps in a memory LRU.
 */
object AttachmentImageLoader {
    private val memory = object : LruCache<String, Bitmap>(memoryBudgetBytes()) {
        override fun sizeOf(key: String, value: Bitmap): Int = value.byteCount
    }

    private fun memoryBudgetBytes(): Int =
        (Runtime.getRuntime().maxMemory() / 16).coerceIn(8L * 1024 * 1024, 48L * 1024 * 1024).toInt()

    private fun key(url: String, maxSide: Int) = "$maxSide|$url"

    fun cached(url: String, maxSide: Int): ImageBitmap? = memory.get(key(url, maxSide))?.asImageBitmap()

    fun cachedLocalFile(path: String, maxSide: Int): ImageBitmap? =
        if (path.isBlank()) null else memory.get(key("file:$path", maxSide))?.asImageBitmap()

    suspend fun loadLocalFile(path: String, maxSide: Int): Result<ImageBitmap> =
        withContext(Dispatchers.IO) {
            val cleanPath = path.trim()
            if (cleanPath.isEmpty()) {
                return@withContext Result.failure(IllegalArgumentException("empty image path"))
            }
            val cacheKey = key("file:$cleanPath", maxSide)
            memory.get(cacheKey)?.let { return@withContext Result.success(it.asImageBitmap()) }
            runCatching {
                val bitmap = decodeSampled(cleanPath, maxSide)
                    ?: error("undecodable local image")
                memory.put(cacheKey, bitmap)
                bitmap.asImageBitmap()
            }
        }

    suspend fun load(url: String, maxSide: Int, forceRefresh: Boolean = false): Result<ImageBitmap> =
        withContext(Dispatchers.IO) {
            if (!forceRefresh) memory.get(key(url, maxSide))?.let { return@withContext Result.success(it.asImageBitmap()) }
            if (url.startsWith("data:image/", ignoreCase = true)) {
                return@withContext runCatching {
                    val comma = url.indexOf(',')
                    require(comma > 0) { "malformed image data url" }
                    val raw = Base64.decode(url.substring(comma + 1), Base64.DEFAULT)
                    val bitmap = decodeSampledBytes(raw, maxSide)
                        ?: error("undecodable inline image")
                    memory.put(key(url, maxSide), bitmap)
                    bitmap.asImageBitmap()
                }
            }
            val resp = CoreBridge.dispatch("media.fetch", buildJsonObject {
                put("url", url)
                put("force_refresh", forceRefresh)
            })
            val data = resp.data
            if (!resp.ok || data == null) {
                return@withContext Result.failure(IllegalStateException(resp.message ?: resp.code.orEmpty()))
            }
            runCatching {
                val fetched = CoreBridgeJson.decodeFromJsonElement(MediaFetchResultDto.serializer(), data)
                val bitmap = decodeSampled(fetched.path, maxSide)
                    ?: error("undecodable image: ${fetched.mime}")
                memory.put(key(url, maxSide), bitmap)
                bitmap.asImageBitmap()
            }
        }

    private fun decodeSampled(path: String, maxSide: Int): Bitmap? {
        if (path.isBlank()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(path, bounds)
        val opts = BitmapFactory.Options().apply {
            inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxSide)
        }
        return BitmapFactory.decodeFile(path, opts)
    }

    private fun decodeSampledBytes(bytes: ByteArray, maxSide: Int): Bitmap? {
        if (bytes.isEmpty()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val opts = BitmapFactory.Options().apply {
            inSampleSize = imageSampleSize(bounds.outWidth, bounds.outHeight, maxSide)
        }
        return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
    }
}
