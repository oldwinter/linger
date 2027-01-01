package dev.oldwinter.lingerx.core

import android.content.Intent
import android.net.Uri
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.MutableState
import androidx.core.content.IntentCompat
import java.io.ByteArrayOutputStream
import java.lang.ref.ReferenceQueue
import java.lang.ref.WeakReference
import java.net.URI
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.util.Locale
import java.util.UUID

/** Raw attachment item extracted from an incoming `ACTION_SEND` / `ACTION_SEND_MULTIPLE` intent. */
data class RawSharedAttachment(
    val uriString: String,
    val mimeType: String? = null,
    val displayLabel: String? = null,
)

/** Framework-free representation of an incoming Android share intent for pure policy evaluation. */
data class RawSystemShareInput(
    val action: String?,
    val intentFlags: Int = 0,
    val isRestoredInstance: Boolean = false,
    val mimeType: String? = null,
    val subject: String? = null,
    val text: String? = null,
    val streamUris: List<RawSharedAttachment> = emptyList(),
    val clipUris: List<RawSharedAttachment> = emptyList(),
)

/** Validated, fail-closed `content://` attachment accepted for explicit user review. */
@Immutable
data class SanitizedSharedAttachment(
    val uriString: String,
    val authority: String,
    val mimeType: String,
    val displayLabel: String,
)

/** Sanitized, bounded external share payload staged for explicit room confirmation (NEVER auto-sent). */
@Immutable
data class PendingSystemShare(
    val id: String,
    val subject: String = "",
    val subjectTruncated: Boolean = false,
    val text: String = "",
    val textTruncated: Boolean = false,
    val attachments: List<SanitizedSharedAttachment> = emptyList(),
    val rejectedUriCount: Int = 0,
    val droppedAttachmentCount: Int = 0,
    /** Canonical `(hostId, nativeWorkspaceScope)` owner key bound once shown in an authenticated workspace. */
    val boundOwnerKey: String? = null,
    /** Host ID pinned when staged on a locked/reconnecting host so unlock can NEVER bind a different host (P2-8). */
    val expectedHostId: String? = null,
) {
    val hasText: Boolean get() = subject.isNotBlank() || text.isNotBlank()
    val hasAttachments: Boolean get() = attachments.isNotEmpty()
    val anyTextTruncated: Boolean get() = subjectTruncated || textTruncated

    /** Text placed into the chosen room's composer after explicit confirmation. */
    val combinedComposerText: String
        get() = when {
            subject.isNotBlank() && text.isNotBlank() -> "$subject\n\n$text"
            text.isNotBlank() -> text
            else -> subject
        }
}

/** Strategy selected by the user when merging shared text into an existing room draft. */
enum class SystemShareDraftMergeMode {
    APPEND,
    TRUNCATE_AND_APPEND,
    REPLACE,
}

/** Result of checking whether merging shared text into an existing draft exceeds [ScopedDrafts.DEFAULT_MAX_DRAFT_CHARS]. */
@Immutable
data class DraftMergeEvaluation(
    val existingLength: Int,
    val sharedLength: Int,
    val mergedText: String,
    val wouldOverflow: Boolean,
    val overflowChars: Int,
    val truncatedAppendText: String,
    val replaceText: String,
)

/** Active overflow warning displayed inside [ShareTargetSheet] before clearing a pending share. */
@Immutable
data class SystemShareOverflowPrompt(
    val shareId: String,
    val roomId: String,
    val roomName: String,
    val existingLength: Int,
    val sharedLength: Int,
    val overflowChars: Int,
    val sharedText: String,
)

enum class SharePayloadRejectionReason {
    NOT_SHARE_ACTION,
    LAUNCHED_FROM_HISTORY,
    RESTORED_INSTANCE,
    EMPTY_PAYLOAD,
    ALL_URIS_REJECTED,
}

sealed interface SystemShareParseResult {
    data class Accepted(val payload: PendingSystemShare) : SystemShareParseResult
    data class Rejected(val reason: SharePayloadRejectionReason) : SystemShareParseResult
}

/** Fail-closed presentation decision enforcing biometric lock, startup reconnect, and sign-in boundaries. */
enum class SystemShareGateDecision {
    /** Unlocked and signed in: show the in-app ShareTargetSheet room picker (still never auto-sends). */
    SHOW_PICKER,

    /** Biometric-locked: stash in-memory ONLY, leak zero UI or room names. */
    HOLD_PENDING_LOCKED,

    /** Same-host cold-start reconnect or workspace hydration in flight: hold silently until settled. */
    HOLD_PENDING_RECONNECT,

    /** Signed out, restricted (outside startup reconnect), or workspace-blocked: reject and discard cleanly. */
    REJECT_SIGNED_OUT,

    /** Unlock/reconciliation settled onto a different host than the pinned verifying/active host (P2-8). */
    REJECT_HOST_MISMATCH,
}

/**
 * Tracks explicit user edits strictly by live [MutableState] editor instance identity (`===`)
 * AND maintains a bounded, persist-retired authoritative in-process map of the latest written
 * draft per canonical key (D1 + P1-1 + P2-3).
 *
 * - Every recorded draft is clamped safely to [MAX_DRAFT_CHARS] (`32,768`, surrogate-safe).
 * - Monotonic per-key versions guard send-completion clears (`recordClearIfVersion`) so a
 *   delayed send callback clears the sent draft without wiping newer user typing.
 * - `onPersisted(key, text)` retires shadow entries once disk catches up to the latest write,
 *   and hard LRU bounds ([maxEntries], [maxTotalChars]) cap peak in-memory retention even if
 *   disk flushes lag.
 */
