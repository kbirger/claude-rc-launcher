package io.github.kbirger.clauderc

import android.app.Application
import android.content.Context
import java.io.File

private const val CRASH_FILE = "last-crash.txt"

/**
 * Keeps the stack trace of a crash in the app's own files, so the next start can show it and the owner can copy it
 * without adb. Nothing leaves the phone unless the owner shares the text.
 */
object CrashLog {
    fun install(context: Context) {
        val file = File(context.filesDir, CRASH_FILE)
        val previous = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, error ->
            runCatching { file.writeText("Thread ${thread.name}\n${error.stackTraceToString()}") }
            previous?.uncaughtException(thread, error)
        }
    }

    /** The trace of the last crash, which is then forgotten. */
    fun take(context: Context): String? {
        val file = File(context.filesDir, CRASH_FILE)
        if (!file.exists()) {
            return null
        }
        return file.readText().also { file.delete() }
    }
}

/** Installs [CrashLog] before any activity, service or receiver of the app runs. */
class ClaudeRcApplication : Application() {
    override fun onCreate() {
        super.onCreate()
        CrashLog.install(this)
    }
}
