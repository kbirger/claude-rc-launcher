package io.github.kbirger.clauderc

import android.Manifest
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.ActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.mutableStateOf
import androidx.fragment.app.FragmentActivity
import io.github.kbirger.clauderc.app.AndroidAppDeps
import io.github.kbirger.clauderc.push.PushRequest
import io.github.kbirger.clauderc.push.RequestExtras
import kotlinx.coroutines.CompletableDeferred

/**
 * The one activity. It draws edge to edge, and the shared screens keep clear of the system bars. It is a
 * FragmentActivity because the biometric prompt needs one. A tapped notification's grant opens the approve sheet.
 */
class MainActivity : FragmentActivity() {
    private val openGrantId = mutableStateOf<String?>(null)
    private var loginResult: CompletableDeferred<Intent?>? = null

    private val loginLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result: ActivityResult ->
            loginResult?.complete(result.data)
        }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        openGrantId.value = grantOf(intent)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
        val deps = AndroidAppDeps(this) { login -> launchLogin(login) }
        val crash = mutableStateOf(CrashLog.take(this))
        setContent {
            val trace = crash.value
            if (trace != null) {
                CrashReport(trace, onCopy = { copy(trace) }, onClose = { crash.value = null })
            } else {
                App(deps, openGrantId.value)
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        openGrantId.value = grantOf(intent)
    }

    private suspend fun launchLogin(login: Intent): Intent? {
        val result = CompletableDeferred<Intent?>()
        loginResult = result
        loginLauncher.launch(login)
        return result.await()
    }

    private fun copy(text: String) {
        getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Crash", text))
    }

    private fun grantOf(intent: Intent?): String? =
        intent
            ?.let(RequestExtras::read)
            ?.let {
                it as? PushRequest.SshGrant
            }?.id
}
