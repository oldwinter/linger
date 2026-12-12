package dev.oldwinter.lingerx.core

import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The bridge only keys transient drafts by Room. Never seed another host from that snapshot. */
class ScopedDrafts(
    private val scope: CoroutineScope,
    private val read: (String) -> String?,
    private val write: (String, String) -> Unit,
    private val io: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(1),
) {
    private class Editor {
        val text = mutableStateOf("")
        var revision = 0L
        var save: Job? = null
    }

    private val editors = mutableMapOf<String, Editor>()

    private fun editor(key: String): Editor = editors.getOrPut(key) {
        val editor = Editor()
        scope.launch {
            val restored = withContext(io) { runCatching { read(key) }.getOrNull() }
            if (editor.revision == 0L && restored != null) editor.text.value = restored
        }
        editor
    }

    fun open(key: String): MutableState<String> = editor(key).text

    fun edit(key: String, text: String) {
        val editor = editor(key)
        editor.text.value = text
        editor.revision++
        // Skip queued intermediate keystrokes. A write already in progress finishes before the next one.
        editor.save?.cancel()
        editor.save = scope.launch(io) { runCatching { write(key, text) } }
    }

    fun sending(key: String): (ActionResponseDto) -> Unit {
        val editor = editor(key)
        val original = editor.text.value
        val sentRevision = ++editor.revision
        editor.text.value = ""
        return { result ->
            if (editor.revision == sentRevision) {
                if (result.ok) edit(key, "") else editor.text.value = original
            }
        }
    }
}

internal fun draftKey(target: String, roomId: String) = "draft." + localKey(target, roomId)