class DraftEditorTouchRegistry(
    private val maxEntries: Int = DEFAULT_MAX_ENTRIES,
    private val maxTotalChars: Long = DEFAULT_MAX_TOTAL_CHARS,
    private val maxDraftChars: Int = MAX_DRAFT_CHARS,
) {
    private data class TrackedDraft(
        val text: String,
        val version: Long,
    )

    private data class InFlightSendGuard(
        val key: String,
        var invalidated: Boolean = false,
    )

    private data class ActiveMergePin(
        var revision: Long,
        var refCount: Int,
        var hasAuthoritativeText: Boolean = false,
        var latestBoundedText: String = "",
    )

    private class KeyedEditorWeakRef(
        val key: String,
        referent: MutableState<String>,
        queue: ReferenceQueue<MutableState<String>>,
    ) : WeakReference<MutableState<String>>(referent, queue)

    private val lock = Any()
    private val refQueue = ReferenceQueue<MutableState<String>>()
    private val refs = HashMap<String, KeyedEditorWeakRef>()
    private val latestKnownDrafts = LinkedHashMap<String, TrackedDraft>(16, 0.75f, true)
    private val latestVersionByKey = LinkedHashMap<String, Long>(16, 0.75f, true)
    // B: Independent, non-evictable in-flight send guards so editing 512+ other keys never evicts a pending send.
    private val inFlightSends = HashMap<Long, InFlightSendGuard>()
    // P1-2: Independent, non-evictable ref-counted active-merge revision pins so edits/evictions
    // during cold share disk IO are ALWAYS detected regardless of LRU evictions or onPersisted retirement.
    private val activeMergePins = HashMap<String, ActiveMergePin>()
    private val maxVersionEntries: Int = maxOf(maxEntries * 4, 512)
    private val refSweepThreshold: Int = maxOf(maxEntries, 128)
    private var totalChars: Long = 0L
    private var nextVersion: Long = 0L
    private var nextSendToken: Long = 0L
    private var nextMergeRevision: Long = 0L

    private fun clampDraft(text: String): String =
        SystemShareIntentPolicy.clampComposerDraft(text, maxDraftChars)

    private fun drainDeadRefsLocked(forceSweep: Boolean = false) {
        while (true) {
            val polled = refQueue.poll() as? KeyedEditorWeakRef ?: break
            if (refs[polled.key] === polled) {
                refs.remove(polled.key)
            }
        }
        if (forceSweep || refs.size > refSweepThreshold) {
            val iter = refs.entries.iterator()
            while (iter.hasNext()) {
                if (iter.next().value.get() == null) {
                    iter.remove()
                }
            }
        }
    }

    private fun invalidateInFlightSendsForKeyLocked(key: String) {
        for (guard in inFlightSends.values) {
            if (guard.key == key) {
                guard.invalidated = true
            }
        }
    }

    private fun bumpActiveMergePinLocked(key: String, authoritativeText: String? = null) {
        activeMergePins[key]?.let { pin ->
            pin.revision = ++nextMergeRevision
            if (authoritativeText != null) {
                pin.hasAuthoritativeText = true
                pin.latestBoundedText = authoritativeText
            } else {
                pin.hasAuthoritativeText = false
                pin.latestBoundedText = ""
            }
        }
    }

    private fun putEntryLocked(key: String, text: String): Long {
        val bounded = clampDraft(text)
        latestKnownDrafts.remove(key)?.let { old ->
            totalChars = (totalChars - old.text.length).coerceAtLeast(0L)
        }
        val ver = ++nextVersion
        latestKnownDrafts[key] = TrackedDraft(text = bounded, version = ver)
        latestVersionByKey[key] = ver
        bumpActiveMergePinLocked(key, authoritativeText = bounded)
        totalChars += bounded.length
        enforceCapLocked()
        return ver
    }

    private fun enforceCapLocked() {
        val iter = latestKnownDrafts.entries.iterator()
        while (latestKnownDrafts.size > 1 &&
            ((maxEntries > 0 && latestKnownDrafts.size > maxEntries) ||
                (maxTotalChars > 0L && totalChars > maxTotalChars)) &&
            iter.hasNext()
        ) {
            val oldest = iter.next()
            totalChars = (totalChars - oldest.value.text.length).coerceAtLeast(0L)
            iter.remove()
        }
        val verIter = latestVersionByKey.entries.iterator()
        while (latestVersionByKey.size > maxVersionEntries && verIter.hasNext()) {
            verIter.next()
            verIter.remove()
        }
    }

    fun markTouched(key: String, editorState: MutableState<String>) {
        if (key.isBlank()) return
        synchronized(lock) {
            drainDeadRefsLocked()
            refs[key] = KeyedEditorWeakRef(key, editorState, refQueue)
        }
    }

    fun recordWrite(key: String, editorState: MutableState<String>, text: String): Long {
        if (key.isBlank()) return 0L
        synchronized(lock) {
            drainDeadRefsLocked()
            invalidateInFlightSendsForKeyLocked(key)
            refs[key] = KeyedEditorWeakRef(key, editorState, refQueue)
            return putEntryLocked(key, text)
        }
    }

    fun recordWrite(key: String, text: String): Long {
        if (key.isBlank()) return 0L
        synchronized(lock) {
            drainDeadRefsLocked()
            invalidateInFlightSendsForKeyLocked(key)
            return putEntryLocked(key, text)
        }
    }

    /**
     * Registers an independent, non-evictable in-flight send guard for [key] (B).
     * Editing 512+ OTHER keys never evicts this guard, while any subsequent write to [key],
     * [clearPrefix], or [clear] immediately invalidates it so fresh typing is never wiped.
     */
    fun beginSend(key: String, editorState: MutableState<String>): Long {
        if (key.isBlank()) return 0L
        synchronized(lock) {
            drainDeadRefsLocked()
            invalidateInFlightSendsForKeyLocked(key)
            refs[key] = KeyedEditorWeakRef(key, editorState, refQueue)
            putEntryLocked(key, "")
            val token = ++nextSendToken
            inFlightSends[token] = InFlightSendGuard(key = key, invalidated = false)
            return token
        }
    }

    /**
     * Completes an in-flight send registered via [beginSend] (B).
     * Returns `true` iff no newer edit/clear invalidated this send before completion.
     * When [succeeded] is `true`, updates `latestKnownDrafts[key] = ""` and clears any untouched
     * reopened [liveEditorState] so stale sent text cannot resurface.
     */
    fun completeSend(
        sendToken: Long,
        succeeded: Boolean,
        liveEditorState: MutableState<String>? = null,
    ): Boolean {
        if (sendToken <= 0L) return false
        var shouldClearUntouchedEditor = false
        synchronized(lock) {
            drainDeadRefsLocked()
            val guard = inFlightSends.remove(sendToken) ?: return false
            if (guard.invalidated) return false
            if (succeeded) {
                putEntryLocked(guard.key, "")
                if (liveEditorState != null) {
                    val trackedLive = refs[guard.key]?.get()
                    if (trackedLive !== liveEditorState) {
                        shouldClearUntouchedEditor = true
                        refs[guard.key] = KeyedEditorWeakRef(guard.key, liveEditorState, refQueue)
                    }
                }
            }
        }
        if (shouldClearUntouchedEditor && liveEditorState != null) {
            liveEditorState.value = ""
        }
        return true
    }

    fun cancelSend(sendToken: Long) {
        if (sendToken <= 0L) return
        synchronized(lock) {
            inFlightSends.remove(sendToken)?.let { guard ->
                bumpActiveMergePinLocked(guard.key)
            }
        }
    }

    /**
     * Returns `true` iff [key] has an active, non-invalidated in-flight send guard (P1-3).
     * Independent of bounded LRU eviction on `latestKnownDrafts` / `latestVersionByKey`, so
     * confirming a share while a send is in flight treats the base draft as authoritative `""`
     * instead of reloading stale `"sent"` text from disk!
     */
    fun hasAuthoritativePendingSendEmpty(key: String): Boolean {
        if (key.isBlank()) return false
        synchronized(lock) {
            return inFlightSends.values.any { it.key == key && !it.invalidated }
        }
    }

    /**
     * Pins a non-evictable per-key edit revision counter while cold share disk hydration is in
     * flight (P1-2). Must be paired with [endMergeRevisionWatch] in a `finally` block.
     */
    fun beginMergeRevisionWatch(key: String): Long {
        if (key.isBlank()) return 0L
        synchronized(lock) {
            val existing = activeMergePins[key]
            if (existing != null) {
                existing.refCount += 1
                return existing.revision
            }
            val initialRev = ++nextMergeRevision
            activeMergePins[key] = ActiveMergePin(revision = initialRev, refCount = 1)
            return initialRev
        }
    }

    fun currentMergeRevision(key: String): Long {
        if (key.isBlank()) return 0L
        synchronized(lock) {
            return activeMergePins[key]?.revision ?: 0L
        }
    }

    /**
     * Returns the exact surrogate-safe bounded text of the latest authoritative write/clear that
     * occurred while an active merge watch was pinned for [key] (P1-3), immune to 64-editor LRU
     * eviction and `onPersisted` retirement. Returns `null` if no authoritative text was recorded
     * since pinning or if a non-text invalidation (`cancelSend`/`clearPrefix`/`clear`) occurred.
     */
    fun pinnedLatestTextIfUpdated(key: String): String? {
        if (key.isBlank()) return null
        synchronized(lock) {
            val pin = activeMergePins[key] ?: return null
            return if (pin.hasAuthoritativeText) pin.latestBoundedText else null
        }
    }

    fun endMergeRevisionWatch(key: String) {
        if (key.isBlank()) return
        synchronized(lock) {
            val pin = activeMergePins[key] ?: return
            pin.refCount -= 1
            if (pin.refCount <= 0) {
                activeMergePins.remove(key)
            }
        }
    }

    fun isCurrentVersion(key: String, expectedVersion: Long): Boolean {
        if (key.isBlank() || expectedVersion <= 0L) return false
        synchronized(lock) {
            return latestVersionByKey[key] == expectedVersion
        }
    }

    /**
     * Clears [key] to `""` ONLY when no newer write has advanced its version past [expectedVersion]
     * (P1-1), even if an intervening write was already retired from [latestKnownDrafts] by [onPersisted].
     * If [liveEditorState] is supplied and was NOT explicitly touched since [expectedVersion]
     * (e.g., an LRU-evicted editor reopened and hydrated stale disk text before send finished),
     * clears that editor's value to `""` and marks it touched so stale text never resurfaces.
     */
    fun recordClearIfVersion(
        key: String,
        expectedVersion: Long,
        liveEditorState: MutableState<String>? = null,
    ): Boolean {
        if (key.isBlank() || expectedVersion <= 0L) return false
        var shouldClearUntouchedEditor = false
        synchronized(lock) {
            drainDeadRefsLocked()
            val curVersion = latestVersionByKey[key]
            if (curVersion != expectedVersion) {
                return false
            }
            putEntryLocked(key, "")
            if (liveEditorState != null) {
                val trackedLive = refs[key]?.get()
                if (trackedLive !== liveEditorState) {
                    shouldClearUntouchedEditor = true
                    refs[key] = KeyedEditorWeakRef(key, liveEditorState, refQueue)
                }
            }
        }
        if (shouldClearUntouchedEditor && liveEditorState != null) {
            liveEditorState.value = ""
        }
        return true
    }

    /**
     * Retires the shadow entry for [key] once disk persistence finishes writing [persistedText],
     * IF AND ONLY IF no newer write changed the in-process value in the meantime (P2-3).
     */
    fun onPersisted(key: String, persistedText: String) {
        if (key.isBlank()) return
        val bounded = clampDraft(persistedText)
        synchronized(lock) {
            drainDeadRefsLocked()
            val cur = latestKnownDrafts[key] ?: return
            if (cur.text == bounded) {
                latestKnownDrafts.remove(key)
                totalChars = (totalChars - cur.text.length).coerceAtLeast(0L)
            }
        }
    }

    fun latestKnownDraft(key: String): String? {
        if (key.isBlank()) return null
        synchronized(lock) {
            return latestKnownDrafts[key]?.text
        }
    }

    fun isTouched(key: String, editorState: MutableState<String>): Boolean {
        if (key.isBlank()) return false
        synchronized(lock) {
            drainDeadRefsLocked()
            val live = refs[key]?.get() ?: return false
            return live === editorState
        }
    }

    /** Explicitly drains [refQueue] and removes any dead strong keys from [refs] (H). */
    fun pruneDeadRefs(): Int = synchronized(lock) {
        val before = refs.size
        drainDeadRefsLocked(forceSweep = true)
        (before - refs.size).coerceAtLeast(0)
    }

    fun clearPrefix(prefix: String) {
        if (prefix.isBlank()) return
        synchronized(lock) {
            drainDeadRefsLocked()
            refs.keys.removeAll { it.startsWith(prefix) }
            latestVersionByKey.keys.removeAll { it.startsWith(prefix) }
            inFlightSends.values.removeAll { it.key.startsWith(prefix) }
            for ((pinKey, pin) in activeMergePins) {
                if (pinKey.startsWith(prefix)) {
                    pin.revision = ++nextMergeRevision
                    pin.hasAuthoritativeText = false
                    pin.latestBoundedText = ""
                }
            }
            val iter = latestKnownDrafts.entries.iterator()
            while (iter.hasNext()) {
                val entry = iter.next()
                if (entry.key.startsWith(prefix)) {
                    totalChars = (totalChars - entry.value.text.length).coerceAtLeast(0L)
                    iter.remove()
                }
            }
        }
    }

    fun clear() {
        synchronized(lock) {
            refs.clear()
            while (refQueue.poll() != null) {
                // Drain queue cleanly.
            }
            latestKnownDrafts.clear()
            latestVersionByKey.clear()
            inFlightSends.clear()
            for (pin in activeMergePins.values) {
                pin.revision = ++nextMergeRevision
                pin.hasAuthoritativeText = false
                pin.latestBoundedText = ""
            }
            totalChars = 0L
        }
    }

    internal fun retainedEntryCount(): Int = synchronized(lock) { latestKnownDrafts.size }
    internal fun retainedCharCount(): Long = synchronized(lock) { totalChars }
    internal fun refsSizeForTest(): Int = synchronized(lock) {
        drainDeadRefsLocked(forceSweep = true)
        refs.size
    }
    internal fun inFlightSendCountForTest(): Int = synchronized(lock) { inFlightSends.size }
    internal fun activeMergePinCountForTest(): Int = synchronized(lock) { activeMergePins.size }

    companion object {
        const val MAX_DRAFT_CHARS: Int = ScopedDrafts.DEFAULT_MAX_DRAFT_CHARS
        const val DEFAULT_MAX_ENTRIES: Int = 128
        const val DEFAULT_MAX_TOTAL_CHARS: Long = 2L * 1024L * 1024L
    }
}

