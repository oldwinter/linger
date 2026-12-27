package dev.oldwinter.lingerx.ondevice

import dev.oldwinter.lingerx.ondevice.nativebridge.LingerInferNative
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Result of inspecting a candidate Engram (`--ple`) file against pinned
 * `oldwinter/linger-infer-android` `EngramOffloadStore::open` requirements.
 */
data class EngramHeaderInspection(
    val supported: Boolean,
    val format: String,
    val ggmlType: Int? = null,
    val tensorName: String? = null,
    val reason: String? = null,
)

/**
 * Pure-JVM local header guard mirroring `oldwinter/linger-infer-android`
 * `src/engram/engram_store.cpp:is_supported_engram_ggml_type`:
 *
 * - ABI v3 (`v0.3.0+`): supports `0` (`F32`), `1` (`F16`), `2` (`Q4_0`), `8` (`Q8_0`),
 *   `20` (`IQ4_NL`, enabling native Qwen4-35B-A3B split-2 UFS Engram offload), and `30` (`BF16`).
 * - ABI v2 (`v0.2.0` legacy fallback): supports ONLY `0` (`F32`), `1` (`F16`), `2` (`Q4_0`),
 *   `8` (`Q8_0`), and `30` (`BF16`); `ggml_type=20` (`IQ4_NL`) is rejected so callers fall back
 *   cleanly to normal sibling `SHARD` loading without failing `loadModelV2`.
 * - All other tensor types (e.g. `ggml_type=7` `Q5_1`) are rejected on all ABI versions.
 */
object GgufEngramHeaderGuard {
    const val GGML_TYPE_F32: Int = 0
    const val GGML_TYPE_F16: Int = 1
    const val GGML_TYPE_Q4_0: Int = 2
    const val GGML_TYPE_Q8_0: Int = 8
    const val GGML_TYPE_BF16: Int = 30
    const val GGML_TYPE_IQ4_NL: Int = 20

    val SUPPORTED_ENGRAM_GGML_TYPES_V2: Set<Int> = setOf(
        GGML_TYPE_F32,
        GGML_TYPE_F16,
        GGML_TYPE_Q4_0,
        GGML_TYPE_Q8_0,
        GGML_TYPE_BF16,
    )

    val SUPPORTED_ENGRAM_GGML_TYPES_V3: Set<Int> = SUPPORTED_ENGRAM_GGML_TYPES_V2 + GGML_TYPE_IQ4_NL

    /** Default allowlist targeting current pinned ABI v3 (`v0.3.0+`). */
    val SUPPORTED_ENGRAM_GGML_TYPES: Set<Int> = SUPPORTED_ENGRAM_GGML_TYPES_V3

    private const val MAX_KV_PAIRS: Long = 16_384L
    private const val MAX_TENSORS: Long = 32_768L
    private const val MAX_KEY_BYTES: Long = 4096L
    private const val MAX_STRING_SKIP_BYTES: Long = 64L * 1024L * 1024L
    private const val MAX_ARRAY_COUNT: Long = 4_000_000L
    private const val LENGRAM1_MIN_HEADER_BYTES: Long = 64L

    fun isSupportedEngramGgmlType(
        ggmlType: Int,
        engineAbiVersion: Int = LingerInferNative.ABI_VERSION_V3,
    ): Boolean = if (engineAbiVersion >= LingerInferNative.ABI_VERSION_V3) {
        ggmlType in SUPPORTED_ENGRAM_GGML_TYPES_V3
    } else {
        ggmlType in SUPPORTED_ENGRAM_GGML_TYPES_V2
    }

