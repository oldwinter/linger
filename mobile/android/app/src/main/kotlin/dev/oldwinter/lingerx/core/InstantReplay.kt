package dev.oldwinter.lingerx.core

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.encodeToJsonElement
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.time.Instant
import java.util.UUID

@Serializable
internal data class ReplayEvent(val ms: Int, val kind: String, val ref: Int = 0)

@Serializable
internal data class ReplayInput(val events: List<ReplayEvent>, val expected: Int = 1)

@Serializable
internal data class ReplayRun(val source: String, val version: String, val executed: Long, val counts: List<Int>)

@Serializable
internal data class ReplayEvidence(
    val id: String,
    val anchor: String,
    val input: ReplayInput,
    val baseline: ReplayRun,
) {
    // The intake normalizer keeps summary and repro_command. Include the
    // sanitized input there, without the local message binding.
    fun finding(): String {
        val repro = CoreBridgeJson.encodeToString(input)
        return buildJsonObject {
            put("schema_version", 1)
            put("source", "dogfood-probe")
            put("severity", "p2")
            put("autonomy_tier", "yellow")
            put("owner_role", "mobile-expert")
            put("upstream_touch_risk", "medium")
            put("created_at", Instant.ofEpochMilli(baseline.executed).toString())
            put("title", "Verify one mobile delivery after reconnect")
            put("summary", "Expected exactly one. Observed projection counts: ${baseline.counts}. " +
                "Mobile ${baseline.version}. This observation does not establish the cause. Input: $repro")
            put("repro_command", "cd mobile && go build -buildvcs=true -o /tmp/instant-replay ./cmd/instant-replay && " +
                "echo '{\"replay\":{\"id\":\"$id\",\"input\":$repro}}' | /tmp/instant-replay")
            put("replay", CoreBridgeJson.encodeToJsonElement(this@ReplayEvidence))
        }.toString()
    }
}

internal fun replayDigest(vararg parts: String): String =
    MessageDigest.getInstance("SHA-256").digest(parts.joinToString("\n").toByteArray())
        .joinToString("") { "%02x".format(it) }

internal fun canRecordReplay(core: CoreScopeDto, room: RoomListItemDto?): Boolean =
    room != null && room.isGroup && !room.isLeft && !room.isArchived &&
        !core.demoMode && (core.phase == "connected" || core.phase == "reconnecting") &&
        !core.biometricLocked &&
        !core.activeHost?.id.isNullOrBlank() && !core.tenantId.isNullOrBlank() &&
        core.tenantId == room.tenantId && core.currentActorId().isNotBlank()

// Owned by one authorized Room composition. No saved state, disk or global
// subscription. Only monotonic time, event kinds and salted references survive.
internal class ReplayRecorder(private val clock: () -> Long) {
    private data class Mark(val time: Long, val kind: String, val alias: String = "")
    data class Clip(val start: Long, val input: ReplayInput, val aliases: List<String>)

    private var marks by mutableStateOf(emptyList<Mark>())
    private var salt = ""
    private var watermark: Long? = null
    private var online: Boolean? = null
    private var started = 0L
    var active by mutableStateOf(false)
        private set
    val count get() = marks.size
    val offline get() = marks.lastOrNull { it.kind == "offline" || it.kind == "online" }?.kind == "offline"
    var evidence by mutableStateOf<ReplayEvidence?>(null)
        private set

    fun start() {
        clear()
        started = clock()
        salt = UUID.randomUUID().toString().replace("-", "")
        active = true
    }

    fun clear() {
        marks = emptyList()
        active = false
        evidence = null
        salt = ""
        watermark = null
        online = null
    }

    fun current(): Boolean {
        if (active && clock() - started !in 0L until 300_000L) clear()
        return active
    }

    private fun add(kind: String, alias: String = "") {
        marks = (marks + Mark(clock() - started, kind, alias)).takeLast(64)
        evidence = null
    }

    fun network(available: Boolean) {
        if (!current() || online == available) return
        if (!available || online != null) add(if (available) "online" else "offline")
        online = available
        if (!available) watermark = null
    }

    fun send(latestSeq: Long) {
        if (!current()) return
        add("send")
        watermark = if (online == false) latestSeq else null
    }

    // Observe only new visible own rows. Multiple own devices can post, so
    // users explicitly review the observation window before handing it off.
    fun visible(seq: Long, id: String) {
        if (!current() || online != true || seq <= (watermark ?: return) || id.isBlank()) return
        watermark = seq
        add("seen", alias(id))
    }

    fun alias(messageId: String): String = replayDigest(salt, messageId)

    fun clips(): List<Clip> = marks.indices.mapNotNull { i ->
        val first = marks[i]
        if (first.kind != "offline" || marks.getOrNull(i+1)?.kind != "send" ||
            marks.getOrNull(i+2)?.kind != "online") return@mapNotNull null
        val window = marks.subList(i, i+3) + marks.drop(i+3).takeWhile { it.kind == "seen" }
        val aliases = window.drop(3).map { it.alias }.distinct()
        Clip(first.time, ReplayInput(window.map {
            ReplayEvent((it.time-first.time).toInt(), it.kind, aliases.indexOf(it.alias)+1)
        }), aliases)
    }

    fun project(clip: Clip, anchor: String, run: (ReplayInput) -> ReplayRun) {
        require(current() && clip in clips())
        val result = run(clip.input)
        require(result.counts.size == clip.input.events.size && result.version.isNotBlank())
        if (current()) evidence = ReplayEvidence(salt, anchor, clip.input, result)
    }
}