sealed interface ShareDraftHydrationResult {
    data class Ready(val baseDraft: String) : ShareDraftHydrationResult

    /**
     * Emitted when every hydration retry observed a concurrent revision change AND no pinned
     * authoritative text is available — callers MUST abort commit and leave `pendingSystemShare`
     * intact rather than overwriting newer drafts with a known-stale read (P1-3).
     */
    data object StaleConflict : ShareDraftHydrationResult
}

/**
 * Pure, fail-closed policy for external Android `ACTION_SEND` and `ACTION_SEND_MULTIPLE` intents.
 *
 * Security invariants:
 * - Strictly ignores `FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY` and recreated Activity instances.
 * - Sanitizes control/BiDi characters, performs Unicode code-point-safe truncation on BOTH subject
 *   ([MAX_SHARED_SUBJECT_CHARS]) and text ([MAX_SHARED_TEXT_CHARS]) with explicit truncation flags,
 *   and caps attachments to [MAX_SHARED_ATTACHMENTS] (8 items).
 * - Accepts ONLY external `content://` URIs; strictly rejects `file://`, network schemes, path
 *   traversal, and any URI targeting our own applicationId / FileProvider authorities.
 * - Binds displayed shares to `(hostId, nativeWorkspaceScope)` and invalidates immediately if host
 *   or native workspace partition changes.
 * - Never exposes room lists while biometric-locked, reconnecting, or signed out, and NEVER auto-sends.
 */