    fun inspect(
        file: File,
        engineAbiVersion: Int = LingerInferNative.ABI_VERSION_V3,
        requireExplicitPleTensor: Boolean = false,
    ): EngramHeaderInspection {
        if (!file.isFile || file.length() < 16L) {
            return EngramHeaderInspection(
                supported = false,
                format = "missing",
                reason = "Engram file is missing or too small: ${file.name}",
            )
        }
        return runCatching {
            DataInputStream(BufferedInputStream(FileInputStream(file), 64 * 1024)).use { input ->
                val magic = ByteArray(8)
                input.readFully(magic)
                when {
                    magic[0] == 'G'.code.toByte() &&
                        magic[1] == 'G'.code.toByte() &&
                        magic[2] == 'U'.code.toByte() &&
                        magic[3] == 'F'.code.toByte() -> inspectGgufStream(
                        first8Bytes = magic,
                        input = input,
                        engineAbiVersion = engineAbiVersion,
                        requireExplicitPleTensor = requireExplicitPleTensor,
                    )
                    String(magic, Charsets.US_ASCII) == "LENGRAM1" -> inspectLengram1Stream(
                        fileSize = file.length(),
                        input = input,
                        engineAbiVersion = engineAbiVersion,
                    )
                    else -> EngramHeaderInspection(
                        supported = false,
                        format = "unknown",
                        reason = "Unsupported Engram magic header in ${file.name}",
                    )
                }
            }
        }.getOrElse { err ->
            EngramHeaderInspection(
                supported = false,
                format = "error",
                reason = "Failed to parse Engram header for ${file.name}: ${err.message}",
            )
        }
    }

    private fun inspectLengram1Stream(
        fileSize: Long,
        input: DataInputStream,
        engineAbiVersion: Int,
    ): EngramHeaderInspection {
        if (fileSize < LENGRAM1_MIN_HEADER_BYTES) {
            return EngramHeaderInspection(
                supported = false,
                format = "LENGRAM1",
                reason = "Truncated LENGRAM1 header ($fileSize bytes)",
            )
        }
        val version = readU32Le(input)
        val ggmlType = readU32Le(input)
        if (version != 1) {
            return EngramHeaderInspection(
                supported = false,
                format = "LENGRAM1",
                ggmlType = ggmlType,
                reason = "Unsupported LENGRAM1 version=$version",
            )
        }
        val ok = isSupportedEngramGgmlType(ggmlType, engineAbiVersion)
        return EngramHeaderInspection(
            supported = ok,
            format = "LENGRAM1",
            ggmlType = ggmlType,
            reason = if (ok) null else "Unsupported LENGRAM1 ggml_type=$ggmlType for ABI v$engineAbiVersion",
        )
    }

    private fun inspectGgufStream(
        first8Bytes: ByteArray,
        input: DataInputStream,
        engineAbiVersion: Int,
        requireExplicitPleTensor: Boolean,
    ): EngramHeaderInspection {
        val version = ByteBuffer.wrap(first8Bytes, 4, 4).order(ByteOrder.LITTLE_ENDIAN).int
        if (version !in 2..3) {
            return EngramHeaderInspection(
                supported = false,
                format = "GGUF",
                reason = "Unsupported GGUF version=$version",
            )
        }
        val nTensors = readU64Le(input)
        val nKv = readU64Le(input)
        if (nTensors <= 0L || nTensors > MAX_TENSORS || nKv < 0L || nKv > MAX_KV_PAIRS) {
            return EngramHeaderInspection(
                supported = false,
                format = "GGUF",
                reason = "GGUF header counts out of bounds (tensors=$nTensors, kv=$nKv)",
            )
        }
        for (i in 0L until nKv) {
            val keyLen = readU64Le(input)
            if (keyLen < 0L || keyLen > MAX_KEY_BYTES) {
                return EngramHeaderInspection(
                    supported = false,
                    format = "GGUF",
                    reason = "GGUF KV key length out of bounds ($keyLen)",
                )
            }
            skipExact(input, keyLen)
            val valueType = readU32Le(input)
            skipGgufValue(input, valueType)
        }

        var primaryCandidate: Pair<String, Int>? = null
        var fallbackCandidate: Pair<String, Int>? = null

        for (i in 0L until nTensors) {
            val nameLen = readU64Le(input)
            if (nameLen < 0L || nameLen > MAX_KEY_BYTES) {
                return EngramHeaderInspection(
                    supported = false,
                    format = "GGUF",
                    reason = "GGUF tensor name length out of bounds ($nameLen)",
                )
            }
            val nameBytes = ByteArray(nameLen.toInt())
            input.readFully(nameBytes)
            val tensorName = String(nameBytes, Charsets.UTF_8)
            val nDims = readU32Le(input)
            if (nDims < 1 || nDims > 8) {
                return EngramHeaderInspection(
                    supported = false,
                    format = "GGUF",
                    reason = "GGUF tensor $tensorName has invalid ndims=$nDims",
                )
            }
            skipExact(input, nDims.toLong() * 8L)
            val ggmlType = readU32Le(input)
            skipExact(input, 8L) // tensor offset

            if (primaryCandidate == null && (
                    tensorName.contains("per_layer_token_embd") ||
                        tensorName.contains("per_layer_tok_embd") ||
                        tensorName.contains("engram")
                    )
            ) {
                primaryCandidate = tensorName to ggmlType
                break
            }
            if (fallbackCandidate == null && tensorName.contains("token_embd")) {
                fallbackCandidate = tensorName to ggmlType
            }
        }

        val chosen = if (requireExplicitPleTensor) {
            primaryCandidate
        } else {
            primaryCandidate ?: fallbackCandidate
        } ?: return EngramHeaderInspection(
            supported = false,
            format = "GGUF",
            reason = "GGUF contains no PLE/Engram embedding tensor",
        )
        val ok = isSupportedEngramGgmlType(chosen.second, engineAbiVersion)
        val supportedSummary = if (engineAbiVersion >= LingerInferNative.ABI_VERSION_V3) {
            "F32/F16/Q4_0/Q8_0/IQ4_NL/BF16"
        } else {
            "F32/F16/Q4_0/Q8_0/BF16"
        }
        return EngramHeaderInspection(
            supported = ok,
            format = "GGUF",
            ggmlType = chosen.second,
            tensorName = chosen.first,
            reason = if (ok) {
                null
            } else {
                "Unsupported Engram ggml_type=${chosen.second} for tensor ${chosen.first} (ABI v$engineAbiVersion supports only $supportedSummary)"
            },
        )
    }

