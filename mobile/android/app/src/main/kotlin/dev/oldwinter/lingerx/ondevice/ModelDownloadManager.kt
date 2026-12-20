package dev.oldwinter.lingerx.ondevice

import android.content.Context
import android.net.Uri
import android.os.StatFs
import android.provider.OpenableColumns
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

/**
 * Resumable HTTP downloader and Android SAF `.litertlm` importer.
 * Stores all model weights under `filesDir/ondevice-llm/models/` so nothing is
 * bundled into the APK and nothing touches desktop sync storage.
 */
class OnDeviceModelStorage(
    private val modelsRootDir: File,
) {
    private val importedDir: File = File(modelsRootDir, "imported")

    init {
        modelsRootDir.mkdirs()
        importedDir.mkdirs()
    }

    fun modelFile(spec: OnDeviceModelSpec): File {
        if (!spec.localPathOverride.isNullOrBlank()) {
            return File(spec.localPathOverride)
        }
        return File(modelsRootDir, spec.fileName)
    }

    fun partialFile(spec: OnDeviceModelSpec): File =
        File(modelsRootDir, "${spec.fileName}.part")

    fun isDownloaded(spec: OnDeviceModelSpec): Boolean {
        val f = modelFile(spec)
        return f.isFile && f.length() > 0L
    }

    fun currentDownloadState(spec: OnDeviceModelSpec): ModelDownloadProgress {
        val finalFile = modelFile(spec)
        if (finalFile.isFile && finalFile.length() > 0L) {
            return ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.DOWNLOADED,
                downloadedBytes = finalFile.length(),
                totalBytes = finalFile.length(),
            )
        }
        val part = partialFile(spec)
        if (part.isFile && part.length() > 0L) {
            return ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.PAUSED,
                downloadedBytes = part.length(),
                totalBytes = spec.expectedSizeBytes.coerceAtLeast(part.length()),
            )
        }
        return ModelDownloadProgress(
            modelId = spec.id,
            phase = DownloadPhase.NOT_DOWNLOADED,
            downloadedBytes = 0L,
            totalBytes = spec.expectedSizeBytes,
        )
    }

    fun totalDiskUsageBytes(): Long {
        fun sumDir(dir: File): Long {
            val entries = dir.listFiles() ?: return 0L
            var total = 0L
            for (f in entries) {
                total += if (f.isDirectory) sumDir(f) else f.length()
            }
            return total
        }
        return sumDir(modelsRootDir)
    }

    fun availableStorageBytes(): Long = runCatching {
        modelsRootDir.mkdirs()
        StatFs(modelsRootDir.absolutePath).availableBytes
    }.getOrDefault(Long.MAX_VALUE)

    fun deleteModel(spec: OnDeviceModelSpec): Boolean {
        val finalFile = modelFile(spec)
        val part = partialFile(spec)
        var deleted = false
        if (part.exists()) deleted = part.delete() || deleted
        if (finalFile.exists()) deleted = finalFile.delete() || deleted
        return deleted
    }

    /**
     * Downloads a `.litertlm` file with HTTP Range resume support, redirect handling
     * (Hugging Face / Xet CDN / hf-mirror.com), speed calculation, and atomic rename.
     */
    suspend fun downloadModel(
        spec: OnDeviceModelSpec,
        mirror: DownloadMirrorSource,
        onProgress: (ModelDownloadProgress) -> Unit,
    ): File = withContext(Dispatchers.IO) {
        val urlStr = spec.downloadUrl(mirror)
        require(urlStr.startsWith("https://") || urlStr.startsWith("http://127.0.0.1")) {
            "Model download URL must use HTTPS"
        }
        modelsRootDir.mkdirs()
        val destFile = modelFile(spec)
        if (destFile.isFile && destFile.length() > 0L) {
            onProgress(
                ModelDownloadProgress(
                    modelId = spec.id,
                    phase = DownloadPhase.DOWNLOADED,
                    downloadedBytes = destFile.length(),
                    totalBytes = destFile.length(),
                ),
            )
            return@withContext destFile
        }

        val partFile = partialFile(spec)
        var existingBytes = if (partFile.isFile) partFile.length() else 0L
        val neededBytes = (spec.expectedSizeBytes - existingBytes).coerceAtLeast(0L)
        val avail = availableStorageBytes()
        if (avail != Long.MAX_VALUE && neededBytes > 0L && avail < neededBytes + MIN_STORAGE_HEADROOM_BYTES) {
            throw IOException("Not enough free storage on device for ${spec.displayName}")
        }

        onProgress(
            ModelDownloadProgress(
                modelId = spec.id,
                phase = DownloadPhase.DOWNLOADING,
                downloadedBytes = existingBytes,
                totalBytes = spec.expectedSizeBytes,
            ),
        )

        var conn: HttpURLConnection? = null
        try {
            conn = openFollowingRedirects(urlStr, existingBytes)
            val code = conn.responseCode

            val appendMode: Boolean
            val totalBytes: Long
            when (code) {
                HttpURLConnection.HTTP_PARTIAL -> {
                    appendMode = true
                    val contentRangeTotal = parseContentRangeTotal(conn.getHeaderField("Content-Range"))
                    val contentLen = conn.contentLengthLong
                    totalBytes = when {
                        contentRangeTotal > 0L -> contentRangeTotal
                        contentLen > 0L -> existingBytes + contentLen
                        else -> spec.expectedSizeBytes
                    }
                }
                HttpURLConnection.HTTP_OK -> {
                    // Server ignored Range header; restart cleanly from byte 0.
                    appendMode = false
                    existingBytes = 0L
                    val contentLen = conn.contentLengthLong
                    totalBytes = if (contentLen > 0L) contentLen else spec.expectedSizeBytes
                }
                416 -> {
                    // Range not satisfiable: either already complete or stale partial.
                    if (existingBytes > 0L && spec.expectedSizeBytes > 0L && existingBytes >= spec.expectedSizeBytes) {
                        if (!partFile.renameTo(destFile)) {
                            partFile.copyTo(destFile, overwrite = true)
                            partFile.delete()
                        }
                        onProgress(
                            ModelDownloadProgress(
                                modelId = spec.id,
                                phase = DownloadPhase.DOWNLOADED,
                                downloadedBytes = destFile.length(),
                                totalBytes = destFile.length(),
                            ),
                        )
                        return@withContext destFile
                    }
                    partFile.delete()
                    throw IOException("Partial download out of range (HTTP 416); retry to restart")
                }
                else -> throw IOException("Download failed with HTTP $code")
            }

            var written = existingBytes
            var windowBytes = 0L
            var windowStartMs = System.currentTimeMillis()
            var lastEmitMs = 0L
            var currentSpeed = 0L

            RandomAccessFile(partFile, "rw").use { raf ->
                if (appendMode) {
                    raf.seek(existingBytes)
                } else {
                    raf.setLength(0L)
                    raf.seek(0L)
                }
                conn.inputStream.use { input ->
                    val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read == 0) continue
                        raf.write(buffer, 0, read)
                        written += read
                        windowBytes += read
                        val now = System.currentTimeMillis()
                        val elapsed = now - windowStartMs
                        if (elapsed >= 500L) {
                            currentSpeed = (windowBytes * 1000L) / elapsed.coerceAtLeast(1L)
                            windowBytes = 0L
                            windowStartMs = now
                        }
                        if (now - lastEmitMs >= PROGRESS_EMIT_INTERVAL_MS) {
                            lastEmitMs = now
                            onProgress(
                                ModelDownloadProgress(
                                    modelId = spec.id,
                                    phase = DownloadPhase.DOWNLOADING,
                                    downloadedBytes = written,
                                    totalBytes = totalBytes.coerceAtLeast(written),
                                    bytesPerSecond = currentSpeed,
                                ),
                            )
                        }
                    }
                }
            }

            if (written <= 0L) {
                partFile.delete()
                throw IOException("Downloaded file was empty")
            }
            if (totalBytes > 0L && written < totalBytes) {
                throw IOException("Download ended early ($written / $totalBytes bytes)")
            }

            if (destFile.exists()) destFile.delete()
            if (!partFile.renameTo(destFile)) {
                partFile.copyTo(destFile, overwrite = true)
                partFile.delete()
            }

            onProgress(
                ModelDownloadProgress(
                    modelId = spec.id,
                    phase = DownloadPhase.DOWNLOADED,
                    downloadedBytes = destFile.length(),
                    totalBytes = destFile.length(),
                ),
            )
            destFile
        } catch (ce: CancellationException) {
            onProgress(
                ModelDownloadProgress(
                    modelId = spec.id,
                    phase = if (partFile.isFile && partFile.length() > 0L) DownloadPhase.PAUSED else DownloadPhase.NOT_DOWNLOADED,
                    downloadedBytes = if (partFile.isFile) partFile.length() else 0L,
                    totalBytes = spec.expectedSizeBytes,
                ),
            )
            throw ce
        } finally {
            runCatching { conn?.disconnect() }
        }
    }

    /**
     * Imports a user-selected `.litertlm` file via Android Storage Access Framework (OpenDocument)
     * into app-private storage so MediaTek NPU precompiled packages or community bundles work offline.
     */
    suspend fun importFromUri(context: Context, uri: Uri): OnDeviceModelSpec = withContext(Dispatchers.IO) {
        importedDir.mkdirs()
        val resolver = context.applicationContext.contentResolver
        val rawName = queryDisplayName(context, uri) ?: "imported_model_${System.currentTimeMillis()}.litertlm"
        val cleanName = sanitizeImportedFileName(rawName)
        val ext = cleanName.substringAfterLast('.', "").lowercase(Locale.US)
        if (ext != "litertlm" && ext != "task") {
            throw IOException("Unsupported model file format. Please select a .litertlm file.")
        }

        val uniqueName = if (File(importedDir, cleanName).exists()) {
            val base = cleanName.substringBeforeLast('.')
            "${base}_${System.currentTimeMillis()}.$ext"
        } else {
            cleanName
        }
        val tempFile = File(importedDir, "$uniqueName.part")
        val targetFile = File(importedDir, uniqueName)

        var totalBytes = 0L
        try {
            resolver.openInputStream(uri)?.use { input ->
                FileOutputStream(tempFile).use { output ->
                    val buffer = ByteArray(DOWNLOAD_BUFFER_BYTES)
                    while (true) {
                        currentCoroutineContext().ensureActive()
                        val read = input.read(buffer)
                        if (read < 0) break
                        if (read > 0) {
                            output.write(buffer, 0, read)
                            totalBytes += read
                        }
                    }
                    output.flush()
                }
            } ?: throw IOException("Unable to open selected file")

            if (totalBytes < MIN_IMPORT_FILE_BYTES) {
                tempFile.delete()
                throw IOException("Selected file is too small to be a valid .litertlm model")
            }
            if (!tempFile.renameTo(targetFile)) {
                tempFile.copyTo(targetFile, overwrite = true)
                tempFile.delete()
            }
        } catch (t: Throwable) {
            tempFile.delete()
            throw t
        }

        val displayTitle = cleanName.substringBeforeLast('.').replace('_', ' ').trim().ifBlank { cleanName }
        val id = "imported_${uniqueName.substringBeforeLast('.').lowercase(Locale.US).replace(Regex("[^a-z0-9._-]"), "_")}"
        OnDeviceModelSpec(
            id = id,
            displayName = displayTitle,
            family = "Local",
            fileName = uniqueName,
            expectedSizeBytes = totalBytes,
            estimatedRamMb = ((totalBytes / (1024L * 1024L)).toInt() + 800).coerceAtLeast(1024),
            defaultContextTokens = 4096,
            quantization = "Local",
            tier = ModelTierBadge.IMPORTED,
            supportsThinking = false,
            supportsTools = true,
            isImported = true,
            localPathOverride = targetFile.absolutePath,
        )
    }

    private fun queryDisplayName(context: Context, uri: Uri): String? = runCatching {
        context.applicationContext.contentResolver.query(
            uri,
            arrayOf(OpenableColumns.DISPLAY_NAME),
            null,
            null,
            null,
        )?.use { cursor ->
            if (cursor.moveToFirst()) {
                val idx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (idx >= 0) cursor.getString(idx) else null
            } else {
                null
            }
        }
    }.getOrNull()

    private fun openFollowingRedirects(startUrl: String, rangeOffset: Long): HttpURLConnection {
        var current = startUrl
        repeat(MAX_REDIRECTS) {
            val conn = (URL(current).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                requestMethod = "GET"
                setRequestProperty("User-Agent", "LingerX-Android-OnDevice/1.0")
                setRequestProperty("Accept", "application/octet-stream, */*")
                if (rangeOffset > 0L) {
                    setRequestProperty("Range", "bytes=$rangeOffset-")
                }
            }
            val code = conn.responseCode
            if (code in setOf(301, 302, 303, 307, 308)) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) {
                    throw IOException("Redirect response missing Location header")
                }
                val resolved = URL(URL(current), location).toString()
                if (!resolved.startsWith("https://") && !resolved.startsWith("http://127.0.0.1")) {
                    throw IOException("Refusing insecure redirect to $resolved")
                }
                current = resolved
            } else {
                return conn
            }
        }
        throw IOException("Too many redirects while downloading model")
    }

    companion object {
        private const val DOWNLOAD_BUFFER_BYTES = 128 * 1024
        private const val PROGRESS_EMIT_INTERVAL_MS = 220L
        private const val CONNECT_TIMEOUT_MS = 20_000
        private const val READ_TIMEOUT_MS = 30_000
        private const val MAX_REDIRECTS = 8
        private const val MIN_STORAGE_HEADROOM_BYTES = 128L * 1024L * 1024L
        private const val MIN_IMPORT_FILE_BYTES = 64L * 1024L

        internal fun parseContentRangeTotal(header: String?): Long {
            if (header.isNullOrBlank()) return -1L
            val slash = header.lastIndexOf('/')
            if (slash < 0 || slash >= header.lastIndex) return -1L
            return header.substring(slash + 1).trim().toLongOrNull() ?: -1L
        }

        internal fun sanitizeImportedFileName(raw: String): String {
            val base = raw.substringAfterLast('/').substringAfterLast('\\').trim()
            val cleaned = base.replace(Regex("[^a-zA-Z0-9._-]"), "_")
            return cleaned.ifBlank { "model.litertlm" }
        }
    }
}
