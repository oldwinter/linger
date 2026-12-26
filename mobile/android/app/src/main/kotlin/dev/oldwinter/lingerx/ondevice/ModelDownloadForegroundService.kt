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
import androidx.core.content.ContextCompat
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
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Structured command dispatched to [ModelDownloadForegroundService].
 */
data class ModelDownloadCommand(
    val action: String,
    val modelId: String,
    val mirror: DownloadMirrorSource? = null,
    val allowMeteredOnce: Boolean = false,
)

/**
 * Authoritative download dispatcher contract used by [OnDeviceController].
 * Production Android code uses [AndroidModelDownloadDispatcher] to start/cancel
 * [ModelDownloadForegroundService] and cancel queued [ModelDownloadResumeWorker] jobs;
 * JVM unit tests inject a recording implementation without requiring an Android runtime.
 */
interface ModelDownloadDispatcher {
    fun startDownload(modelId: String, mirror: DownloadMirrorSource)
    fun startDownload(modelId: String, mirror: DownloadMirrorSource, allowMeteredOnce: Boolean) {
        startDownload(modelId, mirror)
    }
    fun cancelDownload(modelId: String)

    /**
     * Cancels any active download and atomically discards partial `.part`/`.meta.json` artifacts
     * via the download service coordinator.
     *
     * @return `true` if a live service/coordinator accepted ownership of cancellation and partial
     * cleanup; `false` if the caller should fall back to local cleanup.
     */
    fun discardDownload(modelId: String): Boolean {
        cancelDownload(modelId)
        return false
    }
}

/**
 * Default Android implementation dispatching model download start/cancel/discard commands to
 * [ModelDownloadForegroundService] via [ContextCompat.startForegroundService] / [Context.startService]
 * and clearing queued WorkManager continuations on cancel or discard.
 */
class AndroidModelDownloadDispatcher internal constructor(
    private val foregroundStarter: (ModelDownloadCommand) -> Unit,
    private val serviceStarter: (ModelDownloadCommand) -> Unit,
    private val workCanceller: (String) -> Unit,
) : ModelDownloadDispatcher {

    constructor(appContext: Context) : this(
        foregroundStarter = { cmd ->
            val intent = ModelDownloadForegroundService.toIntent(appContext, cmd)
            ContextCompat.startForegroundService(appContext, intent)
        },
        serviceStarter = { cmd ->
            val intent = ModelDownloadForegroundService.toIntent(appContext, cmd)
            checkNotNull(appContext.startService(intent)) {
                "ModelDownloadForegroundService could not be started for ${cmd.action}"
            }
        },
        workCanceller = { modelId -> ModelDownloadForegroundService.cancelWorkManagerResume(appContext, modelId) },
    )

    override fun startDownload(modelId: String, mirror: DownloadMirrorSource) {
        startDownload(modelId, mirror, allowMeteredOnce = false)
    }

    override fun startDownload(modelId: String, mirror: DownloadMirrorSource, allowMeteredOnce: Boolean) {
        foregroundStarter(ModelDownloadForegroundService.startDownloadCommand(modelId, mirror, allowMeteredOnce))
    }

    override fun cancelDownload(modelId: String) {
        runCatching { workCanceller(modelId) }
        runCatching { serviceStarter(ModelDownloadForegroundService.cancelDownloadCommand(modelId)) }
    }

    override fun discardDownload(modelId: String): Boolean {
        runCatching { workCanceller(modelId) }
        return runCatching {
            serviceStarter(ModelDownloadForegroundService.discardDownloadCommand(modelId))
            true
        }.getOrDefault(false)
    }
}

/**
 * In-process shared progress repository and broadcast bridge between
 * [ModelDownloadForegroundService] / [ModelDownloadResumeWorker] and active
 * [OnDeviceController] instances so UI state survives controller recreation.
 */
object ModelDownloadServiceBus {
    private val listeners = ConcurrentHashMap<String, (ModelDownloadProgress) -> Unit>()
    private val latestProgress = ConcurrentHashMap<String, ModelDownloadProgress>()

    fun register(id: String, listener: (ModelDownloadProgress) -> Unit) {
        listeners[id] = listener
    }

    fun unregister(id: String) {
        listeners.remove(id)
    }

