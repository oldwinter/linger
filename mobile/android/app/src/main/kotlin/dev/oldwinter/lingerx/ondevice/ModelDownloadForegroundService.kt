package dev.oldwinter.lingerx.ondevice

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dev.oldwinter.lingerx.R
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * In-process progress broadcast bridge between [ModelDownloadForegroundService] /
 * [ModelDownloadResumeWorker] and active [OnDeviceController] instances.
 */
object ModelDownloadServiceBus {
    private val listeners = ConcurrentHashMap<String, (ModelDownloadProgress) -> Unit>()

    fun register(id: String, listener: (ModelDownloadProgress) -> Unit) {
        listeners[id] = listener
    }

    fun unregister(id: String) {
        listeners.remove(id)
    }

    fun emit(progress: ModelDownloadProgress) {
        listeners.values.forEach { cb -> runCatching { cb(progress) } }
    }
}

/**
 * Android `dataSync` ForegroundService for resilient 2-25 GB on-device model downloads.
 *
 * Android 15+ (API 35+) enforces a 6-hour rolling quota on `dataSync` foreground services.
 * Overriding [onTimeout] persists active checkpoints, enqueues [ModelDownloadResumeWorker]
 * via WorkManager, and stops the service immediately so Android never throws
 * `ForegroundServiceDidNotStopInTimeException`.
 */
class ModelDownloadForegroundService : Service() {

    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val activeJobs = ConcurrentHashMap<String, Job>()
    private val activeModelIds = ConcurrentHashMap.newKeySet<String>()

    private lateinit var store: LocalChatStore
    private lateinit var storage: OnDeviceModelStorage

