package dev.oldwinter.lingerx.core

import android.content.Context
import androidx.compose.runtime.MutableState
import androidx.compose.runtime.mutableStateOf
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The bridge only keys transient drafts by Room. Never seed another host from that snapshot.
 * Persists drafts to an isolated encrypted store with debouncing, per-draft & LRU bounds,
 * and explicit memory/disk cleanup on host switch, unpair, and sign-out.
 */
class ScopedDrafts(
    private val scope: CoroutineScope,
    private val read: (String) -> String?,
    private val write: (String, String) -> Unit,
    private val io: CoroutineDispatcher = Dispatchers.IO.limitedParallelism(1),
    private val debounceMs: Long = DEFAULT_DEBOUNCE_MS,
    private val maxDraftChars: Int = DEFAULT_MAX_DRAFT_CHARS,
    private val maxEditors: Int = DEFAULT_MAX_EDITORS,
    private val deletePrefix: (String) -> Unit = {},
    private val clearStorage: () -> Unit = {},
) {
    private class Editor {
        val text = mutableStateOf("")
        var revision = 0L
        var save: Job? = null
        var pendingText: String? = null
    }

    private val lock = Any()
    private val editors = LinkedHashMap<String, Editor>(16, 0.75f, true)
    private val quoteMetaByKey = HashMap<String, PersistedDraftQuoteMeta>()

    private fun quoteMetaKey(key: String): String = "$key.qmeta"

    private fun clampDraft(text: String): String {
        if (maxDraftChars <= 0 || text.length <= maxDraftChars) return text
        var end = maxDraftChars
        if (end > 0 && Character.isHighSurrogate(text[end - 1])) end--
        return text.substring(0, end)
    }

    private fun evictIfNeededLocked(): List<Pair<String, String>> {
        if (maxEditors <= 0 || editors.size < maxEditors) return emptyList()
        val flushed = mutableListOf<Pair<String, String>>()
        val iter = editors.entries.iterator()
        while (editors.size >= maxEditors && iter.hasNext()) {
            val (oldKey, oldEditor) = iter.next()
            oldEditor.save?.cancel()
            oldEditor.save = null
            oldEditor.pendingText?.let { pending ->
                flushed.add(oldKey to pending)
                oldEditor.pendingText = null
            }
            iter.remove()
        }
        return flushed
    }

    private fun persistBatch(items: List<Pair<String, String>>) {
        if (items.isEmpty()) return
        scope.launch(io + NonCancellable) {
            for ((k, v) in items) {
                runCatching { write(k, v) }
            }
        }
    }

    private fun editor(key: String): Editor {
        var created = false
        val flushed: List<Pair<String, String>>
        val editor = synchronized(lock) {
            val existing = editors[key]
            if (existing != null) {
                flushed = emptyList()
                existing
            } else {
                flushed = evictIfNeededLocked()
                created = true
                Editor().also { editors[key] = it }
            }
        }
        persistBatch(flushed)
        if (created) {
            scope.launch {
                val restored = withContext(io) { runCatching { read(key) }.getOrNull() }
                if (restored != null) {
                    val bounded = clampDraft(restored)
                    synchronized(lock) {
                        if (editor.revision == 0L && editors[key] === editor) {
                            editor.text.value = bounded
                        }
                    }
                }
            }
        }
        return editor
    }

    fun open(key: String): MutableState<String> = editor(key).text

    /**
     * Reads the current draft synchronously, falling back to persisted storage when
     * the in-memory editor has not yet been hydrated after an app relaunch.
     */
    fun readDraftSync(key: String): String {
        val current = synchronized(lock) {
            val ed = editors[key]
            if (ed != null && (ed.revision > 0L || ed.text.value.isNotEmpty())) {
                ed.text.value
            } else {
                null
            }
        }
        if (current != null) return current
        val restored = runCatching { read(key) }.getOrNull() ?: return ""
        val bounded = clampDraft(restored)
        val ed = editor(key)
        synchronized(lock) {
            if (ed.revision == 0L && editors[key] === ed) {
                ed.text.value = bounded
            }
        }
        return bounded
    }

    /**
     * Reads persisted quote provenance (`replyTarget` + `inlineQuotes`) for [key],
     * decoding from encrypted storage on cold relaunch if RAM cache is empty.
     */
    fun readQuoteMeta(key: String): PersistedDraftQuoteMeta? {
        synchronized(lock) {
            quoteMetaByKey[key]?.let { return it }
        }
        val raw = runCatching { read(quoteMetaKey(key)) }.getOrNull()
        val decoded = RetractedQuoteGuard.decodeQuoteMeta(raw)
        if (decoded != null) {
            synchronized(lock) {
                quoteMetaByKey[key] = decoded
            }
        }
        return decoded
    }

    /**
     * Persists or clears quote provenance alongside [key] in encrypted storage.
     */
    fun editQuoteMeta(key: String, meta: PersistedDraftQuoteMeta?) {
        val clean = meta?.takeUnless { it.isEmpty() }
        val encoded = if (clean != null) RetractedQuoteGuard.encodeQuoteMeta(clean) else ""
        synchronized(lock) {
            if (clean == null) {
                quoteMetaByKey.remove(key)
            } else {
                quoteMetaByKey[key] = clean
            }
        }
        val mKey = quoteMetaKey(key)
        scope.launch(io + NonCancellable) {
            runCatching { write(mKey, encoded) }
        }
    }

    fun edit(key: String, text: String) {
        val bounded = clampDraft(text)
        val editor = editor(key)
        val job = synchronized(lock) {
            editor.text.value = bounded
            val currentRev = ++editor.revision
            editor.pendingText = bounded
            editor.save?.cancel()
            scope.launch(io, start = CoroutineStart.LAZY) {
                if (debounceMs > 0L) delay(debounceMs)
                runCatching { write(key, bounded) }
                synchronized(lock) {
                    if (editor.revision == currentRev) {
                        editor.pendingText = null
                    }
                }
            }.also { editor.save = it }
        }
        job.start()
    }

    fun sending(key: String): (ActionResponseDto) -> Unit {
        val editor = editor(key)
        val original: String
        val sentRevision: Long
        synchronized(lock) {
            original = editor.text.value
            sentRevision = ++editor.revision
            editor.save?.cancel()
            editor.save = null
            editor.pendingText = null
            editor.text.value = ""
        }
        return { result ->
            var immediateWrite: Pair<String, String>? = null
            synchronized(lock) {
                if (editor.revision == sentRevision) {
                    if (result.ok) {
                        editor.revision++
                        editor.save?.cancel()
                        editor.save = null
                        editor.pendingText = null
                        immediateWrite = key to ""
                    } else {
                        editor.text.value = original
                        if (original.isNotEmpty()) {
                            editor.pendingText = original
                            immediateWrite = key to original
                        }
                    }
                }
            }
            immediateWrite?.let { (k, v) ->
                val clearMeta = result.ok
                if (clearMeta) {
                    synchronized(lock) { quoteMetaByKey.remove(k) }
                }
                scope.launch(io + NonCancellable) {
                    runCatching { write(k, v) }
                    if (clearMeta) {
                        runCatching { write(quoteMetaKey(k), "") }
                    }
                    synchronized(lock) {
                        if (editor.revision == sentRevision) editor.pendingText = null
                    }
                }
            }
        }
    }

    /** Persists all pending debounced drafts immediately without clearing memory. */
    fun flush() {
        val pending = synchronized(lock) {
            val out = mutableListOf<Pair<String, String>>()
            for ((k, editor) in editors) {
                val text = editor.pendingText ?: continue
                editor.save?.cancel()
                editor.save = null
                editor.pendingText = null
                out.add(k to text)
            }
            out
        }
        persistBatch(pending)
    }

    /** Flushes any pending debounced drafts to disk and drops in-memory editor caches. */
    fun clearMemory() {
        val pending = synchronized(lock) {
            val out = mutableListOf<Pair<String, String>>()
            for ((k, editor) in editors) {
                editor.revision++
                editor.save?.cancel()
                editor.save = null
                editor.pendingText?.let { out.add(k to it) }
                editor.pendingText = null
            }
            editors.clear()
            quoteMetaByKey.clear()
            out
        }
        persistBatch(pending)
    }

    /** Cancels and deletes both in-memory and persisted drafts matching [prefix] (e.g. unpaired host). */
    fun clearPrefix(prefix: String) {
        if (prefix.isBlank()) return
        synchronized(lock) {
            val iter = editors.entries.iterator()
            while (iter.hasNext()) {
                val (k, editor) = iter.next()
                if (k.startsWith(prefix)) {
                    editor.revision++
                    editor.save?.cancel()
                    editor.save = null
                    editor.pendingText = null
                    iter.remove()
                }
            }
            quoteMetaByKey.keys.removeAll { it.startsWith(prefix) }
        }
        scope.launch(io + NonCancellable) {
            runCatching { deletePrefix(prefix) }
        }
    }

    /** Cancels and wipes all in-memory and persisted encrypted drafts (e.g. sign-out / disconnect). */
    fun clearAll() {
        synchronized(lock) {
            for (editor in editors.values) {
                editor.revision++
                editor.save?.cancel()
                editor.save = null
                editor.pendingText = null
            }
            editors.clear()
            quoteMetaByKey.clear()
        }
        scope.launch(io + NonCancellable) {
            runCatching { clearStorage() }
        }
    }

    internal fun cachedEditorCount(): Int = synchronized(lock) { editors.size }

    companion object {
        const val DEFAULT_DEBOUNCE_MS = 400L
        const val DEFAULT_MAX_DRAFT_CHARS = 32_768
        const val DEFAULT_MAX_EDITORS = 64

        fun encrypted(context: Context, scope: CoroutineScope): ScopedDrafts {
            val appContext = context.applicationContext
            val store by lazy {
                KeystoreSecretStore(
                    context = appContext,
                    prefsFile = KeystoreSecretStore.DRAFTS_PREFS_FILE,
                    keyAlias = KeystoreSecretStore.DRAFTS_KEY_ALIAS,
                    syncCommit = false,
                )
            }
            val legacyStore by lazy { KeystoreSecretStore(appContext) }
            return ScopedDrafts(
                scope = scope,
                read = { key -> store.get(key)?.decodeToString() },
                write = { key, text ->
                    if (text.isEmpty()) store.delete(key) else store.set(key, text.encodeToByteArray())
                },
                deletePrefix = { prefix -> store.deleteByPrefix(prefix) },
                clearStorage = {
                    store.clearAll()
                    legacyStore.deleteByPrefix("draft.")
                },
            )
        }
    }
}

internal fun hostDraftPrefix(hostId: String): String = "draft.h.${localKey("host", hostId)}."

internal fun draftKey(target: String, roomId: String, hostId: String = ""): String =
    if (hostId.isBlank()) "draft.${localKey(target, roomId)}"
    else "${hostDraftPrefix(hostId)}${localKey(target, roomId)}"