    fun emit(progress: ModelDownloadProgress) {
        latestProgress[progress.modelId] = progress
        listeners.values.forEach { cb -> runCatching { cb(progress) } }
    }

    fun current(modelId: String): ModelDownloadProgress? = latestProgress[modelId]

    fun snapshot(): Map<String, ModelDownloadProgress> = latestProgress.toMap()

    fun isActive(modelId: String): Boolean = latestProgress[modelId]?.phase == DownloadPhase.DOWNLOADING

    fun clear(modelId: String) {
        latestProgress.remove(modelId)
    }

    internal fun clearStateForTesting() {
        latestProgress.clear()
    }
}

/**
 * Pure JVM-testable lifecycle coordinator backing [ModelDownloadForegroundService].
 * Owns per-model download jobs, cancellation, and Android 15+ `dataSync` timeout handoff
 * to [ModelDownloadResumeWorker].
 */
internal class ModelDownloadServiceCoordinator(
    private val scope: CoroutineScope,
    private val store: LocalChatStore,
    private val storage: OnDeviceModelStorage,
    private val hardwareProvider: () -> DeviceHardwareProfile,
    private val isMeteredNetworkProvider: () -> Boolean,
    private val enqueueResume: (modelId: String, mirror: DownloadMirrorSource, wifiOnly: Boolean) -> Unit,
    private val cancelResume: (modelId: String) -> Unit,
    private val onNotificationUpdate: (spec: OnDeviceModelSpec, progress: ModelDownloadProgress) -> Unit = { _, _ -> },
    private val onIdleStop: () -> Unit = {},
    private val downloadRunner: suspend (
        spec: OnDeviceModelSpec,
        mirror: DownloadMirrorSource,
        hardware: DeviceHardwareProfile,
        policy: DownloadPreflightPolicy,
        isMetered: Boolean,
        onProgress: (ModelDownloadProgress) -> Unit,
    ) -> File = { spec, mirror, hw, policy, isMetered, onProgress ->
        storage.downloadModel(
            spec = spec,
            mirror = mirror,
            hardware = hw,
            preflightPolicy = policy,
            isMeteredNetwork = isMetered,
            onProgress = onProgress,
        )
    },
    private val enqueueResumeWithOverride: (
        (modelId: String, mirror: DownloadMirrorSource, wifiOnly: Boolean, allowMeteredOnce: Boolean) -> Unit
    )? = null,
    private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
) {
    private val stateLock = Any()
    private val activeJobs = ConcurrentHashMap<String, Job>()
    private val cancellingJobs = ConcurrentHashMap<String, Job>()
    private val activeMirrors = ConcurrentHashMap<String, DownloadMirrorSource>()
    private val activeAllowMeteredOnce = ConcurrentHashMap<String, Boolean>()
    private val discardingIds = ConcurrentHashMap.newKeySet<String>()
    private val activeDiscardJobs = ConcurrentHashMap<String, Job>()
    private val idleStopped = AtomicBoolean(true)

    fun hasActiveDownloads(): Boolean = activeJobs.isNotEmpty() || activeDiscardJobs.isNotEmpty()

    fun startDownload(
        modelId: String,
        mirror: DownloadMirrorSource,
        allowMeteredOnce: Boolean = false,
    ): Boolean {
        val cleanId = modelId.trim()
        if (cleanId.isEmpty()) {
            stopIfIdle()
            return false
        }
        if (cleanId in discardingIds) return false
        if (activeJobs.containsKey(cleanId)) return true
        val spec = OnDeviceModelCatalog.findById(cleanId, store.loadImportedModels())
        if (spec == null) {
            stopIfIdle()
            return false
        }

        lateinit var job: Job
        job = scope.launch(start = CoroutineStart.LAZY) {
            try {
                val hw = runCatching { hardwareProvider() }.getOrDefault(DeviceHardwareProfile())
                val cfg = store.loadConfig(hw)
                val policy = DownloadPreflightPolicy(
                    wifiOnly = cfg.wifiOnlyDownloads && !allowMeteredOnce,
                    pauseOnLowBattery = cfg.pauseOnLowBattery,
                    pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
                )
                downloadRunner(
                    spec,
                    mirror,
                    hw,
                    policy,
                    isMeteredNetworkProvider(),
                ) { progress ->
                    if (cleanId !in discardingIds) {
                        ModelDownloadServiceBus.emit(progress)
                        onNotificationUpdate(spec, progress)
                    }
                }
            } catch (_: CancellationException) {
                // Checkpoint preserved on disk in .part + .meta.json unless discarded.
                if (cleanId !in discardingIds) {
                    ModelDownloadServiceBus.emit(storage.currentDownloadState(spec))
                }
            } catch (err: Throwable) {
                if (cleanId !in discardingIds) {
                    ModelDownloadServiceBus.emit(
                        ModelDownloadProgress(
                            modelId = cleanId,
                            phase = DownloadPhase.FAILED,
                            downloadedBytes = storage.currentDownloadState(spec).downloadedBytes,
                            totalBytes = spec.expectedSizeBytes,
                            errorMessage = err.message ?: "Download failed",
                        ),
                    )
                }
            } finally {
                synchronized(stateLock) {
                    if (activeJobs.remove(cleanId, job)) {
                        activeMirrors.remove(cleanId)
                        activeAllowMeteredOnce.remove(cleanId)
                    }
                    cancellingJobs.remove(cleanId, job)
                }
                stopIfIdle()
            }
        }
        val accepted = synchronized(stateLock) {
            if (cleanId in discardingIds) {
                false
            } else {
                val previous = activeJobs.putIfAbsent(cleanId, job)
                if (previous != null) {
                    null
                } else {
                    idleStopped.set(false)
                    activeMirrors[cleanId] = mirror
                    activeAllowMeteredOnce[cleanId] = allowMeteredOnce
                    true
                }
            }
        }
        return when (accepted) {
            true -> {
                job.start()
                true
            }
            null -> {
                job.cancel()
                true
            }
            false -> {
                job.cancel()
                false
            }
        }
    }

    fun cancelDownload(modelId: String) {
        val cleanId = modelId.trim()
        if (cleanId.isNotEmpty()) {
            runCatching { cancelResume(cleanId) }
            val existing: Job?
            val isDiscarding: Boolean
            synchronized(stateLock) {
                isDiscarding = cleanId in discardingIds
                existing = activeJobs.remove(cleanId)
                if (existing != null) {
                    cancellingJobs[cleanId] = existing
                }
                activeMirrors.remove(cleanId)
                activeAllowMeteredOnce.remove(cleanId)
            }
            existing?.cancel()
            if (!isDiscarding) {
                val spec = OnDeviceModelCatalog.findById(cleanId, store.loadImportedModels())
                if (spec != null) {
                    ModelDownloadServiceBus.emit(storage.currentDownloadState(spec))
                } else {
                    ModelDownloadServiceBus.clear(cleanId)
                }
            }
        }
        stopIfIdle()
    }

    /**
     * Cancels any live download for [modelId], waits until the active coroutine has exited and
     * closed file handles, deletes partial `.part`/`.meta.json`/incomplete bundle files on IO,
     * suppresses intermediate `DOWNLOADING`/`PAUSED`/`FAILED` emissions, and emits a clean final
     * `NOT_DOWNLOADED` state before allowing the service to stop.
     */
    fun discardDownload(modelId: String): Job? {
        val cleanId = modelId.trim()
        if (cleanId.isEmpty()) {
            stopIfIdle()
            return null
        }
        runCatching { cancelResume(cleanId) }

        val existingDownload: Job?
        val lingeringCancelled: Job?
        lateinit var discardJob: Job
        synchronized(stateLock) {
            discardingIds.add(cleanId)
            idleStopped.set(false)
            existingDownload = activeJobs.remove(cleanId)
            lingeringCancelled = cancellingJobs.remove(cleanId)
            activeMirrors.remove(cleanId)
            activeAllowMeteredOnce.remove(cleanId)
            val alreadyDiscarding = activeDiscardJobs[cleanId]
            if (alreadyDiscarding != null && alreadyDiscarding.isActive) {
                return alreadyDiscarding
            }
            discardJob = scope.launch(start = CoroutineStart.LAZY) {
                try {
                    existingDownload?.cancelAndJoin()
                    if (lingeringCancelled != null && lingeringCancelled !== existingDownload) {
                        lingeringCancelled.cancelAndJoin()
                    }
                    val spec = OnDeviceModelCatalog.findById(cleanId, store.loadImportedModels())
                    if (spec != null) {
                        withContext(ioDispatcher) {
                            storage.discardPartialDownload(spec)
                        }
                        ModelDownloadServiceBus.emit(storage.currentDownloadState(spec))
                    } else {
                        ModelDownloadServiceBus.clear(cleanId)
                    }
                } finally {
                    synchronized(stateLock) {
                        activeMirrors.remove(cleanId)
                        activeAllowMeteredOnce.remove(cleanId)
                        discardingIds.remove(cleanId)
                        activeDiscardJobs.remove(cleanId, discardJob)
                    }
                    stopIfIdle()
                }
            }
            activeDiscardJobs[cleanId] = discardJob
        }
        discardJob.start()
        return discardJob
    }

    /**
     * Handles Android 15+ `dataSync` FGS timeout: cancels live loops cleanly (preserving
     * `.part` + `.meta.json` checkpoints), hands off every active model to WorkManager
     * with its active mirror and Wi-Fi policy, and stops the foreground service immediately.
     */
    fun handleTimeout() {
        val pending: List<Triple<String, DownloadMirrorSource, Boolean>>
        val jobs: List<Job>
        synchronized(stateLock) {
            pending = activeMirrors.entries.map {
                Triple(it.key, it.value, activeAllowMeteredOnce[it.key] == true)
            }
            jobs = activeJobs.values.toList()
            activeJobs.clear()
            activeMirrors.clear()
            activeAllowMeteredOnce.clear()
        }
        jobs.forEach { it.cancel() }

        val hw = runCatching { hardwareProvider() }.getOrDefault(DeviceHardwareProfile())
        val cfg = store.loadConfig(hw)
        for ((modelId, mirror, allowMeteredOnce) in pending) {
            val v2 = enqueueResumeWithOverride
            if (v2 != null) {
                v2(modelId, mirror, cfg.wifiOnlyDownloads, allowMeteredOnce)
            } else {
                enqueueResume(modelId, mirror, cfg.wifiOnlyDownloads && !allowMeteredOnce)
            }
        }
        stopIfIdle()
    }

    fun destroy() {
        val jobs: List<Job>
        val discards: List<Job>
        synchronized(stateLock) {
            jobs = activeJobs.values.toList()
            discards = activeDiscardJobs.values.toList()
            activeJobs.clear()
            cancellingJobs.clear()
            activeMirrors.clear()
            activeAllowMeteredOnce.clear()
            activeDiscardJobs.clear()
            discardingIds.clear()
        }
        jobs.forEach { it.cancel() }
        discards.forEach { it.cancel() }
    }

    private fun stopIfIdle() {
        val shouldStop = synchronized(stateLock) {
            activeJobs.isEmpty() && activeDiscardJobs.isEmpty() && idleStopped.compareAndSet(false, true)
        }
        if (shouldStop) {
            onIdleStop()
        }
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
    private lateinit var coordinator: ModelDownloadServiceCoordinator

    override fun onCreate() {
        super.onCreate()
        val store = LocalChatStore(File(applicationContext.filesDir, "ondevice-llm"))
        val storage = OnDeviceModelStorage(File(applicationContext.filesDir, "ondevice-llm/models"))
        ensureNotificationChannel(applicationContext)
        coordinator = ModelDownloadServiceCoordinator(
            scope = serviceScope,
            store = store,
            storage = storage,
            hardwareProvider = { DeviceHardwareInspector.inspect(applicationContext) },
            isMeteredNetworkProvider = { OnDeviceModelStorage.isActiveNetworkMetered(applicationContext) },
            enqueueResume = { modelId, mirror, wifiOnly ->
                enqueueWorkManagerResume(
                    context = applicationContext,
                    modelId = modelId,
                    mirror = mirror,
                    wifiOnly = wifiOnly,
                    allowMeteredOnce = false,
                )
            },
            enqueueResumeWithOverride = { modelId, mirror, wifiOnly, allowMeteredOnce ->
                enqueueWorkManagerResume(
                    context = applicationContext,
                    modelId = modelId,
                    mirror = mirror,
                    wifiOnly = wifiOnly,
                    allowMeteredOnce = allowMeteredOnce,
                )
            },
            cancelResume = { modelId -> cancelWorkManagerResume(applicationContext, modelId) },
            onNotificationUpdate = { spec, progress ->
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
            onIdleStop = {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            },
        )
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action.orEmpty()
        val modelId = intent?.getStringExtra(EXTRA_MODEL_ID)?.trim().orEmpty()
        when (action) {
            ACTION_CANCEL -> {
                coordinator.cancelDownload(modelId)
                if (!coordinator.hasActiveDownloads()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf(startId)
                }
                return START_NOT_STICKY
            }
            ACTION_DISCARD -> {
                coordinator.discardDownload(modelId)
                if (!coordinator.hasActiveDownloads()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf(startId)
                }
                return START_NOT_STICKY
            }
            ACTION_START -> {
                // Always enter foreground promptly when started via startForegroundService.
                startForegroundCompat(
                    buildNotification(
                        title = getString(R.string.ondevice_download_notif_title),
                        text = getString(R.string.ondevice_download_notif_preparing),
                        progressPct = -1,
                    ),
                )
                if (modelId.isEmpty()) {
                    if (!coordinator.hasActiveDownloads()) {
                        stopForeground(STOP_FOREGROUND_REMOVE)
                        stopSelf(startId)
                    }
                    return START_NOT_STICKY
                }
                val mirrorName = intent?.getStringExtra(EXTRA_MIRROR).orEmpty()
                val mirror = DownloadMirrorSource.entries.firstOrNull { it.name == mirrorName }
                    ?: DownloadMirrorSource.HUGGINGFACE
                val allowMeteredOnce = intent?.getBooleanExtra(EXTRA_ALLOW_METERED_ONCE, false) == true
                if (!coordinator.startDownload(modelId, mirror, allowMeteredOnce) && !coordinator.hasActiveDownloads()) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf(startId)
                    return START_NOT_STICKY
                }
                return START_REDELIVER_INTENT
            }
            else -> {
                if (!coordinator.hasActiveDownloads()) stopSelf(startId)
                return START_NOT_STICKY
            }
        }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        coordinator.handleTimeout()
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf(startId)
    }

    override fun onDestroy() {
        if (::coordinator.isInitialized) {
            coordinator.destroy()
        }
        serviceScope.cancel()
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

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
        const val ACTION_DISCARD: String = "dev.oldwinter.lingerx.ondevice.DOWNLOAD_DISCARD"
        const val EXTRA_MODEL_ID: String = "model_id"
        const val EXTRA_MIRROR: String = "mirror"
        const val EXTRA_ALLOW_METERED_ONCE: String = "allow_metered_once"
        const val CHANNEL_ID: String = "lingerx_ondevice_model_downloads"
        private const val NOTIFICATION_ID: Int = 4219

        fun startDownloadCommand(
            modelId: String,
            mirror: DownloadMirrorSource,
            allowMeteredOnce: Boolean = false,
        ): ModelDownloadCommand =
            ModelDownloadCommand(
                action = ACTION_START,
                modelId = modelId,
                mirror = mirror,
                allowMeteredOnce = allowMeteredOnce,
            )

        fun cancelDownloadCommand(modelId: String): ModelDownloadCommand =
            ModelDownloadCommand(action = ACTION_CANCEL, modelId = modelId)

        fun discardDownloadCommand(modelId: String): ModelDownloadCommand =
            ModelDownloadCommand(action = ACTION_DISCARD, modelId = modelId)

        fun toIntent(context: Context, command: ModelDownloadCommand): Intent =
            Intent(context.applicationContext, ModelDownloadForegroundService::class.java).apply {
                action = command.action
                putExtra(EXTRA_MODEL_ID, command.modelId)
                if (command.mirror != null) {
                    putExtra(EXTRA_MIRROR, command.mirror.name)
                }
                if (command.allowMeteredOnce) {
                    putExtra(EXTRA_ALLOW_METERED_ONCE, true)
                }
            }

        fun startDownloadIntent(
            context: Context,
            modelId: String,
            mirror: DownloadMirrorSource,
            allowMeteredOnce: Boolean = false,
        ): Intent =
            toIntent(context, startDownloadCommand(modelId, mirror, allowMeteredOnce))

        fun cancelDownloadIntent(context: Context, modelId: String): Intent =
            toIntent(context, cancelDownloadCommand(modelId))

        fun discardDownloadIntent(context: Context, modelId: String): Intent =
            toIntent(context, discardDownloadCommand(modelId))

        fun workNameFor(modelId: String): String = "ondevice_model_resume_$modelId"

        fun cancelWorkManagerResume(context: Context, modelId: String) {
            runCatching {
                WorkManager.getInstance(context.applicationContext).cancelUniqueWork(workNameFor(modelId))
            }
        }

        internal fun buildResumeWorkInputData(
            modelId: String,
            mirror: DownloadMirrorSource,
            allowMeteredOnce: Boolean = false,
        ): Data = Data.Builder()
            .putString(EXTRA_MODEL_ID, modelId)
            .putString(EXTRA_MIRROR, mirror.name)
            .putBoolean(EXTRA_ALLOW_METERED_ONCE, allowMeteredOnce)
            .build()

        internal fun buildResumeWorkConstraints(
            wifiOnly: Boolean,
            allowMeteredOnce: Boolean = false,
        ): Constraints = Constraints.Builder()
            .setRequiredNetworkType(
                if (wifiOnly && !allowMeteredOnce) NetworkType.UNMETERED else NetworkType.CONNECTED,
            )
            .setRequiresStorageNotLow(true)
            .build()

        internal fun effectiveResumeWifiOnly(
            globalWifiOnly: Boolean,
            inputData: Data,
        ): Boolean {
            val allowMeteredOnce = inputData.getBoolean(EXTRA_ALLOW_METERED_ONCE, false)
            return globalWifiOnly && !allowMeteredOnce
        }

        fun enqueueWorkManagerResume(
            context: Context,
            modelId: String,
            mirror: DownloadMirrorSource,
            wifiOnly: Boolean,
            allowMeteredOnce: Boolean = false,
        ) {
            val data = buildResumeWorkInputData(
                modelId = modelId,
                mirror = mirror,
                allowMeteredOnce = allowMeteredOnce,
            )
            val constraints = buildResumeWorkConstraints(
                wifiOnly = wifiOnly,
                allowMeteredOnce = allowMeteredOnce,
            )
            val request = OneTimeWorkRequestBuilder<ModelDownloadResumeWorker>()
                .setInputData(data)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(context.applicationContext).enqueueUniqueWork(
                workNameFor(modelId),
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
        val checksumErr = storage.validateRemoteSpecChecksums(spec)
        if (checksumErr != null) {
            ModelDownloadServiceBus.emit(
                ModelDownloadProgress(
                    modelId = modelId,
                    phase = DownloadPhase.FAILED,
                    downloadedBytes = storage.currentDownloadState(spec).downloadedBytes,
                    totalBytes = spec.expectedSizeBytes,
                    errorMessage = checksumErr,
                ),
            )
            return Result.failure()
        }

        return try {
            val hw = DeviceHardwareInspector.inspect(applicationContext)
            val cfg = store.loadConfig(hw)
            storage.downloadModel(
                spec = spec,
                mirror = mirror,
                hardware = hw,
                preflightPolicy = DownloadPreflightPolicy(
                    wifiOnly = ModelDownloadForegroundService.effectiveResumeWifiOnly(
                        globalWifiOnly = cfg.wifiOnlyDownloads,
                        inputData = inputData,
                    ),
                    pauseOnLowBattery = cfg.pauseOnLowBattery,
                    pauseOnThermalThrottling = cfg.pauseOnThermalThrottling,
                ),
                isMeteredNetwork = OnDeviceModelStorage.isActiveNetworkMetered(applicationContext),
                onProgress = { progress -> ModelDownloadServiceBus.emit(progress) },
            )
            Result.success()
        } catch (_: CancellationException) {
            Result.retry()
        } catch (err: IllegalArgumentException) {
            ModelDownloadServiceBus.emit(
                ModelDownloadProgress(
                    modelId = modelId,
                    phase = DownloadPhase.FAILED,
                    downloadedBytes = storage.currentDownloadState(spec).downloadedBytes,
                    totalBytes = spec.expectedSizeBytes,
                    errorMessage = err.message ?: "Download failed",
                ),
            )
            Result.failure()
        } catch (_: Throwable) {
            Result.retry()
        }
    }
}
