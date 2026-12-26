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
 * Engine-agnostic metadata describing an offline local device tool.
 */
data class LocalDeviceToolSpec(
    val name: String,
    val description: String,
    val parametersSchemaJson: String,
) {
    /** LiteRT-LM OpenAPI tool description JSON. */
    fun toOpenApiJson(): String = buildJsonObject {
        put("name", name)
        put("description", description)
        put("parameters", Json.parseToJsonElement(parametersSchemaJson))
    }.toString()

    /** OpenAI / GGML function-calling JSON schema object. */
    fun toOpenAiFunctionToolObject(): JsonObject = buildJsonObject {
        put("type", "function")
        put(
            "function",
            buildJsonObject {
                put("name", name)
                put("description", description)
                put("parameters", Json.parseToJsonElement(parametersSchemaJson))
            },
        )
    }
}

/**
 * Engine-agnostic executor for a single offline local device tool.
 */
interface LocalDeviceToolExecutor {
    val spec: LocalDeviceToolSpec
    fun execute(paramsJsonString: String): String
}

/**
 * Engine-agnostic registry of pure offline, read-only local tools.
 * Adapts the same tool definitions and executors to both:
 * - LiteRT-LM (`toLiteRtToolProviders()` -> `OpenApiTool`)
 * - Linger Fast GGML (`toOpenAiToolsJson()` + `executeTool(name, paramsJson)`)
 */
class LocalDeviceToolRegistry(
    private val hardwareProvider: () -> DeviceHardwareProfile,
    private val localNotesProvider: () -> List<LocalSearchSnippet>,
    private val onToolEvent: (LocalToolCallEvent) -> Unit = {},
) {
    private val json = Json { ignoreUnknownKeys = true }

    val deviceStatusExecutor: LocalDeviceToolExecutor = object : LocalDeviceToolExecutor {
        override val spec = LocalDeviceToolSpec(
            name = "get_device_status",
            description = "Read the phone's local time, timezone, battery level, charging state, memory headroom, and SoC information offline.",
            parametersSchemaJson = """{"type":"object","properties":{}}""",
        )

        override fun execute(paramsJsonString: String): String {
            val callId = "local_device_${System.currentTimeMillis()}"
            onToolEvent(LocalToolCallEvent(id = callId, name = spec.name, status = "running"))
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
                if (hw.ufsSequentialReadMbPerSec > 0.0) {
                    put("ufs_read_mb_per_sec", String.format(Locale.US, "%.0f", hw.ufsSequentialReadMbPerSec))
                }
            }.toString()
            onToolEvent(
                LocalToolCallEvent(
                    id = callId,
                    name = spec.name,
                    status = "ok",
                    resultPreview = "${hw.batteryPercent}% · ${hw.availableRamMb} MB free · ${hw.thermalStatus}",
                ),
            )
            return result
        }
    }

    val localNotesSearchExecutor: LocalDeviceToolExecutor = object : LocalDeviceToolExecutor {
        override val spec = LocalDeviceToolSpec(
            name = "search_local_notes",
            description = "Search locally stored on-device LingerX conversations and cached messages on this phone without using the network.",
            parametersSchemaJson = """
                {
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
            """.trimIndent(),
        )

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
                    name = spec.name,
                    argsPreview = query.take(120),
                    status = "running",
                ),
            )
            val hits = LocalDeviceTools.searchSnippets(localNotesProvider(), query, limit)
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
                    name = spec.name,
                    argsPreview = query.take(120),
                    status = "ok",
                    resultPreview = "${hits.size} local match(es)",
                ),
            )
            return result
        }
    }

    private val executorsByName: Map<String, LocalDeviceToolExecutor> = linkedMapOf(
        deviceStatusExecutor.spec.name to deviceStatusExecutor,
        localNotesSearchExecutor.spec.name to localNotesSearchExecutor,
    )

    fun toolSpecs(): List<LocalDeviceToolSpec> = executorsByName.values.map { it.spec }

    fun toOpenApiJsonDescriptions(): List<String> = executorsByName.values.map { it.spec.toOpenApiJson() }

    fun toOpenAiToolsJson(): String = buildJsonArray {
        executorsByName.values.forEach { exec ->
            add(exec.spec.toOpenAiFunctionToolObject())
        }
    }.toString()

    fun executeTool(name: String, paramsJsonString: String = "{}"): String {
        val exec = executorsByName[name.trim()]
        if (exec == null) {
            return buildJsonObject {
                put("error", "unknown_tool")
                put("name", name)
            }.toString()
        }
        return exec.execute(paramsJsonString)
    }

    fun toLiteRtOpenApiTools(): List<OpenApiTool> = executorsByName.values.map { exec ->
        object : OpenApiTool {
            override fun getToolDescriptionJsonString(): String = exec.spec.toOpenApiJson()
            override fun execute(paramsJsonString: String): String = exec.execute(paramsJsonString)
        }
    }

    fun toLiteRtToolProviders(): List<ToolProvider> = toLiteRtOpenApiTools().map { tool(it) }
}

/**
 * Backward-compatible facade over [LocalDeviceToolRegistry] preserving existing
 * LiteRT-LM call sites and tests.
 */
class LocalDeviceTools(
    hardwareProvider: () -> DeviceHardwareProfile,
    localNotesProvider: () -> List<LocalSearchSnippet>,
    onToolEvent: (LocalToolCallEvent) -> Unit = {},
) {
    val registry: LocalDeviceToolRegistry = LocalDeviceToolRegistry(
        hardwareProvider = hardwareProvider,
        localNotesProvider = localNotesProvider,
        onToolEvent = onToolEvent,
    )

    fun toToolProviders(): List<ToolProvider> = registry.toLiteRtToolProviders()

    internal val deviceStatusTool: OpenApiTool = registry.toLiteRtOpenApiTools()[0]
    internal val localNotesSearchTool: OpenApiTool = registry.toLiteRtOpenApiTools()[1]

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
