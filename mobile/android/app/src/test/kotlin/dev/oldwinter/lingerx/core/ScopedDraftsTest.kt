package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

class ScopedDraftsTest {
    private val disk = ConcurrentHashMap<String, String>()

    private fun create(
        scope: CoroutineScope = CoroutineScope(Dispatchers.Unconfined),
        debounceMs: Long = 0L,
        maxDraftChars: Int = ScopedDrafts.DEFAULT_MAX_DRAFT_CHARS,
        maxEditors: Int = ScopedDrafts.DEFAULT_MAX_EDITORS,
        writes: AtomicInteger? = null,
    ) = ScopedDrafts(
        scope = scope,
        read = disk::get,
        write = { key, text ->
            writes?.incrementAndGet()
            if (text.isEmpty()) disk.remove(key) else disk[key] = text
        },
        io = Dispatchers.Unconfined,
        debounceMs = debounceMs,
        maxDraftChars = maxDraftChars,
        maxEditors = maxEditors,
        deletePrefix = { prefix -> disk.keys.removeIf { it.startsWith(prefix) } },
        clearStorage = { disk.clear() },
    )

    @Test
    fun editorSurvivesSymmetricHotSwitchAndRestartAndIsolatesTheSameRoomOnTwoHosts() {
        val drafts = create()
        val key = draftKey("studio", "room")
        val other = draftKey("work", "room")
        val editor = drafts.open(key)
        drafts.edit(key, "unsent")
        val session = ModeSession("studio", ModeHistory()) {}
        val targetBefore = session.target
        assertEquals(InterfaceMode.EXPERT, session.toggleMode())
        assertEquals(targetBefore, session.target)
        assertSame(editor, drafts.open(key))
        assertEquals("unsent", drafts.open(key).value)
        assertEquals(InterfaceMode.SIMPLE, session.toggleMode())
        assertEquals(targetBefore, session.target)
        assertSame(editor, drafts.open(key))
        assertEquals("unsent", drafts.open(key).value)
        assertEquals("", drafts.open(other).value)
        drafts.edit(other, "different")
        assertEquals("unsent", create().open(key).value)
        assertEquals("different", create().open(other).value)
    }

    @Test
    fun failedSendRestoresDraftAndLateSuccessCannotClearNewerInput() {
        val drafts = create()
        drafts.edit("room", "first")
        val fail = drafts.sending("room")
        assertEquals("", drafts.open("room").value)
        fail(ActionResponseDto(ok = false))
        assertEquals("first", drafts.open("room").value)
        assertEquals("first", disk["room"])
        val late = drafts.sending("room")
        drafts.edit("room", "next")
        late(ActionResponseDto(ok = true))
        assertEquals("next", create().open("room").value)
        drafts.sending("room")(ActionResponseDto(ok = true))
        assertEquals("", create().open("room").value)
        assertNull(disk["room"])
    }

    @Test
    fun rapidEditsDebounceIntoSingleDiskWrite() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val writes = AtomicInteger(0)
        val drafts = ScopedDrafts(
            scope = scope,
            read = disk::get,
            write = { key, text ->
                writes.incrementAndGet()
                if (text.isEmpty()) disk.remove(key) else disk[key] = text
            },
            io = Dispatchers.Default.limitedParallelism(1),
            debounceMs = 80L,
        )
        try {
            val key = draftKey("studio", "room", hostId = "host_1")
            val state = drafts.open(key)
            repeat(25) { idx ->
                drafts.edit(key, "hello-$idx")
            }
            // UI state reflects latest keystroke immediately while disk writes are debounced.
            assertEquals("hello-24", state.value)
            assertEquals(0, writes.get())

            delay(180L)
            assertEquals(1, writes.get())
            assertEquals("hello-24", disk[key])
        } finally {
            scope.cancel()
        }
    }

    @Test
    fun enforcesSingleDraftCharCapAndLruEditorLimit() {
        val drafts = create(maxDraftChars = 5, maxEditors = 3)
        // Surrogate pair at boundary ("abcd" + "🚀" = 6 UTF-16 chars) must not split high surrogate.
        drafts.edit("k0", "abcd🚀")
        assertEquals("abcd", drafts.open("k0").value)
        assertEquals("abcd", disk["k0"])

        for (i in 1..6) {
            drafts.edit("k$i", "v$i")
        }
        assertTrue("expected bounded LRU cache <= 3, got ${drafts.cachedEditorCount()}", drafts.cachedEditorCount() <= 3)
        // Evicted draft remains persisted on disk and restores on reopen.
        assertEquals("v1", disk["k1"])
        assertEquals("v1", drafts.open("k1").value)
    }

    @Test
    fun clearMemoryFlushesDirtyDraftsWhileUnpairAndSignOutWipeDiskWithoutResurrection() = runBlocking {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
        val drafts = ScopedDrafts(
            scope = scope,
            read = disk::get,
            write = { key, text -> if (text.isEmpty()) disk.remove(key) else disk[key] = text },
            io = Dispatchers.Default.limitedParallelism(1),
            debounceMs = 120L,
            deletePrefix = { prefix -> disk.keys.removeIf { it.startsWith(prefix) } },
            clearStorage = { disk.clear() },
        )
        try {
            val hostAKey = draftKey("target_a", "room_1", hostId = "host_a")
            val hostBKey = draftKey("target_b", "room_1", hostId = "host_b")
            drafts.edit(hostAKey, "draft A")
            drafts.edit(hostBKey, "draft B")

            // Host switch clears in-memory editors after flushing dirty drafts to disk.
            drafts.clearMemory()
            assertEquals(0, drafts.cachedEditorCount())
            delay(60L)
            assertEquals("draft A", disk[hostAKey])
            assertEquals("draft B", disk[hostBKey])

            // Unpairing host_a deletes only host_a drafts (cancelling any pending debounce for host_a).
            drafts.edit(hostAKey, "draft A pending")
            drafts.clearPrefix(hostDraftPrefix("host_a"))
            delay(180L)
            assertNull(disk[hostAKey])
            assertEquals("draft B", disk[hostBKey])

            // Sign-out cancels pending debounced writes and wipes all persisted drafts without resurrection.
            drafts.edit(hostBKey, "draft B pending")
            drafts.clearAll()
            assertEquals(0, drafts.cachedEditorCount())
            delay(180L)
            assertTrue("expected disk empty after clearAll, got $disk", disk.isEmpty())
        } finally {
            scope.cancel()
        }
    }
}
