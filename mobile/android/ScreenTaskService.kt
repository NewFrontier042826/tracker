package app.tracker.mobile

import android.accessibilityservice.AccessibilityService
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Event-driven AccessibilityService tracking active foreground app and window title.
 * Zero polling: reacts strictly to TYPE_WINDOW_STATE_CHANGED and screen lock broadcasts.
 */
class ScreenTaskService : AccessibilityService() {

    private data class ActiveSegment(
        val id: String,
        val task: String,
        val date: String,
        val startTime: String,
        val startMs: Long,
        var durationSec: Int,
        var updatedAtMs: Long
    ) {
        fun toJson(): JSONObject = JSONObject().apply {
            put("id", id)
            put("task", task)
            put("date", date)
            put("start_time", startTime)
            put("duration", durationSec)
            put("device", DEVICE_ID)
            put("updated_at", updatedAtMs)
        }
    }

    private val ioExecutor = Executors.newSingleThreadExecutor()
    private val mainHandler = Handler(Looper.getMainLooper())
    private val appLabelCache = ConcurrentHashMap<String, String>()
    private val ignoredPackages = HashSet<String>(DEFAULT_IGNORED_PACKAGES)
    private val receiverRegistered = AtomicBoolean(false)

    private var activeSegment: ActiveSegment? = null
    private var lastFlushMs: Long = 0L

    private val periodicFlushRunnable = object : Runnable {
        override fun run() {
            val seg = activeSegment ?: return
            val now = System.currentTimeMillis()
            val today = formatDateLocal(now)
            if (seg.date != today) {
                closeCurrentSegment(now)
                startSegment(seg.task, now)
                return
            }
            seg.durationSec = max(0, ((now - seg.startMs) / 1000.0).roundToInt())
            seg.updatedAtMs = now
            if (seg.durationSec >= MIN_DURATION_SEC) {
                persistAndSync(seg.toJson())
                lastFlushMs = now
            }
            mainHandler.postDelayed(this, FLUSH_INTERVAL_MS)
        }
    }

