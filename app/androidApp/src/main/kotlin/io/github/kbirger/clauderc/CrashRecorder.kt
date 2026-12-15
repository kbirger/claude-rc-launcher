package io.github.kbirger.clauderc

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipData
import android.content.ClipboardManager
import java.io.File

private const val CRASH_FILE = "last-crash.txt"

/**
 * Keeps the stack trace of a crash in the app's private files, then lets Android end the process as before. The next
 * start shows the trace once, with a Copy button, so the owner can send it without adb.
 */
class CrashRecorder private constructor(
    private val file: File,
    private val previous: Thread.UncaughtExceptionHandler?,
) : Thread.UncaughtExceptionHandler {
    override fun uncaughtException(
        thread: Thread,
        error: Throwable,
    ) {
        runCatching { file.writeText("Thread ${thread.name}\n${error.stackTraceToString()}") }
        previous?.uncaughtException(thread, error)
    }

    companion object {
        /** Installs the recorder once for the process. */
        fun install(activity: Activity) {
            val current = Thread.getDefaultUncaughtExceptionHandler()
            if (current !is CrashRecorder) {
                Thread.setDefaultUncaughtExceptionHandler(CrashRecorder(File(activity.filesDir, CRASH_FILE), current))
            }
        }

        /** Shows the trace of the last crash, if there is one, and deletes it. */
        fun showLast(activity: Activity) {
            val file = File(activity.filesDir, CRASH_FILE)
            val trace = runCatching { file.readText() }.getOrNull() ?: return
            file.delete()
            AlertDialog
                .Builder(activity)
                .setTitle("The app closed last time")
                .setMessage(trace)
                .setPositiveButton("Copy") { _, _ -> copy(activity, trace) }
                .setNegativeButton("Close", null)
                .show()
        }

        private fun copy(
            activity: Activity,
            trace: String,
        ) {
            activity
                .getSystemService(ClipboardManager::class.java)
                .setPrimaryClip(ClipData.newPlainText("Crash", trace))
        }
    }
}