object SystemShareIntentPolicy {
    const val MAX_SHARED_TEXT_CHARS: Int = 16_384
    const val MAX_SHARED_SUBJECT_CHARS: Int = 256
    const val MAX_SHARED_ATTACHMENTS: Int = 8
    const val MAX_URI_LENGTH: Int = 2_048
    const val MAX_COMPOSER_DRAFT_CHARS: Int = ScopedDrafts.DEFAULT_MAX_DRAFT_CHARS
    const val DEFAULT_OWN_PACKAGE: String = "dev.oldwinter.lingerx.mobile"

    private const val INTERNAL_PACKAGE_PREFIX: String = "dev.oldwinter.lingerx."
    private val SUPPORTED_ACTIONS: Set<String> = setOf(
        Intent.ACTION_SEND,
        Intent.ACTION_SEND_MULTIPLE,
    )

    fun isShareAction(action: String?): Boolean = action != null && action in SUPPORTED_ACTIONS

    /** Extracts raw share fields from an Android [Intent] without performing any I/O. */
    fun extractRawInput(
        intent: Intent,
        isRestoredInstance: Boolean = false,
    ): RawSystemShareInput {
        val action = intent.action
        val mimeType = intent.type
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
            ?: intent.getCharSequenceExtra(Intent.EXTRA_SUBJECT)?.toString()
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)
            ?: intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()

        val streamUris = mutableListOf<RawSharedAttachment>()
        when (action) {
            Intent.ACTION_SEND -> {
                val single = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                if (single != null) {
                    streamUris += RawSharedAttachment(
                        uriString = single.toString(),
                        mimeType = mimeType,
                        displayLabel = single.lastPathSegment,
                    )
                }
            }
            Intent.ACTION_SEND_MULTIPLE -> {
                val list = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                list?.forEach { uri ->
                    if (uri != null) {
                        streamUris += RawSharedAttachment(
                            uriString = uri.toString(),
                            mimeType = mimeType,
                            displayLabel = uri.lastPathSegment,
                        )
                    }
                }
            }
        }

        val clipUris = mutableListOf<RawSharedAttachment>()
        val clip = intent.clipData
        if (clip != null) {
            val clipMime = clip.description?.takeIf { it.mimeTypeCount > 0 }?.getMimeType(0) ?: mimeType
            for (i in 0 until clip.itemCount) {
                val item = clip.getItemAt(i) ?: continue
                val uri = item.uri
                if (uri != null) {
                    clipUris += RawSharedAttachment(
                        uriString = uri.toString(),
                        mimeType = clipMime,
                        displayLabel = uri.lastPathSegment,
                    )
                }
            }
        }

