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

    data class Setup(
        val settings: HubSettings,
        val slotGone: Boolean = false,
    ) : Place

    data class KeysGone(
        val settings: HubSettings,
    ) : Place

    data class Main(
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
 * Where the app starts: Connect before a hub is saved; otherwise the start check of decision 14 picks Setup, "keys
 * gone" or the main screens. Push registers at each start, so a new endpoint reaches the hub.
 */
suspend fun startPlace(
    deps: AppDeps,
    connected: HubSettings? = null,
): Place {
    val settings = connected ?: deps.savedHub() ?: return Place.Connect
    val client = deps.clientFor(settings)
    return try {
        runCatching { deps.startPush(client) }
        placeAfter(checkPhone(client, deps.keys, deps.phone), settings)
    } catch (ignoredEnded: LoginNeeded) {
        Place.LoginNeeded(settings)
    } catch (failure: IllegalStateException) {
        Place.Failed(failure.message.orEmpty())
    } catch (offline: IOException) {
        Place.Failed("Cannot reach ${settings.hub}: ${offline.message}")
    }
}

private fun placeAfter(
    check: PhoneCheck,
    settings: HubSettings,
): Place =
    when (check) {
        PhoneCheck.NotJoined -> Place.Setup(settings)
        PhoneCheck.SlotGone -> Place.Setup(settings, slotGone = true)
        PhoneCheck.KeysGone -> Place.KeysGone(settings)
        PhoneCheck.Ok -> Place.Main(settings)
    }

/** After "keys gone": deletes what is left of the keys and the slot, and goes to Setup. */
suspend fun forgetKeys(
    deps: AppDeps,
    settings: HubSettings,
): Place {
    deps.keys.remove()
    deps.phone.forgetSlot()
    return Place.Setup(settings)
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
