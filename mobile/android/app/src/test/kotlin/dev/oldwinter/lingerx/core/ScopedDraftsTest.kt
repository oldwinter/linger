package dev.oldwinter.lingerx.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import org.junit.Assert.assertEquals
import org.junit.Assert.assertSame
import org.junit.Test

class ScopedDraftsTest {
    private val disk = mutableMapOf<String, String>()
    private fun create() = ScopedDrafts(
        scope = CoroutineScope(Dispatchers.Unconfined),
        read = disk::get,
        write = { key, text -> disk[key] = text },
        io = Dispatchers.Unconfined,
    )

    @Test
    fun editorSurvivesPreviewAndRestartAndIsolatesTheSameRoomOnTwoHosts() {
        val drafts = create()
        val key = draftKey("studio", "room")
        val other = draftKey("work", "room")
        val editor = drafts.open(key)
        drafts.edit(key, "unsent")
        val session = ModeSession("studio", ModeHistory()) {}
        session.previewExpert()
        session.choose(InterfaceMode.EXPERT)
        assertSame(editor, drafts.open(key))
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
        val late = drafts.sending("room")
        drafts.edit("room", "next")
        late(ActionResponseDto(ok = true))
        assertEquals("next", create().open("room").value)
        drafts.sending("room")(ActionResponseDto(ok = true))
        assertEquals("", create().open("room").value)
    }
}
