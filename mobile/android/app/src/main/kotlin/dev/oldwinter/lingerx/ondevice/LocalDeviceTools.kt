package dev.oldwinter.lingerx.ondevice

import com.google.ai.edge.litertlm.OpenApiTool
import com.google.ai.edge.litertlm.ToolProvider
import com.google.ai.edge.litertlm.tool
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

data class LocalSearchSnippet(
    val source: String,
    val title: String,
    val text: String,
)

/**
 * Pure offline, read-only local tools exposed to LiteRT-LM via OpenApiTool
 * (zero network I/O, zero reflection, 100% R8-safe).
 */
class LocalDeviceTools(
    private val hardwareProvider: () -> DeviceHardwareProfile,
    private val localNotesProvider: () -> List<LocalSearchSnippet>,
    private val onToolEvent: (LocalToolCallEvent) -> Unit = {},
) {
    private val json = Json { ignoreUnknownKeys = true }

    fun toToolProviders(): List<ToolProvider> = listOf(
        tool(deviceStatusTool),
        tool(localNotesSearchTool),
    )

    internal val deviceStatusTool: OpenApiTool = object : OpenApiTool {
        override fun getToolDescriptionJsonString(): String =
            """
            {
              "name": "get_device_status",
              "description": "Read the phone's local time, timezone, battery level, charging state, memory headroom, and SoC information offline.",
              "parameters": {
                "type": "object",
                "properties": {}
              }
            }
            """.trimIndent()

        override fun execute(paramsJsonString: String): String {
            val callId = "local_device_${System.currentTimeMillis()}"
            onToolEvent(LocalToolCallEvent(id = callId, name = "get_device_status", status = "running"))
            val hw = hardwareProvider()
            val now = ZonedDateTime.now()
            val result = buildJsonObject {
                put("local_time", now.format(DateTimeFormatter.ISO_OFFSET_DATE_TIME))
                put("timezone", now.zone.id)
                put("battery_percent", hw.batteryPercent)
                put("charging", hw.charging)
                put("available_ram_mb", hw.availableRamMb)
                put("total_ram_gb", String.format(Locale.US, "%.1f", hw.totalRamGb))
                put("thermal_status", hw.thermalStatus)
                put("soc_model", hw.socModel.ifBlank { hw.hardware })
                put("device_model", hw.deviceModel)
            }.toString()
            onToolEvent(
                LocalToolCallEvent(
                    id = callId,
                    name = "get_device_status",
                    status = "ok",
                    resultPreview = "${hw.batteryPercent}% · ${hw.availableRamMb} MB free · ${hw.thermalStatus}",
                ),
            )
            return result
        }
    }

    internal val localNotesSearchTool: OpenApiTool = object : OpenApiTool {
        override fun getToolDescriptionJsonString(): String =
            """
            {
              "name": "search_local_notes",
              "description": "Search locally stored on-device LingerX conversations and cached messages on this phone without using the network.",
              "parameters": {
                "type": "object",
                "properties": {
                  "query": {
                    "type": "string",
                    "description": "Keywords to match in local messages or notes."
                  },
                  "limit": {
                    "type": "integer",
                    "description": "Maximum matching snippets to return (1 to 8)."
                  }
                },
                "required": ["query"]
              }
            }
            """.trimIndent()

        override fun execute(paramsJsonString: String): String {
            val callId = "local_search_${System.currentTimeMillis()}"
            val parsed = runCatching {
                json.parseToJsonElement(paramsJsonString) as? JsonObject
            }.getOrNull()
            val query = parsed?.get("query")?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
            val limit = (parsed?.get("limit")?.jsonPrimitive?.intOrNull ?: 5).coerceIn(1, 8)
            onToolEvent(
                LocalToolCallEvent(
                    id = callId,
                    name = "search_local_notes",
                    argsPreview = query.take(120),
                    status = "running",
                ),
            )
            val hits = searchSnippets(localNotesProvider(), query, limit)
            val result = buildJsonObject {
                put("query", query)
                put("count", hits.size)
                put(
                    "matches",
                    buildJsonArray {
                        hits.forEach { snippet ->
                            add(
                                buildJsonObject {
                                    put("source", snippet.source)
                                    put("title", snippet.title)
                                    put("excerpt", snippet.text.take(280))
                                },
                            )
                        }
                    },
                )
            }.toString()
            onToolEvent(
                LocalToolCallEvent(
                    id = callId,
                    name = "search_local_notes",
                    argsPreview = query.take(120),
                    status = "ok",
                    resultPreview = "${hits.size} local match(es)",
                ),
            )
            return result
        }
    }

    companion object {
        internal fun searchSnippets(
            snippets: List<LocalSearchSnippet>,
            query: String,
            limit: Int,
        ): List<LocalSearchSnippet> {
            val terms = query.lowercase(Locale.ROOT)
                .split(Regex("\\s+"))
                .filter { it.isNotBlank() }
            if (terms.isEmpty()) return snippets.take(limit)
            return snippets
                .mapNotNull { item ->
                    val haystack = "${item.title} ${item.text}".lowercase(Locale.ROOT)
                    val score = terms.count { haystack.contains(it) }
                    if (score > 0) item to score else null
                }
                .sortedByDescending { it.second }
                .take(limit)
                .map { it.first }
        }
    }
}