    private fun skipGgufValue(input: DataInputStream, valueType: Int, depth: Int = 0) {
        if (depth > 8) throw IllegalArgumentException("GGUF array nesting too deep")
        when (valueType) {
            0, 1, 7 -> skipExact(input, 1L) // UINT8, INT8, BOOL
            2, 3 -> skipExact(input, 2L) // UINT16, INT16
            4, 5, 6 -> skipExact(input, 4L) // UINT32, INT32, FLOAT32
            10, 11, 12 -> skipExact(input, 8L) // UINT64, INT64, FLOAT64
            8 -> { // STRING
                val len = readU64Le(input)
                if (len < 0L || len > MAX_STRING_SKIP_BYTES) {
                    throw IllegalArgumentException("GGUF string too large: $len")
                }
                skipExact(input, len)
            }
            9 -> { // ARRAY
                val elemType = readU32Le(input)
                val count = readU64Le(input)
                if (count < 0L || count > MAX_ARRAY_COUNT) {
                    throw IllegalArgumentException("GGUF array count out of bounds: $count")
                }
                val fixedSize = fixedScalarByteWidth(elemType)
                if (fixedSize > 0L) {
                    skipExact(input, count * fixedSize)
                } else {
                    for (j in 0L until count) {
                        skipGgufValue(input, elemType, depth + 1)
                    }
                }
            }
            else -> throw IllegalArgumentException("Unknown GGUF value type: $valueType")
        }
    }

    private fun fixedScalarByteWidth(valueType: Int): Long = when (valueType) {
        0, 1, 7 -> 1L
        2, 3 -> 2L
        4, 5, 6 -> 4L
        10, 11, 12 -> 8L
        else -> -1L
    }

    private fun readU32Le(input: DataInputStream): Int {
        val b = ByteArray(4)
        input.readFully(b)
        return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).int
    }

    private fun readU64Le(input: DataInputStream): Long {
        val b = ByteArray(8)
        input.readFully(b)
        return ByteBuffer.wrap(b).order(ByteOrder.LITTLE_ENDIAN).long
    }

    private fun skipExact(input: DataInputStream, bytes: Long) {
        var remaining = bytes
        val scratch = ByteArray(minOf(remaining, 8192L).toInt().coerceAtLeast(1))
        while (remaining > 0L) {
            val skipped = input.skip(remaining)
            if (skipped > 0L) {
                remaining -= skipped
            } else {
                val toRead = minOf(remaining, scratch.size.toLong()).toInt()
                val n = input.read(scratch, 0, toRead)
                if (n <= 0) throw EOFException("Unexpected EOF while skipping GGUF header")
                remaining -= n.toLong()
            }
        }
    }
}
