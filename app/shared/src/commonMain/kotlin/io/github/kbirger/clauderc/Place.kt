package io.github.kbirger.clauderc

import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.screens.PhoneCheck
import io.github.kbirger.clauderc.screens.checkPhone
import io.github.kbirger.clauderc.settings.HubSettings
import kotlinx.coroutines.CancellationException
import kotlinx.io.IOException

/** Where the app is. */
sealed interface Place {
    data object Loading : Place

    data object Connect : Place

    data class KeysGone(
        val settings: HubSettings,
    ) : Place

    /** The hub's web UI, full screen, with the bridge. */
    data class Shell(
        val settings: HubSettings,
    ) : Place

    data class Failed(
        val message: String,
    ) : Place

    /** The saved login ended and could not be renewed. */
    data class LoginNeeded(
        val settings: HubSettings,
    ) : Place
}

/**
 * Where the app starts: Connect before a hub is saved; otherwise "keys gone" or the shell. A slot that the vault lost
 * is forgotten, so the web UI offers to join again. Push registers at each start, so a new endpoint reaches the hub.
 */
suspend fun startPlace(
    deps: AppDeps,
    connected: HubSettings? = null,
): Place {
    val settings = connected ?: deps.savedHub() ?: return Place.Connect
    val client = deps.clientFor(settings)
    return placeOf(settings) {
        runCatching { deps.startPush(client) }
        placeAfter(checkPhone(client, deps.keys, deps.phone), deps, settings)
    }
}

/** The place that [step] gives, or where the app goes when the login ended or the hub does not answer. */
suspend fun placeOf(
    settings: HubSettings,
    step: suspend () -> Place,
): Place =
    try {
        step()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (ignoredEnded: LoginNeeded) {
        Place.LoginNeeded(settings)
    } catch (failure: IllegalStateException) {
        Place.Failed(failure.message.orEmpty())
    } catch (offline: IOException) {
        Place.Failed("Cannot reach ${settings.hub}: ${offline.message}")
    }

private suspend fun placeAfter(
    check: PhoneCheck,
    deps: AppDeps,
    settings: HubSettings,
): Place {
    if (check == PhoneCheck.SlotGone) {
        deps.phone.forgetSlot()
    }
    return if (check == PhoneCheck.KeysGone) Place.KeysGone(settings) else Place.Shell(settings)
}

/**
 * After "keys gone": deletes what is left of the keys and the slot, and opens the shell, where the owner joins again.
 */
suspend fun forgetKeys(
    deps: AppDeps,
    settings: HubSettings,
): Place {
    deps.keys.remove()
    deps.phone.forgetSlot()
    return Place.Shell(settings)
}

/** The text of a failure that no step expected, shown in place of a crash so the owner can report it. */
fun unexpectedMessage(error: Throwable): String =
    "Something went wrong (${error::class.simpleName}): ${error.message.orEmpty()}"

/**
 * Runs [step], the last guard before Compose: an exception that escapes a coroutine of a screen closes the app. A
 * failure that no step expected goes to [onFailure] as text, so the owner sees it and can report it.
 */
@Suppress("TooGenericExceptionCaught")
suspend fun guardUnexpected(
    onFailure: (String) -> Unit,
    step: suspend () -> Unit,
) {
    try {
        step()
    } catch (cancelled: CancellationException) {
        throw cancelled
    } catch (error: Exception) {
        onFailure(unexpectedMessage(error))
    }
}

/** The text of a place that is only a message: loading, or a failure at the start. */
fun messageOf(place: Place): String = (place as? Place.Failed)?.message ?: "Loading"