        return RawSystemShareInput(
            action = action,
            intentFlags = intent.flags,
            isRestoredInstance = isRestoredInstance,
            mimeType = mimeType,
            subject = subject,
            text = text,
            streamUris = streamUris,
            clipUris = clipUris,
        )
    }

    /** Parses, sanitizes, and bounds an incoming share payload fail-closed. */
    fun parse(
        input: RawSystemShareInput,
        ownPackageName: String = DEFAULT_OWN_PACKAGE,
        ownAuthorities: Set<String> = emptySet(),
        idFactory: () -> String = { "share_${UUID.randomUUID().toString().replace("-", "").take(12)}" },
    ): SystemShareParseResult {
        if (!isShareAction(input.action)) {
            return SystemShareParseResult.Rejected(SharePayloadRejectionReason.NOT_SHARE_ACTION)
        }
        if (input.isRestoredInstance) {
            return SystemShareParseResult.Rejected(SharePayloadRejectionReason.RESTORED_INSTANCE)
        }
        if ((input.intentFlags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) {
            return SystemShareParseResult.Rejected(SharePayloadRejectionReason.LAUNCHED_FROM_HISTORY)
        }

        val (cleanSubject, subjectTruncated) = sanitizeSingleLineBounded(
            input.subject.orEmpty(),
            MAX_SHARED_SUBJECT_CHARS,
        )
        val (cleanText, textTruncated) = sanitizeMultilineBounded(
            input.text.orEmpty(),
            MAX_SHARED_TEXT_CHARS,
        )

        val candidates = input.streamUris + input.clipUris
        val seenUris = LinkedHashSet<String>()
        val acceptedAttachments = mutableListOf<SanitizedSharedAttachment>()
        var rejectedUriCount = 0
        var droppedAttachmentCount = 0

        for (candidate in candidates) {
            val rawUri = candidate.uriString.trim()
            if (rawUri.isEmpty()) continue
            val validated = validateAttachmentUri(
                rawUri = rawUri,
                fallbackMime = candidate.mimeType ?: input.mimeType,
                displayLabel = candidate.displayLabel,
                ownPackageName = ownPackageName,
                ownAuthorities = ownAuthorities,
            )
            if (validated == null) {
                rejectedUriCount += 1
                continue
            }
            if (!seenUris.add(validated.uriString)) continue
            if (acceptedAttachments.size < MAX_SHARED_ATTACHMENTS) {
                acceptedAttachments += validated
            } else {
                droppedAttachmentCount += 1
            }
        }

        val hasAnyContent = cleanSubject.isNotEmpty() || cleanText.isNotEmpty() || acceptedAttachments.isNotEmpty()
        if (!hasAnyContent) {
            return if (rejectedUriCount > 0) {
                SystemShareParseResult.Rejected(SharePayloadRejectionReason.ALL_URIS_REJECTED)
            } else {
                SystemShareParseResult.Rejected(SharePayloadRejectionReason.EMPTY_PAYLOAD)
            }
        }

        return SystemShareParseResult.Accepted(
            PendingSystemShare(
                id = idFactory(),
                subject = cleanSubject,
                subjectTruncated = subjectTruncated,
                text = cleanText,
                textTruncated = textTruncated,
                attachments = acceptedAttachments,
                rejectedUriCount = rejectedUriCount,
                droppedAttachmentCount = droppedAttachmentCount,
            ),
        )
    }

    /**
     * Validates a single external share URI fail-closed:
     * - Strictly requires `content://` scheme (rejects `file://`, `http://`, `https://`, etc.).
     * - Strictly rejects control/whitespace characters, userinfo (`@`), backslashes, and path traversal.
     * - Strictly rejects authorities belonging to this app's package / FileProvider to prevent
     *   internal-file exfiltration via crafted third-party share intents.
     */
    fun validateAttachmentUri(
        rawUri: String,
        fallbackMime: String? = null,
        displayLabel: String? = null,
        ownPackageName: String = DEFAULT_OWN_PACKAGE,
        ownAuthorities: Set<String> = emptySet(),
    ): SanitizedSharedAttachment? {
        val trimmed = rawUri.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_URI_LENGTH) return null
        if (containsUnsafeUriChars(trimmed)) return null

        val parsed = runCatching { URI(trimmed) }.getOrNull() ?: return null
        val scheme = parsed.scheme?.lowercase(Locale.ROOT).orEmpty()
        if (scheme != "content") return null
        if (parsed.rawUserInfo != null) return null

        val rawAuthority = parsed.rawAuthority?.trim().orEmpty()
        if (rawAuthority.isEmpty() || rawAuthority.contains('@') || rawAuthority.contains(':')) {
            return null
        }
        val authority = rawAuthority.lowercase(Locale.ROOT)
        if (!isValidAuthoritySyntax(authority)) return null
        if (isOwnOrInternalAuthority(authority, ownPackageName, ownAuthorities)) return null

        val rawPath = parsed.rawPath.orEmpty()
        if (hasPathTraversal(rawPath)) return null
        val rawQuery = parsed.rawQuery
        if (!rawQuery.isNullOrEmpty() && hasQueryOrFragmentTraversal(rawQuery)) return null
        val rawFragment = parsed.rawFragment
        if (!rawFragment.isNullOrEmpty() && hasQueryOrFragmentTraversal(rawFragment)) return null

        val safeMime = sanitizeMimeType(fallbackMime)
        val fallbackLabel = rawPath.substringAfterLast('/').takeIf { it.isNotBlank() } ?: authority
        val safeLabel = sanitizeSingleLineBounded(displayLabel.orEmpty(), 96).first
            .ifEmpty { sanitizeSingleLineBounded(fallbackLabel, 96).first.ifEmpty { "Shared item" } }

        return SanitizedSharedAttachment(
            uriString = trimmed,
            authority = authority,
            mimeType = safeMime,
            displayLabel = safeLabel,
        )
    }

    /**
     * Determines whether an accepted external share can open the in-app picker, must be held
     * silently in memory while locked/reconnecting, or must be rejected when signed out / restricted.
     *
     * Note (P2-1): During same-host cold-start reconnect (`isStartupReconnectPending == true`),
     * `restricted` may be transiently `true` while `verifyingHost` settles — hold cleanly without
     * discarding the share or leaking room UI until verification completes or fails.
     */
    fun resolveGateDecision(
        biometricLocked: Boolean,
        restricted: Boolean,
        workspaceBlocked: Boolean,
        isSignedIn: Boolean,
        isStartupPending: Boolean = false,
        isStartupReconnectPending: Boolean = false,
        isKnownTerminalSignedOut: Boolean = false,
        expectedHostId: String? = null,
        readyHostId: String? = null,
    ): SystemShareGateDecision {
        if (workspaceBlocked) {
            return SystemShareGateDecision.REJECT_SIGNED_OUT
        }
        // P2-7: Known terminal expired / unpaired snapshot rejects immediately even before nativeCoreActive == true.
        if (isKnownTerminalSignedOut) {
            return SystemShareGateDecision.REJECT_SIGNED_OUT
        }
        // P2-8: Reject fail-closed if a pending share pinned to verifying/active host A reconciles onto host B.
        val cleanExpected = expectedHostId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanReady = readyHostId?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanExpected != null && cleanReady != null && cleanExpected != cleanReady) {
            return SystemShareGateDecision.REJECT_HOST_MISMATCH
        }
        if (isStartupReconnectPending) {
            return if (biometricLocked) {
                SystemShareGateDecision.HOLD_PENDING_LOCKED
            } else {
                SystemShareGateDecision.HOLD_PENDING_RECONNECT
            }
        }
        if (restricted) {
            return SystemShareGateDecision.REJECT_SIGNED_OUT
        }
        // D8: Reject expired or unpaired sessions immediately even while biometricLocked == true
        // when there is neither a signed-in session nor a pending reconnect/startup hydration.
        if (!isSignedIn && !isStartupPending) {
            return SystemShareGateDecision.REJECT_SIGNED_OUT
        }
        if (biometricLocked) {
            return SystemShareGateDecision.HOLD_PENDING_LOCKED
        }
        if (isStartupPending) {
            return SystemShareGateDecision.HOLD_PENDING_RECONNECT
        }
        return SystemShareGateDecision.SHOW_PICKER
    }

    /**
     * Pins [PendingSystemShare.expectedHostId] to [candidateHostId] when first known (e.g. locked
     * `verifyingHost` or active host), and returns `null` (fail-closed mismatch) if [candidateHostId]
     * differs from an already-pinned host ID (P2-8).
     */
    fun pinExpectedHost(
        share: PendingSystemShare,
        candidateHostId: String?,
    ): PendingSystemShare? {
        val cleanCandidate = candidateHostId?.trim()?.takeIf { it.isNotEmpty() } ?: return share
        val existing = share.expectedHostId?.trim()?.takeIf { it.isNotEmpty() }
        if (existing == null) {
            return share.copy(expectedHostId = cleanCandidate)
        }
        return if (existing == cleanCandidate) share else null
    }

    /**
     * Builds the canonical `(hostId, nativeWorkspaceScope, tenantId, accountId)` binding key for a
     * live authenticated workspace owner so switching hosts OR switching native workspace partitions
     * on the same host strictly invalidates any previously bound share.
     */
    fun buildShareOwnerKey(
        demoMode: Boolean,
        hostId: String?,
        nativeWorkspaceScope: String?,
        tenantId: String?,
        accountId: String?,
    ): String? {
        if (demoMode) return "demo"
        val cleanHost = hostId?.trim().orEmpty()
        if (cleanHost.isEmpty()) return null
        val cleanNative = nativeWorkspaceScope?.trim().orEmpty()
        val cleanTenant = tenantId?.trim().orEmpty()
        val cleanAccount = accountId?.trim().orEmpty()
        if (cleanNative.isEmpty() && (cleanTenant.isEmpty() || cleanAccount.isEmpty())) {
            return null
        }
        return "host:$cleanHost|ws:$cleanNative|t:$cleanTenant|a:$cleanAccount"
    }

    /**
     * Binds an unbound cold-start share to [liveOwnerKey], validates a bound share against
     * [liveOwnerKey], and returns `null` (fail-closed invalidation) if the owner changed.
     */
    fun bindOrValidateOwner(
        share: PendingSystemShare,
        liveOwnerKey: String?,
    ): PendingSystemShare? {
        val cleanLive = liveOwnerKey?.trim().orEmpty()
        if (cleanLive.isEmpty()) return null
        val bound = share.boundOwnerKey?.trim().orEmpty()
        if (bound.isEmpty()) {
            return share.copy(boundOwnerKey = cleanLive)
        }
        return if (bound == cleanLive) share else null
    }

    /** Returns `true` when [share] is already bound to a different owner than [liveOwnerKey]. */
    fun hasBoundOwnerMismatch(
        share: PendingSystemShare,
        liveOwnerKey: String?,
    ): Boolean {
        val bound = share.boundOwnerKey?.trim().orEmpty()
        if (bound.isEmpty()) return false
        val cleanLive = liveOwnerKey?.trim().orEmpty()
        return cleanLive.isNotEmpty() && bound != cleanLive
    }

    /**
     * Preserves the user's selected target room across live room list reorders/updates (P1-3).
     * If the selected room disappears or becomes non-writable, clears selection to `null` so
     * Confirm stays disabled until the user explicitly chooses a replacement room.
     */
    fun reconcileSelectedRoomId(
        currentSelection: String?,
        writableRooms: List<RoomListItemDto>,
        initialized: Boolean,
    ): String? {
        if (!initialized) {
            return writableRooms.firstOrNull()?.id
        }
        if (currentSelection == null) return null
        return if (writableRooms.any { it.id == currentSelection }) currentSelection else null
    }

    /** Filters rooms strictly to active, writable destinations eligible for prefill. */
    fun selectWritableRooms(
        rooms: List<RoomListItemDto>,
        canWriteRoom: (String) -> Boolean,
    ): List<RoomListItemDto> = rooms
        .asSequence()
        .filter { room ->
            room.id.isNotBlank() &&
                !room.isArchived &&
                !room.isLeft &&
                room.kind != "thread" &&
                canWriteRoom(room.id)
        }
        .distinctBy { it.id }
        .sortedWith(
            compareByDescending<RoomListItemDto> { it.isPinned }
                .thenByDescending { it.updatedAt }
                .thenBy { it.name.lowercase(Locale.ROOT) },
        )
        .toList()

    /**
     * Resolves writable share target rooms from live [LingerUiState], ensuring transient `busy`,
     * `nativeCoreActive`, `restricted`, and `biometricLocked` transitions immediately update picker
     * eligibility (D4).
     */
    internal fun selectWritableRoomsForState(state: LingerUiState): List<RoomListItemDto> {
        if (state.busy || state.restricted || state.core.biometricLocked) return emptyList()
        return selectWritableRooms(
            rooms = state.roomsScope.rooms,
            canWriteRoom = { rid -> state.canWriteRoom(rid) },
        )
    }

    /**
     * Resolves the canonical draft target directly from a verified live [CoreScopeDto] snapshot
     * (matching [InterfaceModeStore.bind] byte-for-byte without depending on a potentially stale
     * Compose `ModeHost` binding after a same-host native partition switch `alpha -> beta`, D2).
     */
    internal fun canonicalDraftTarget(core: CoreScopeDto): String? {
        if (core.usesWorkspaceContract && !core.demoMode && core.workspaceScope.isNullOrBlank()) {
            return null
        }
        val host = localKey("host", core.activeHost?.id.orEmpty())
        val account = core.modeAccount()
        val owner = account ?: host
        return core.draftTarget(owner)
    }

    /**
     * Resolves the canonical encrypted draft storage key directly from verified live [LingerUiState]
     * (D2), returning `null` if the session is demo, not native, unverified, or cannot write [roomId].
     */
    internal fun canonicalDraftKey(state: LingerUiState, roomId: String): String? {
        if (!state.nativeCoreActive || state.core.demoMode || !state.canWriteRoom(roomId)) return null
        val target = canonicalDraftTarget(state.core) ?: return null
        return draftKey(target, roomId, state.core.activeHost?.id.orEmpty())
    }

    /**
     * Clamps [text] safely to at most [maxDraftChars] (`32,768` by default) without splitting a
     * UTF-16 surrogate pair, matching [ScopedDrafts] byte-for-byte (C).
     */
    fun clampComposerDraft(
        text: String,
        maxDraftChars: Int = MAX_COMPOSER_DRAFT_CHARS,
    ): String {
        if (maxDraftChars <= 0 || text.length <= maxDraftChars) return text
        var end = maxDraftChars
        if (end > 0 && Character.isHighSurrogate(text[end - 1])) end--
        return text.substring(0, end)
    }

    /**
     * Hydrates the target room's persisted draft before merging a system share (D1 + P1-1 + P1-2 + P1-3 + C):
     * - Priority 1: If the current live editor was explicitly touched by the user, return its value.
     * - Priority 2A (P1-3): If [touchRegistry] holds an active non-invalidated in-flight send guard for
     *   [draftKey], return `""` immediately — independent of bounded LRU eviction.
     * - Priority 2B: If [touchRegistry] holds an authoritative in-process `latestKnownDraft` (including `""`),
     *   return it.
     * - Priority 3 (P1-2 + P1-3): Otherwise fall back to cold IO read (serialized on `draftIoDispatcher`),
     *   pinned by a non-evictable per-key edit revision (`beginMergeRevisionWatch`). If the key's edit
     *   revision changes while IO is in flight, NEVER commit the stale read: retry up to 4 attempts,
     *   and on retry exhaustion resolve strictly from `ActiveMergePin.latestBoundedText` if an
     *   authoritative write occurred during the watch, or return [ShareDraftHydrationResult.StaleConflict]
     *   so the caller aborts cleanly without overwriting newer drafts!
     */
    suspend fun resolveHydratedShareDraftResult(
        draftKey: String?,
        openCurrentEditor: () -> MutableState<String>?,
        touchRegistry: DraftEditorTouchRegistry,
        cachedFallback: String = "",
        readPersisted: suspend (String) -> String?,
    ): ShareDraftHydrationResult {
        val boundedFallback = clampComposerDraft(cachedFallback)
        if (draftKey == null) {
            val initialEditor = openCurrentEditor()
            val beforeIoValue = clampComposerDraft(initialEditor?.value.orEmpty())
            return ShareDraftHydrationResult.Ready(beforeIoValue.ifEmpty { boundedFallback })
        }

        touchRegistry.beginMergeRevisionWatch(draftKey)
        try {
            var sawRevisionChange = false
            repeat(MAX_SHARE_HYDRATION_ATTEMPTS) {
                val initialEditor = openCurrentEditor()
                val beforeIoValue = clampComposerDraft(initialEditor?.value.orEmpty())
                val touchedBeforeIo = initialEditor != null && touchRegistry.isTouched(draftKey, initialEditor)
                if (touchedBeforeIo) {
                    return ShareDraftHydrationResult.Ready(beforeIoValue)
                }
                if (touchRegistry.hasAuthoritativePendingSendEmpty(draftKey)) {
                    return ShareDraftHydrationResult.Ready("")
                }
                val knownBeforeIo = touchRegistry.latestKnownDraft(draftKey)
                if (knownBeforeIo != null) {
                    return ShareDraftHydrationResult.Ready(clampComposerDraft(knownBeforeIo))
                }
                if (beforeIoValue.isNotEmpty()) {
                    return ShareDraftHydrationResult.Ready(beforeIoValue)
                }

                val preReadRevision = touchRegistry.currentMergeRevision(draftKey)
                val persisted = clampComposerDraft(runCatching { readPersisted(draftKey) }.getOrNull().orEmpty())

                // Post-IO recheck: touched live editor -> active pending send -> authoritative write.
                val currentEditor = openCurrentEditor()
                if (currentEditor != null && touchRegistry.isTouched(draftKey, currentEditor)) {
                    return ShareDraftHydrationResult.Ready(clampComposerDraft(currentEditor.value))
                }
                if (touchRegistry.hasAuthoritativePendingSendEmpty(draftKey)) {
                    return ShareDraftHydrationResult.Ready("")
                }
                val knownAfterIo = touchRegistry.latestKnownDraft(draftKey)
                if (knownAfterIo != null) {
                    return ShareDraftHydrationResult.Ready(clampComposerDraft(knownAfterIo))
                }
                if (currentEditor != null) {
                    val afterIoValue = clampComposerDraft(currentEditor.value)
                    if (currentEditor !== initialEditor) {
                        if (afterIoValue.isNotEmpty()) {
                            return ShareDraftHydrationResult.Ready(afterIoValue)
                        }
                    } else if (afterIoValue != beforeIoValue && afterIoValue.isNotEmpty()) {
                        return ShareDraftHydrationResult.Ready(afterIoValue)
                    }
                }

                // P1-2: If the key's non-evictable edit revision changed while readPersisted was in flight
                // (e.g. concurrent edit -> 64-editor eviction -> onPersisted retirement before Main resumed),
                // drop this stale read and retry!
                val postReadRevision = touchRegistry.currentMergeRevision(draftKey)
                if (postReadRevision == preReadRevision) {
                    val base = if (sawRevisionChange) persisted else persisted.ifEmpty { boundedFallback }
                    return ShareDraftHydrationResult.Ready(base)
                }
                sawRevisionChange = true
            }

            // P1-3: Retry exhaustion — NEVER fall through and commit a known-stale read!
            // Prefer authoritative in-pin text captured synchronously during the active watch;
            // otherwise abort fail-closed with StaleConflict leaving pendingSystemShare intact!
            val finalEditor = openCurrentEditor()
            if (finalEditor != null && touchRegistry.isTouched(draftKey, finalEditor)) {
                return ShareDraftHydrationResult.Ready(clampComposerDraft(finalEditor.value))
            }
            if (touchRegistry.hasAuthoritativePendingSendEmpty(draftKey)) {
                return ShareDraftHydrationResult.Ready("")
            }
            touchRegistry.latestKnownDraft(draftKey)?.let { known ->
                return ShareDraftHydrationResult.Ready(clampComposerDraft(known))
            }
            touchRegistry.pinnedLatestTextIfUpdated(draftKey)?.let { pinned ->
                return ShareDraftHydrationResult.Ready(clampComposerDraft(pinned))
            }
            return ShareDraftHydrationResult.StaleConflict
        } finally {
            touchRegistry.endMergeRevisionWatch(draftKey)
        }
    }

    suspend fun resolveHydratedShareDraft(
        draftKey: String?,
        openCurrentEditor: () -> MutableState<String>?,
        touchRegistry: DraftEditorTouchRegistry,
        cachedFallback: String = "",
        readPersisted: suspend (String) -> String?,
    ): String = when (
        val res = resolveHydratedShareDraftResult(
            draftKey = draftKey,
            openCurrentEditor = openCurrentEditor,
            touchRegistry = touchRegistry,
            cachedFallback = cachedFallback,
            readPersisted = readPersisted,
        )
    ) {
        is ShareDraftHydrationResult.Ready -> res.baseDraft
        ShareDraftHydrationResult.StaleConflict -> clampComposerDraft(cachedFallback)
    }

    private const val MAX_SHARE_HYDRATION_ATTEMPTS: Int = 4

    /**
     * Merges confirmed shared text into a room's existing unsent draft without clobbering
     * prior user edits (and NEVER triggers an automatic send).
     */
    fun mergeSharedTextIntoDraft(
        existingDraft: String,
        sharedText: String,
    ): String {
        val cleanShared = sharedText.trim()
        if (cleanShared.isEmpty()) return existingDraft
        if (existingDraft.isBlank()) return cleanShared
        val separator = if (existingDraft.endsWith("\n\n")) {
            ""
        } else if (existingDraft.endsWith("\n")) {
            "\n"
        } else {
            "\n\n"
        }
        return existingDraft + separator + cleanShared
    }

    /**
     * Evaluates merging [sharedText] into [existingDraft] against [maxDraftChars] (32,768) so
     * overflow is surfaced explicitly with Truncate & Append / Replace / Copy / Cancel choices
     * rather than silently dropping shared text (P1-1 + P2-3).
     */
    fun evaluateDraftMerge(
        existingDraft: String,
        sharedText: String,
        maxDraftChars: Int = MAX_COMPOSER_DRAFT_CHARS,
    ): DraftMergeEvaluation {
        val cleanShared = sharedText.trim()
        val fullMerged = mergeSharedTextIntoDraft(existingDraft, cleanShared)
        val cap = maxDraftChars.coerceAtLeast(1)
        val overflow = (fullMerged.length - cap).coerceAtLeast(0)
        val truncatedAppend = truncateCodePointSafe(fullMerged, cap).first
        val replaceText = truncateCodePointSafe(cleanShared, cap).first
        return DraftMergeEvaluation(
            existingLength = existingDraft.length,
            sharedLength = cleanShared.length,
            mergedText = fullMerged,
            wouldOverflow = overflow > 0,
            overflowChars = overflow,
            truncatedAppendText = truncatedAppend,
            replaceText = replaceText,
        )
    }

    /** Resolves the exact composer text to write for the user's chosen [SystemShareDraftMergeMode]. */
    fun resolveMergedTextForMode(
        evaluation: DraftMergeEvaluation,
        mode: SystemShareDraftMergeMode,
    ): String = when (mode) {
        SystemShareDraftMergeMode.APPEND -> evaluation.mergedText
        SystemShareDraftMergeMode.TRUNCATE_AND_APPEND -> evaluation.truncatedAppendText
        SystemShareDraftMergeMode.REPLACE -> evaluation.replaceText
    }

    /**
     * Truncates [raw] to at most [maxChars] UTF-16 code units without ever splitting a UTF-16
     * surrogate pair (P3-1). Returns `(truncatedString, wasTruncated)`.
     */
    fun truncateCodePointSafe(raw: String, maxChars: Int): Pair<String, Boolean> {
        val cap = maxChars.coerceAtLeast(0)
        if (raw.length <= cap) return raw to false
        if (cap == 0) return "" to true
        var end = cap
        if (Character.isHighSurrogate(raw[end - 1])) {
            end -= 1
        }
        return raw.substring(0, end) to true
    }

    internal fun isOwnOrInternalAuthority(
        normalizedAuthority: String,
        ownPackageName: String,
        ownAuthorities: Set<String>,
    ): Boolean {
        val cleanPkg = ownPackageName.trim().lowercase(Locale.ROOT)
        if (cleanPkg.isNotEmpty()) {
            if (normalizedAuthority == cleanPkg || normalizedAuthority.startsWith("$cleanPkg.")) {
                return true
            }
            val basePkg = cleanPkg.removeSuffix(".debug")
            if (basePkg.isNotEmpty() && (normalizedAuthority == basePkg || normalizedAuthority.startsWith("$basePkg."))) {
                return true
            }
        }
        if (normalizedAuthority == INTERNAL_PACKAGE_PREFIX.removeSuffix(".") ||
            normalizedAuthority.startsWith(INTERNAL_PACKAGE_PREFIX)
        ) {
            return true
        }
        return ownAuthorities.any { own ->
            val cleanOwn = own.trim().lowercase(Locale.ROOT)
            cleanOwn.isNotEmpty() && (normalizedAuthority == cleanOwn || normalizedAuthority.startsWith("$cleanOwn."))
        }
    }

    private fun isValidAuthoritySyntax(authority: String): Boolean {
        if (authority.isEmpty() || authority.length > 253) return false
        return authority.all { ch ->
            ch in 'a'..'z' || ch in '0'..'9' || ch == '.' || ch == '-' || ch == '_'
        } && !authority.startsWith('.') && !authority.endsWith('.') && !authority.contains("..")
    }

    private const val MAX_PERCENT_DECODE_ROUNDS: Int = 8

    internal fun hasPathTraversal(rawPath: String): Boolean {
        if (rawPath.isEmpty()) return false
        val lower = rawPath.lowercase(Locale.ROOT)
        // Fail closed on encoded dot/backslash/NUL while allowing benign encoded slashes
        // (such as Android SAF DocumentsProvider IDs) and literal %25 filenames via bounded
        // iterative percent-decoding and per-layer segment inspection.
        if (lower.contains("%2e") || lower.contains("%5c") || lower.contains("%00")) {
            return true
        }
        if (hasUnsafePathCharsOrDotSegment(rawPath)) return true

        var current = rawPath
        var round = 0
        while (round < MAX_PERCENT_DECODE_ROUNDS) {
            if (!current.contains('%')) return false
            val decoded = decodePercentUtf8(current, strictAllPercent = round == 0) ?: return true
            if (hasUnsafePathCharsOrDotSegment(decoded)) return true
            if (decoded == current) return false
            current = decoded
            round += 1
        }
        if (current.contains('%')) {
            val next = decodePercentUtf8(current, strictAllPercent = false) ?: return true
            if (next != current || hasUnsafePathCharsOrDotSegment(next)) return true
        }
        return false
    }

    private fun hasQueryOrFragmentTraversal(raw: String): Boolean {
        if (raw.isEmpty()) return false
        if (hasPathTraversal(raw)) return true
        for (pair in raw.split('&')) {
            val eqIdx = pair.indexOf('=')
            if (eqIdx >= 0) {
                if (hasPathTraversal(pair.substring(0, eqIdx)) || hasPathTraversal(pair.substring(eqIdx + 1))) {
                    return true
                }
            } else if (hasPathTraversal(pair)) {
                return true
            }
        }
        // Also inspect decoded & / = boundaries for encoded query-parameter traversal smuggling.
        var current = raw
        var round = 0
        while (round < MAX_PERCENT_DECODE_ROUNDS && current.contains('%')) {
            val decoded = decodePercentUtf8(current, strictAllPercent = round == 0) ?: return true
            if (decoded == current) break
            for (pair in decoded.split('&')) {
                val eqIdx = pair.indexOf('=')
                if (eqIdx >= 0) {
                    if (hasUnsafePathCharsOrDotSegment(pair.substring(0, eqIdx)) ||
                        hasUnsafePathCharsOrDotSegment(pair.substring(eqIdx + 1))
                    ) {
                        return true
                    }
                } else if (hasUnsafePathCharsOrDotSegment(pair)) {
                    return true
                }
            }
            current = decoded
            round += 1
        }
        return false
    }

    private fun hasUnsafePathCharsOrDotSegment(value: String): Boolean {
        for (ch in value) {
            val code = ch.code
            if (code < 0x20 || code in 0x7F..0x9F || ch == '\\' || isBidiOrFormatChar(ch)) {
                return true
            }
        }
        for (segment in value.split('/', '\\')) {
            if (isDotTraversalSegment(segment)) return true
            val firstColon = segment.indexOf(':')
            if (firstColon >= 0) {
                if (isDotTraversalSegment(segment.substring(firstColon + 1))) return true
                val lastColon = segment.lastIndexOf(':')
                if (lastColon != firstColon && isDotTraversalSegment(segment.substring(lastColon + 1))) {
                    return true
                }
            }
        }
        return false
    }

    private fun isDotTraversalSegment(segment: String): Boolean {
        val trimmed = segment.trim()
        return trimmed == "." || trimmed == ".."
    }

    private fun decodePercentUtf8(input: String, strictAllPercent: Boolean): String? {
        val decoder = Charsets.UTF_8.newDecoder()
            .onMalformedInput(CodingErrorAction.REPORT)
            .onUnmappableCharacter(CodingErrorAction.REPORT)
        val out = StringBuilder(input.length)
        val pendingBytes = ByteArrayOutputStream()

        fun flushPendingBytes(): Boolean {
            if (pendingBytes.size() == 0) return true
            val decoded = runCatching {
                decoder.reset()
                decoder.decode(ByteBuffer.wrap(pendingBytes.toByteArray())).toString()
            }.getOrNull() ?: return false
            out.append(decoded)
            pendingBytes.reset()
            return true
        }

        var i = 0
        while (i < input.length) {
            val ch = input[i]
            if (ch == '%') {
                val hasHexPair = i + 2 < input.length &&
                    hexNibble(input[i + 1]) >= 0 &&
                    hexNibble(input[i + 2]) >= 0
                if (hasHexPair) {
                    val hi = hexNibble(input[i + 1])
                    val lo = hexNibble(input[i + 2])
                    pendingBytes.write((hi shl 4) or lo)
                    i += 3
                } else if (strictAllPercent) {
                    return null
                } else {
                    if (!flushPendingBytes()) return null
                    out.append(ch)
                    i += 1
                }
            } else {
                if (!flushPendingBytes()) return null
                out.append(ch)
                i += 1
            }
        }
        if (!flushPendingBytes()) return null
        return out.toString()
    }

    private fun hexNibble(ch: Char): Int = when (ch) {
        in '0'..'9' -> ch.code - '0'.code
        in 'a'..'f' -> ch.code - 'a'.code + 10
        in 'A'..'F' -> ch.code - 'A'.code + 10
        else -> -1
    }

    private fun containsUnsafeUriChars(raw: String): Boolean {
        for (ch in raw) {
            val code = ch.code
            if (code <= 0x20 || code in 0x7F..0x9F || ch == '\\' || isBidiOrFormatChar(ch)) {
                return true
            }
        }
        return false
    }

    private fun sanitizeMimeType(raw: String?): String {
        val cleaned = raw?.trim()?.lowercase(Locale.ROOT).orEmpty()
        if (cleaned.isEmpty() || cleaned == "*/*") return "application/octet-stream"
        val valid = cleaned.length <= 128 &&
            cleaned.indexOf('/') in 1 until (cleaned.length - 1) &&
            cleaned.all { it in 'a'..'z' || it in '0'..'9' || it in "/.-+_" }
        return if (valid) cleaned else "application/octet-stream"
    }

    private fun sanitizeSingleLineBounded(raw: String, maxChars: Int): Pair<String, Boolean> {
        if (raw.isEmpty()) return "" to false
        val cleaned = StringBuilder(raw.length)
        var lastWasSpace = true
        var i = 0
        while (i < raw.length) {
            val cp = Character.codePointAt(raw, i)
            val charCount = Character.charCount(cp)
            val isSingleCharUnsafe = charCount == 1 && run {
                val ch = raw[i]
                val code = ch.code
                code < 0x20 || code in 0x7F..0x9F || isBidiOrFormatChar(ch)
            }
            val isSpace = Character.isWhitespace(cp)
            if (isSingleCharUnsafe || isSpace) {
                if (!lastWasSpace) {
                    cleaned.append(' ')
                    lastWasSpace = true
                }
            } else {
                cleaned.appendCodePoint(cp)
                lastWasSpace = false
            }
            i += charCount
        }
        val trimmed = cleaned.toString().trim()
        val (bounded, truncated) = truncateCodePointSafe(trimmed, maxChars)
        return bounded.trimEnd() to truncated
    }

    private fun sanitizeMultilineBounded(raw: String, maxChars: Int): Pair<String, Boolean> {
        if (raw.isEmpty()) return "" to false
        val normalized = raw.replace("\r\n", "\n").replace('\r', '\n')
        val cleaned = StringBuilder(normalized.length)
        var i = 0
        while (i < normalized.length) {
            val cp = Character.codePointAt(normalized, i)
            val charCount = Character.charCount(cp)
            val unsafe = charCount == 1 && run {
                val ch = normalized[i]
                val code = ch.code
                val allowedControl = ch == '\n' || ch == '\t'
                (!allowedControl && code < 0x20) || code in 0x7F..0x9F || isBidiOrFormatChar(ch)
            }
            if (!unsafe) {
                cleaned.appendCodePoint(cp)
            }
            i += charCount
        }
        val trimmed = cleaned.toString().trim()
        val (bounded, truncated) = truncateCodePointSafe(trimmed, maxChars)
        return bounded.trimEnd() to truncated
    }

    private fun isBidiOrFormatChar(ch: Char): Boolean =
        ch == '\u2028' ||
            ch == '\u2029' ||
            ch == '\uFEFF' ||
            ch == '\u200E' ||
            ch == '\u200F' ||
            ch == '\u061C' ||
            ch in '\u202A'..'\u202E' ||
            ch in '\u2066'..'\u2069'
}
