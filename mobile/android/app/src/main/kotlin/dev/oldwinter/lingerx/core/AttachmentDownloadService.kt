package dev.oldwinter.lingerx.core

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import dev.oldwinter.lingerx.MainActivity
import dev.oldwinter.lingerx.R

internal data class TransferNotice(val downloaded: Long, val total: Long) {
    val percent get() = if (total > 0) (100.0 * downloaded / total).toInt().coerceIn(0, 100) else 0
}

// A single aggregate limits the system update rate even for concurrent files.
internal class TransferNotices(private val deliver: (TransferNotice?) -> Unit) {
    private var visible: TransferNotice? = null
    private var lastPosted = 0L

    fun update(rows: Collection<AttachmentTransfer>, now: Long, retry: Boolean = false) {
        val active = rows.filter { it.phase.active }
        val next = if (active.isEmpty()) null else TransferNotice(
            downloaded = active.sumOf { it.downloaded },
            total = if (active.any { it.total < 0 }) -1L else active.sumOf { it.total },
        )
        if (visible == next && (!retry || next == null)) return
        if (next != null && visible != null && now - lastPosted < 1000) return
        lastPosted = now
        visible = next
        deliver(next)
    }
}

internal class AttachmentNotifications(context: Context) {
    private val notices = TransferNotices { AttachmentDownloadService.update(context, it) }

    fun update(rows: Collection<AttachmentTransfer>) =
        notices.update(rows, SystemClock.elapsedRealtime(), retry = AttachmentDownloadService.needsStart)
}

// All callbacks run on the main thread. Once Android accepts a start we
// must promote the service even if the last writer finishes before delivery.
internal class TransferServiceState<Service : Any> {
    private var starting = false
    private var running: Service? = null
    var latest: TransferNotice? = null
        private set

    fun update(
        notice: TransferNotice?,
        start: () -> Unit,
        stop: (Service) -> Unit,
        refresh: (Service, TransferNotice) -> Unit,
    ) {
        latest = notice
        if (starting) return
        val service = running
        if (notice == null) {
            if (service != null) {
                clear(service)
                stop(service)
            }
        } else if (service != null) {
            refresh(service, notice)
        } else {
            starting = true
            try {
                start()
            } catch (_: SecurityException) {
                clear()
            } catch (_: IllegalStateException) {
                clear()
            }
        }
    }

    fun onStart(service: Service, promote: (TransferNotice) -> Unit, stop: () -> Unit) {
        val notice = latest
        val promoted = try {
            promote(notice ?: TransferNotice(0, 0))
            true
        } catch (_: SecurityException) {
            false
        } catch (_: IllegalStateException) {
            false
        }
        if (!promoted || notice == null) {
            clear()
            stop()
        } else {
            starting = false
            running = service
        }
    }

    fun clear(service: Service? = null) {
        // A previous instance's onDestroy may arrive after a new start.
        if (service != null && service !== running) return
        running = null
        starting = false
        latest = null
    }
}

class AttachmentDownloadService : Service() {
    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        state.onStart(this, promote = { notice ->
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, getString(R.string.attachment_transfer_channel), NotificationManager.IMPORTANCE_LOW),
            )
            ServiceCompat.startForeground(this, ID, notification(notice), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        }, stop = { stopTransfer(startId) })
        return START_NOT_STICKY
    }

    private fun stopTransfer(startId: Int) {
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        state.clear(this)
        stopTransfer(startId)
    }

    override fun onDestroy() {
        state.clear(this)
        super.onDestroy()
    }

    private fun notification(progress: TransferNotice): Notification {
        val title = getString(R.string.attachment_transfer_channel)
        val tap = PendingIntent.getActivity(
            this, ID, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val transferred = formatAttachmentSize(progress.downloaded)
        val detail = if (progress.total > 0) {
            getString(R.string.attachment_transfer_progress, transferred, formatAttachmentSize(progress.total), progress.percent)
        } else transferred
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_download)
            .setContentTitle(title)
            .setContentText(detail)
            .setContentIntent(tap)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .setSilent(true)
            .setProgress(100, progress.percent, progress.total <= 0)
            .build()
    }

    companion object {
        private const val ID = 27021
        private const val CHANNEL = "attachment_downloads"
        private val state = TransferServiceState<AttachmentDownloadService>()
        internal val needsStart get() = state.latest == null

        internal fun update(context: Context, notice: TransferNotice?) {
            state.update(
                notice,
                start = {
                    val intent = Intent(context, AttachmentDownloadService::class.java)
                    checkNotNull(ContextCompat.startForegroundService(context, intent))
                },
                stop = { service ->
                    service.stopForeground(STOP_FOREGROUND_REMOVE)
                    service.stopSelf()
                },
                refresh = { service, progress ->
                    if (Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(
                            context, Manifest.permission.POST_NOTIFICATIONS,
                        ) == PackageManager.PERMISSION_GRANTED
                    ) {
                        runCatching {
                            context.getSystemService(NotificationManager::class.java).notify(ID, service.notification(progress))
                        }
                    }
                },
            )
        }
    }
}
