package dev.oldwinter.lingerx.core

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

internal data class AnswerLine(val prompt: String, val values: List<String>)
internal data class AnswerReceipt(
    val own: Boolean,
    val responder: String?,
    val lines: List<AnswerLine>,
    val note: String?,
)

// The assignee and the author of the original question need not be the responder.
internal fun DecisionCardDto.receipt(viewerId: String): AnswerReceipt? {
    if (kind != "question" || status != "answered") return null
    val questions = (decodeTyped().payload as? DecisionCardPayload.Question)?.questions ?: return null
    val body = answer as? JsonObject ?: return null
    val answers = body["answers"] as? JsonObject ?: return null
    val lines = questions.map { q ->
        val answer = answers[q.id]
        val entries = answer as? JsonArray ?: listOf(answer)
        val values = entries.mapNotNull { value ->
            val raw = (value as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
                ?: return@mapNotNull null
            q.options.find { it.id == raw }?.label?.takeIf { it.isNotBlank() } ?: raw
        }
        AnswerLine(q.prompt, values)
    }
    if (lines.none { it.values.isNotEmpty() }) return null
    return AnswerReceipt(
        own = viewerId.isNotBlank() && viewerId == decidedBy?.id,
        responder = decidedBy?.let { it.displayName.ifBlank { it.id }.takeIf(String::isNotBlank) },
        lines = lines,
        note = (body["comment"] as? JsonPrimitive)?.contentOrNull?.takeIf(String::isNotBlank),
    )
}
