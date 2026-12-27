package dev.oldwinter.lingerx.core

import android.content.ComponentCallbacks2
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

internal data class BitmapKey(val visit: WorkspaceVisit, val source: String, val id: String, val maxSide: Int)

internal enum class MemoryTrimAction {
    NONE,
    TRIM_HALF,
    TRIM_QUARTER,
    EVICT_ALL,
}

internal interface TrimCapableCache {
    val maxBytes: Int
    fun trimToBytes(maxSize: Int)
    fun evictAll()
}

@Suppress("DEPRECATION")
internal object AttachmentImageTrimPolicy {
    fun resolveAction(level: Int): MemoryTrimAction = when {
        level >= ComponentCallbacks2.TRIM_MEMORY_BACKGROUND -> MemoryTrimAction.EVICT_ALL
        level >= ComponentCallbacks2.TRIM_MEMORY_UI_HIDDEN -> MemoryTrimAction.TRIM_QUARTER
        level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_CRITICAL -> MemoryTrimAction.EVICT_ALL
        level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW -> MemoryTrimAction.TRIM_HALF
        else -> MemoryTrimAction.NONE
    }

    fun targetMaxBytes(maxSize: Int, level: Int): Int? = when (resolveAction(level)) {
        MemoryTrimAction.NONE -> null
        MemoryTrimAction.TRIM_HALF -> (maxSize / 2).coerceAtLeast(0)
        MemoryTrimAction.TRIM_QUARTER -> (maxSize / 4).coerceAtLeast(0)
        MemoryTrimAction.EVICT_ALL -> 0
    }

    fun applyTrim(cache: TrimCapableCache, level: Int) {
        when (resolveAction(level)) {
            MemoryTrimAction.NONE -> Unit
            MemoryTrimAction.TRIM_HALF,
            MemoryTrimAction.TRIM_QUARTER,
            -> {
                val target = targetMaxBytes(cache.maxBytes, level) ?: return
                cache.trimToBytes(target)
            }
            MemoryTrimAction.EVICT_ALL -> cache.evictAll()
        }
    }
}

// Never look up a path or URL outside the visit that produced it. A late
// decode cannot satisfy another visit even if the URL and room ID are reused.
internal class WorkspaceImages(private val action: String, budget: Int) {
    private val memory = object : LruCache<BitmapKey, Bitmap>(budget) {
        override fun sizeOf(key: BitmapKey, value: Bitmap): Int = value.byteCount
    }

    private val trimAdapter = object : TrimCapableCache {
        override val maxBytes: Int get() = memory.maxSize()
        override fun trimToBytes(maxSize: Int) = memory.trimToSize(maxSize)
        override fun evictAll() = memory.evictAll()
    }

    fun trimMemory(level: Int) {
        AttachmentImageTrimPolicy.applyTrim(trimAdapter, level)
    }

    fun cached(source: String, id: String, maxSide: Int): ImageBitmap? {
        val visit = CoreBridge.capture(action) ?: return null
        return memory.get(BitmapKey(visit, source, id, maxSide))?.takeIf { CoreBridge.current(visit, action) }
            ?.asImageBitmap()
    }

    suspend fun load(source: String, id: String, maxSide: Int, forceRefresh: Boolean,
        decode: (WorkspaceVisit) -> Bitmap): Result<ImageBitmap> {
        val visit = CoreBridge.capture(action) ?: return stale()
        val key = BitmapKey(visit, source, id, maxSide)
        val result = withContext(Dispatchers.IO) {
            if (!CoreBridge.current(visit, action)) return@withContext stale()
            if (!forceRefresh) memory.get(key)?.let { return@withContext Result.success(it.asImageBitmap()) }
            runCatching {
                val bitmap = decode(visit)
                check(CoreBridge.current(visit, action))
                memory.put(key, bitmap)
                bitmap.asImageBitmap()
            }
        }
        return if (CoreBridge.current(visit, action)) result else stale()
    }

    private fun stale() = Result.failure<ImageBitmap>(IllegalStateException("STALE_SCOPE"))
}

object AttachmentImageLoader {
    private val images = WorkspaceImages("media.fetch",
        (Runtime.getRuntime().maxMemory() / 16).coerceIn(8L * 1024 * 1024, 48L * 1024 * 1024).toInt())

    fun cached(url: String, maxSide: Int) = images.cached("url", url, maxSide)

    fun cachedLocalFile(path: String, maxSide: Int) = images.cached("file", path.trim(), maxSide)

    fun trimMemory(level: Int) = images.trimMemory(level)

    suspend fun loadLocalFile(path: String, maxSide: Int): Result<ImageBitmap> =
        images.load("file", path.trim(), maxSide, false) {
            decodeSampled(path.trim(), maxSide) ?: error("undecodable local image")
        }

    suspend fun load(url: String, maxSide: Int, forceRefresh: Boolean = false): Result<ImageBitmap> =
        images.load("url", url, maxSide, forceRefresh) { visit ->
            if (url.startsWith("data:image/", ignoreCase = true)) {
                val comma = url.indexOf(',')
                require(comma > 0) { "malformed image data url" }
                val raw = Base64.decode(url.substring(comma + 1), Base64.DEFAULT)
                decodeSampledBytes(raw, maxSide) ?: error("undecodable inline image")
            } else {
                val resp = CoreBridge.dispatch(visit, "media.fetch", buildJsonObject {
                    put("url", url)
                    put("force_refresh", forceRefresh)
                })
                val data = resp.data
                check(resp.ok && data != null) { resp.message ?: resp.code.orEmpty() }
                val fetched = CoreBridgeJson.decodeFromJsonElement(MediaFetchResultDto.serializer(), data)
                decodeSampled(fetched.path, maxSide) ?: error("undecodable image: ${fetched.mime}")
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
