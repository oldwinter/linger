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
import android.os.Build
import android.os.SystemClock
import androidx.core.app.NotificationCompat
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

    fun update(rows: Collection<AttachmentTransfer>, now: Long) {
        val active = rows.filter { it.phase.active }
        val next = if (active.isEmpty()) null else TransferNotice(
            downloaded = active.sumOf { it.downloaded },
            total = if (active.any { it.total <= 0 }) 0 else active.sumOf { it.total },
        )
        if (visible == next || next != null && visible != null && now - lastPosted < 1000) return
        lastPosted = now
        visible = next
        deliver(next)
    }
}

internal class AttachmentNotifications(context: Context) {
    private val notices = TransferNotices { AttachmentDownloadService.update(context, it) }

    fun update(rows: Collection<AttachmentTransfer>) = notices.update(rows, SystemClock.elapsedRealtime())
}

class AttachmentDownloadService : Service() {
    override fun onBind(intent: Intent?) = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val notice = latest
        if (notice == null) {
            stopSelf(startId)
            return START_NOT_STICKY
        }
        // A foreground service must supply its notification even when Android
        // 13+ hides it from the drawer because POST_NOTIFICATIONS was denied.
        try {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, getString(R.string.attachment_transfer_channel), NotificationManager.IMPORTANCE_LOW),
            )
            startForeground(ID, notification(notice))
            running = this
        } catch (_: SecurityException) {
            stopSelf(startId)
        } catch (_: IllegalStateException) {
            stopSelf(startId)
        }
        return START_NOT_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        stopSelf()
    }

    override fun onDestroy() {
        if (running === this) running = null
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
        private var running: AttachmentDownloadService? = null
        private var latest: TransferNotice? = null

        internal fun update(context: Context, notice: TransferNotice?) {
            val starting = latest == null
            latest = notice
            val intent = Intent(context, AttachmentDownloadService::class.java)
            if (notice == null) {
                running?.stopForeground(STOP_FOREGROUND_REMOVE)
                running = null
                context.stopService(intent)
            } else if (starting) {
                // Background start restrictions must not abort the Go transfer.
                runCatching { ContextCompat.startForegroundService(context, intent) }
            } else {
                val service = running ?: return
                if (Build.VERSION.SDK_INT >= 33 && ContextCompat.checkSelfPermission(
                        context, Manifest.permission.POST_NOTIFICATIONS,
                    ) != PackageManager.PERMISSION_GRANTED
                ) return
                runCatching {
                    context.getSystemService(NotificationManager::class.java).notify(ID, service.notification(notice))
                }
            }
        }
    }
}