    private val screenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            when (intent?.action) {
                Intent.ACTION_SCREEN_OFF -> closeCurrentSegment(System.currentTimeMillis())
                Intent.ACTION_USER_PRESENT -> lastFlushMs = System.currentTimeMillis()
            }
        }
    }

    override fun onServiceConnected() {
        super.onServiceConnected()
        resolveDefaultLauncher()?.let { ignoredPackages.add(it) }
        registerScreenReceiver()
    }

    override fun onAccessibilityEvent(event: AccessibilityEvent?) {
        if (event == null || event.eventType != AccessibilityEvent.TYPE_WINDOW_STATE_CHANGED) return
        val pkg = event.packageName?.toString()?.trim().orEmpty()
        if (pkg.isEmpty() || pkg == packageName || ignoredPackages.contains(pkg)) return

        val appName = resolveAppLabel(pkg)
        val rawTitle = extractWindowTitle(event)
        val task = normalizeTask(appName, rawTitle)
        val now = System.currentTimeMillis()
        val today = formatDateLocal(now)

        val current = activeSegment
        if (current != null) {
            if (current.task == task && current.date == today) {
                current.durationSec = max(0, ((now - current.startMs) / 1000.0).roundToInt())
                current.updatedAtMs = now
                if (now - lastFlushMs >= FLUSH_INTERVAL_MS && current.durationSec >= MIN_DURATION_SEC) {
                    persistAndSync(current.toJson())
                    lastFlushMs = now
                }
                return
            }
            closeCurrentSegment(now)
        }

        startSegment(task, now)
    }

    override fun onInterrupt() {
        closeCurrentSegment(System.currentTimeMillis())
    }

    override fun onDestroy() {
        closeCurrentSegment(System.currentTimeMillis())
        mainHandler.removeCallbacks(periodicFlushRunnable)
        unregisterScreenReceiver()
        ioExecutor.shutdown()
        super.onDestroy()
    }

    private fun startSegment(task: String, nowMs: Long) {
        val date = formatDateLocal(nowMs)
        val startTime = formatTimeLocal(nowMs)
        activeSegment = ActiveSegment(
            id = "${DEVICE_ID}_${date}_${startTime}",
            task = task,
            date = date,
            startTime = startTime,
            startMs = nowMs,
            durationSec = 0,
            updatedAtMs = nowMs
        )
        lastFlushMs = nowMs
        mainHandler.removeCallbacks(periodicFlushRunnable)
        mainHandler.postDelayed(periodicFlushRunnable, FLUSH_INTERVAL_MS)
    }

    private fun closeCurrentSegment(nowMs: Long) {
        mainHandler.removeCallbacks(periodicFlushRunnable)
        val current = activeSegment ?: return
        activeSegment = null
        current.durationSec = max(0, ((nowMs - current.startMs) / 1000.0).roundToInt())
        current.updatedAtMs = nowMs
        if (current.durationSec >= MIN_DURATION_SEC) {
            persistAndSync(current.toJson())
        }
    }

    private fun persistAndSync(record: JSONObject) {
        val line = record.toString()
        val logFile = File(filesDir, LOG_FILE_NAME)
        val prefs = getSharedPreferences(PREFS_NAME, MODE_PRIVATE)
        val endpoint = prefs.getString(KEY_SYNC_ENDPOINT, null)?.trim().orEmpty()
        val token = prefs.getString(KEY_SYNC_TOKEN, null)?.trim().orEmpty()

        ioExecutor.execute {
            try {
                FileWriter(logFile, true).use { writer ->
                    writer.append(line).append('\n')
                }
            } catch (_: Exception) {
            }

            if (endpoint.isNotEmpty()) {
                postRecord(endpoint, token, record)
            }
        }
    }

    private fun postRecord(endpoint: String, token: String, record: JSONObject) {
        var conn: HttpURLConnection? = null
        try {
            val url = URL(resolveLogsUrl(endpoint))
            conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 5000
                readTimeout = 5000
                doOutput = true
                setRequestProperty("Content-Type", "application/json; charset=utf-8")
                if (token.isNotEmpty()) {
                    setRequestProperty("Authorization", "Bearer $token")
                }
            }
            val payload = JSONObject().apply {
                put("records", JSONArray().apply { put(record) })
            }.toString()
            conn.outputStream.use { out ->
                out.write(payload.toByteArray(Charsets.UTF_8))
            }
            conn.responseCode
        } catch (_: Exception) {
        } finally {
            conn?.disconnect()
        }
    }

    private fun resolveLogsUrl(endpoint: String): String {
        val clean = endpoint.trimEnd('/')
        return if (clean.endsWith("/api/logs")) clean else "$clean/api/logs"
    }

    private fun extractWindowTitle(event: AccessibilityEvent): String {
        val fromEvent = event.text
            ?.mapNotNull { it?.toString()?.trim() }
            ?.filter { it.isNotEmpty() }
            ?.joinToString(" ")
            .orEmpty()
        if (fromEvent.isNotEmpty()) return fromEvent

        val root = try {
            rootInActiveWindow
        } catch (_: Exception) {
            null
        } ?: return ""

        return try {
            extractTitleFromNode(root)
        } finally {
            @Suppress("DEPRECATION")
            root.recycle()
        }
    }

    private fun extractTitleFromNode(node: AccessibilityNodeInfo): String {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val pane = node.paneTitle?.toString()?.trim().orEmpty()
            if (pane.isNotEmpty()) return pane
        }
        val text = node.text?.toString()?.trim().orEmpty()
        if (text.isNotEmpty()) return text
        return node.contentDescription?.toString()?.trim().orEmpty()
    }

    private fun resolveAppLabel(pkg: String): String {
        return appLabelCache.getOrPut(pkg) {
            try {
                val info = packageManager.getApplicationInfo(pkg, 0)
                packageManager.getApplicationLabel(info).toString().trim().ifEmpty { pkg }
            } catch (_: PackageManager.NameNotFoundException) {
                pkg
            }
        }
    }

    private fun resolveDefaultLauncher(): String? {
        val homeIntent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_HOME)
        val resolveInfo = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            packageManager.resolveActivity(homeIntent, PackageManager.ResolveInfoFlags.of(0))
        } else {
            @Suppress("DEPRECATION")
            packageManager.resolveActivity(homeIntent, 0)
        }
        return resolveInfo?.activityInfo?.packageName
    }

    private fun registerScreenReceiver() {
        if (!receiverRegistered.compareAndSet(false, true)) return
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_SCREEN_OFF)
            addAction(Intent.ACTION_USER_PRESENT)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            registerReceiver(screenReceiver, filter, RECEIVER_NOT_EXPORTED)
        } else {
            @Suppress("DEPRECATION")
            registerReceiver(screenReceiver, filter)
        }
    }

    private fun unregisterScreenReceiver() {
        if (!receiverRegistered.compareAndSet(true, false)) return
        try {
            unregisterReceiver(screenReceiver)
        } catch (_: Exception) {
        }
    }

    companion object {
        private const val DEVICE_ID = "android"
        private const val LOG_FILE_NAME = "tracker_logs.jsonl"
        private const val PREFS_NAME = "tracker_prefs"
        private const val KEY_SYNC_ENDPOINT = "sync_endpoint"
        private const val KEY_SYNC_TOKEN = "sync_token"
        private const val MIN_DURATION_SEC = 2
        private const val FLUSH_INTERVAL_MS = 15_000L

        private val WHITESPACE_REGEX = Regex("\\s+")
        private val UNREAD_PREFIX_REGEX = Regex("^\\(\\d+\\+?\\)\\s+")
        private val APP_SUFFIXES = listOf(
            Regex(" - Google Chrome$", RegexOption.IGNORE_CASE),
            Regex(" - Microsoft Edge$", RegexOption.IGNORE_CASE),
            Regex(" - Mozilla Firefox$", RegexOption.IGNORE_CASE),
            Regex(" - Brave$", RegexOption.IGNORE_CASE)
        )

        private val DEFAULT_IGNORED_PACKAGES = setOf(
            "com.android.systemui",
            "com.android.launcher",
            "com.android.launcher3",
            "com.google.android.apps.nexuslauncher",
            "com.sec.android.app.launcher",
            "com.miui.home",
            "com.oneplus.launcher",
            "com.oppo.launcher"
        )

        fun normalizeTask(app: String, title: String): String {
            val cleanApp = app.replace(WHITESPACE_REGEX, " ").trim()
            var cleanTitle = title.replace(WHITESPACE_REGEX, " ").trim()
            cleanTitle = cleanTitle.replace(UNREAD_PREFIX_REGEX, "")
            for (suffix in APP_SUFFIXES) {
                cleanTitle = cleanTitle.replace(suffix, "")
            }
            cleanTitle = cleanTitle.trim()

            var task = if (
                cleanApp.isNotEmpty() &&
                cleanTitle.isNotEmpty() &&
                !cleanTitle.lowercase(Locale.US).startsWith(cleanApp.lowercase(Locale.US))
            ) {
                "$cleanApp: $cleanTitle"
            } else {
                cleanTitle.ifEmpty { cleanApp.ifEmpty { "Idle" } }
            }

            if (task.length > 160) {
                task = "${task.substring(0, 157)}..."
            }
            return task
        }

        private fun formatDateLocal(tsMs: Long): String {
            return SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(tsMs))
        }

        private fun formatTimeLocal(tsMs: Long): String {
            return SimpleDateFormat("HH:mm:ss", Locale.US).format(Date(tsMs))
        }
    }
}
