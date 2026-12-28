package dev.oldwinter.lingerx.ui.screens

import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.runtime.State
import androidx.compose.runtime.snapshotFlow
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.selects.select

/** Observe only the active jump. A preference change must not replay a consumed request. */
internal suspend fun LazyListState.scrollToDestination(reduceMotion: State<Boolean>, index: Int) {
    if (reduceMotion.value) {
        scrollToItem(index)
        return
    }
    coroutineScope {
        val glide = async { animateScrollToItem(index) }
        val reduce = async { snapshotFlow { reduceMotion.value }.first { it } }
        select<Unit> {
            glide.onAwait { reduce.cancel() }
            reduce.onAwait {
                glide.cancelAndJoin()
                scrollToItem(index)
            }
        }
    }
}