    override fun onCreate() {
        super.onCreate()
        store = LocalChatStore(File(applicationContext.filesDir, "ondevice-llm"))
        storage = OnDeviceModelStorage(File(applicationContext.filesDir, "ondevice-llm/models"))
        ensureNotificationChannel(applicationContext)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action.orEmpty()
        val modelId = intent?.getStringExtra(EXTRA_MODEL_ID)?.trim().orEmpty()
        when (action) {
            ACTION_CANCEL -> {
                if (modelId.isNotEmpty()) {
                    activeJobs.remove(modelId)?.cancel()
                    activeModelIds.remove(modelId)
                }
                if (activeJobs.isEmpty()) stopSelf(startId)
                return START_NOT_STICKY
            }
            ACTION_START -> {
                if (modelId.isEmpty()) {
                    if (activeJobs.isEmpty()) stopSelf(startId)
                    return START_NOT_STICKY
                }
                val mirrorName = intent?.getStringExtra(EXTRA_MIRROR).orEmpty()
                val mirror = DownloadMirrorSource.entries.firstOrNull { it.name == mirrorName }
                    ?: DownloadMirrorSource.HUGGINGFACE
                startForegroundCompat(
                    buildNotification(
                        title = getString(R.string.ondevice_download_notif_title),
                        text = getString(R.string.ondevice_download_notif_preparing),
                        progressPct = -1,
                    ),
                )
                launchDownload(modelId, mirror)
                return START_REDELIVER_INTENT
            }
            else -> {
                if (activeJobs.isEmpty()) stopSelf(startId)
                return START_NOT_STICKY
            }
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15+ dataSync FGS timeout: cancel live loops cleanly (preserving `.part` + `.meta.json`
        // checkpoints), hand off every pending model to WorkManager, and stop immediately.
        val pendingIds = activeModelIds.toList()
        activeJobs.values.forEach { it.cancel() }
        activeJobs.clear()
        activeModelIds.clear()

        val cfg = store.loadConfig(DeviceHardwareInspector.inspect(applicationContext))
        for (modelId in pendingIds) {
            enqueueWorkManagerResume(
                context = applicationContext,
                modelId = modelId,
                mirror = cfg.downloadMirror,
                wifiOnly = cfg.wifiOnlyDownloads,
            )
        }
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onDestroy() {
        activeJobs.values.forEach { it.cancel() }
        activeJobs.clear()
        activeModelIds.clear()
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun launchDownload(modelId: String, mirror: DownloadMirrorSource) {
        if (activeJobs.containsKey(modelId)) return
        val spec = OnDeviceModelCatalog.findById(modelId, store.loadImportedModels()) ?: run {
            if (activeJobs.isEmpty()) stopSelf()
            return
        }
        activeModelIds.add(modelId)
        val job = serviceScope.launch {
            try {
                val hw = DeviceHardwareInspector.inspect(applicationContext)
                val cfg = store.loadConfig(hw)
                val policy = DownloadPreflightPolicy(
                    wifiOnly = cfg.wifiOnlyDownloads,
                    pauseOnLowBattery = cfg.pauseOnLowBattery,
                    pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
                )
                storage.downloadModel(
                    spec = spec,
                    mirror = mirror,
                    hardware = hw,
                    preflightPolicy = policy,
                    isMeteredNetwork = OnDeviceModelStorage.isActiveNetworkMetered(applicationContext),
                    onProgress = { progress ->
                        ModelDownloadServiceBus.emit(progress)
                        val pct = progress.fraction?.let { (it * 100f).toInt().coerceIn(0, 100) } ?: -1
                        updateNotification(
                            title = spec.displayName,
                            text = if (progress.verifyingChecksum) {
                                getString(R.string.ondevice_download_notif_verifying)
                            } else {
                                "$pct%"
                            },
                            progressPct = pct,
                        )
                    },
                )
            } catch (_: CancellationException) {
                // Checkpoint preserved on disk in .part + .meta.json.
            } catch (err: Throwable) {
                ModelDownloadServiceBus.emit(
                    ModelDownloadProgress(
                        modelId = modelId,
                        phase = DownloadPhase.FAILED,
                        downloadedBytes = storage.currentDownloadState(spec).downloadedBytes,
                        totalBytes = spec.expectedSizeBytes,
                        errorMessage = err.message ?: "Download failed",
                    ),
                )
            } finally {
                activeJobs.remove(modelId)
                activeModelIds.remove(modelId)
                if (activeJobs.isEmpty()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                }
            }
        }
        activeJobs[modelId] = job
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun updateNotification(title: String, text: String, progressPct: Int) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.notify(NOTIFICATION_ID, buildNotification(title, text, progressPct))
    }

    private fun buildNotification(title: String, text: String, progressPct: Int): Notification =
        NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_town_folder)
            .setContentTitle(title)
            .setContentText(text)
            .setOnlyAlertOnce(true)
            .setOngoing(true)
            .apply {
                if (progressPct in 0..100) {
                    setProgress(100, progressPct, false)
                } else {
                    setProgress(0, 0, true)
                }
            }
            .build()

    companion object {
        const val ACTION_START: String = "dev.oldwinter.lingerx.ondevice.DOWNLOAD_START"
        const val ACTION_CANCEL: String = "dev.oldwinter.lingerx.ondevice.DOWNLOAD_CANCEL"
        const val EXTRA_MODEL_ID: String = "model_id"
        const val EXTRA_MIRROR: String = "mirror"
        const val CHANNEL_ID: String = "lingerx_ondevice_model_downloads"
        private const val NOTIFICATION_ID: Int = 4219

        fun startDownloadIntent(context: Context, modelId: String, mirror: DownloadMirrorSource): Intent =
            Intent(context.applicationContext, ModelDownloadForegroundService::class.java).apply {
                action = ACTION_START
                putExtra(EXTRA_MODEL_ID, modelId)
                putExtra(EXTRA_MIRROR, mirror.name)
            }

        fun cancelDownloadIntent(context: Context, modelId: String): Intent =
            Intent(context.applicationContext, ModelDownloadForegroundService::class.java).apply {
                action = ACTION_CANCEL
                putExtra(EXTRA_MODEL_ID, modelId)
            }

        fun enqueueWorkManagerResume(
            context: Context,
            modelId: String,
            mirror: DownloadMirrorSource,
            wifiOnly: Boolean,
        ) {
            val data = Data.Builder()
                .putString(EXTRA_MODEL_ID, modelId)
                .putString(EXTRA_MIRROR, mirror.name)
                .build()
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(if (wifiOnly) NetworkType.UNMETERED else NetworkType.CONNECTED)
                .setRequiresStorageNotLow(true)
                .build()
            val request = OneTimeWorkRequestBuilder<ModelDownloadResumeWorker>()
                .setInputData(data)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                "ondevice_model_resume_$modelId",
                ExistingWorkPolicy.REPLACE,
                request,
            )
        }

        internal fun ensureNotificationChannel(context: Context) {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            if (nm.getNotificationChannel(CHANNEL_ID) != null) return
            val channel = NotificationChannel(
                CHANNEL_ID,
                context.getString(R.string.ondevice_download_notif_channel),
                NotificationManager.IMPORTANCE_LOW,
            )
            nm.createNotificationChannel(channel)
        }
    }
}

/**
 * WorkManager continuation worker scheduled by [ModelDownloadForegroundService.onTimeout]
 * so multi-gigabyte model downloads resume transparently from their saved `.part` + ETag
 * checkpoints after an Android 15+ `dataSync` FGS timeout.
 */
class ModelDownloadResumeWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val modelId = inputData.getString(ModelDownloadForegroundService.EXTRA_MODEL_ID)?.trim().orEmpty()
        if (modelId.isEmpty()) return Result.failure()
        val mirrorName = inputData.getString(ModelDownloadForegroundService.EXTRA_MIRROR).orEmpty()
        val mirror = DownloadMirrorSource.entries.firstOrNull { it.name == mirrorName }
            ?: DownloadMirrorSource.HUGGINGFACE

        val store = LocalChatStore(File(applicationContext.filesDir, "ondevice-llm"))
        val storage = OnDeviceModelStorage(File(applicationContext.filesDir, "ondevice-llm/models"))
        val spec = OnDeviceModelCatalog.findById(modelId, store.loadImportedModels()) ?: return Result.failure()

        return try {
            val hw = DeviceHardwareInspector.inspect(applicationContext)
            val cfg = store.loadConfig(hw)
            storage.downloadModel(
                spec = spec,
                mirror = mirror,
                hardware = hw,
                preflightPolicy = DownloadPreflightPolicy(
                    wifiOnly = cfg.wifiOnlyDownloads,
                    pauseOnLowBattery = cfg.pauseOnLowBattery,
                    pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
                ),
                isMeteredNetwork = OnDeviceModelStorage.isActiveNetworkMetered(applicationContext),
                onProgress = { progress -> ModelDownloadServiceBus.emit(progress) },
            )
            Result.success()
        } catch (_: CancellationException) {
            Result.retry()
        } catch (_: Throwable) {
            Result.retry()
        }
    }
}
