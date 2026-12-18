package io.github.kbirger.clauderc.store

import android.annotation.SuppressLint
import android.content.SharedPreferences

/**
 * Writes [change] and waits until it is on disk, so that the caller goes on only with the value saved (a key or a
 * login). Throws IllegalStateException with [what] when the write fails. Lint prefers `apply()` and the KTX `edit {}`,
 * but `apply()` saves later and the KTX `edit(commit = true)` drops the result of the write.
 */
@SuppressLint("ApplySharedPref", "UseKtx")
fun SharedPreferences.commitOrFail(
    what: String,
    change: SharedPreferences.Editor.() -> Unit,
) {
    val editor = edit()
    editor.change()
    check(editor.commit()) { "The phone could not $what" }
}
