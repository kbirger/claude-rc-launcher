package io.github.kbirger.clauderc.screens

import io.github.kbirger.clauderc.api.HubClient
import io.github.kbirger.clauderc.api.HubLogin
import io.github.kbirger.clauderc.auth.TestTools
import io.github.kbirger.clauderc.auth.UNUSED_ENGINE
import io.github.kbirger.clauderc.auth.testSession
import io.github.kbirger.clauderc.device.DeviceKey
import io.github.kbirger.clauderc.platform.DeviceKeys
import io.github.kbirger.clauderc.platform.DeviceKeysInfo
import io.github.kbirger.clauderc.platform.KeyPrompt
import io.github.kbirger.clauderc.platform.KeyUseCancelled
import io.github.kbirger.clauderc.platform.KeysGone
import io.github.kbirger.clauderc.platform.SecureStore
import io.ktor.client.engine.mock.MockEngine
import io.ktor.client.engine.mock.MockEngineConfig
import io.ktor.client.engine.mock.respond
import io.ktor.client.request.HttpRequestData
import io.ktor.http.HttpHeaders
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.headersOf
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.io.IOException

internal class MapStore : SecureStore {
    val values = mutableMapOf<String, String>()

    override suspend fun read(name: String): String? = values[name]

    override suspend fun write(
        name: String,
        value: String,
    ) {
        values[name] = value
    }

    override suspend fun delete(name: String) {
        values.remove(name)
    }
}

/** Keys in memory. [gone] makes every use fail as a wiped Keystore does, [cancel] as an owner who closes the prompt. */
internal class FakeKeys(
    var made: Boolean = false,
    var gone: Boolean = false,
    var cancel: Boolean = false,
    private val key: DeviceKey = DeviceKey("P-256", "EC", "x", "y"),
) : DeviceKeys {
    val prompts = mutableListOf<KeyPrompt>()
    val handedOut = mutableListOf<ByteArray>()
    val signed = mutableListOf<String>()

    override suspend fun create(prompt: KeyPrompt): ByteArray = secret(prompt).also { made = true }

    override suspend fun publicKey(): DeviceKey? {
        if (gone) throw KeysGone()
        return if (made) key else null
    }

    override suspend fun sign(
        bytes: ByteArray,
        prompt: KeyPrompt,
    ): ByteArray {
        if (cancel) throw KeyUseCancelled("closed")
        prompts += prompt
        signed += bytes.decodeToString()
        return ByteArray(64) { 1 }
    }

    override suspend fun slotSecret(prompt: KeyPrompt): ByteArray = secret(prompt)

    override suspend fun remove() {
        made = false
    }

    override suspend fun info(): DeviceKeysInfo? = if (made) DeviceKeysInfo(strongBox = false) else null

    private fun secret(prompt: KeyPrompt): ByteArray {
        if (gone) throw KeysGone()
        if (cancel) throw KeyUseCancelled("closed")
        prompts += prompt
        return ByteArray(32) { 7 }.also { handedOut += it }
    }
}

/** A hub that answers each path with the JSON of [answers] (path to status and body), and records the calls. */
internal class FakeHub(
    val answers: MutableMap<String, Pair<HttpStatusCode, String>>,
    dispatcher: CoroutineDispatcher? = null,
) {
    val calls = mutableListOf<HttpRequestData>()

    /** While true, every call fails as if the phone had no network. */
    var offline = false

    val client =
        HubClient(
            testSession(UNUSED_ENGINE, HubLogin.TrustedNetwork, TestTools(MapStore())),
            MockEngine(
                MockEngineConfig().apply {
                    // The test's dispatcher, so that virtual time also runs the calls.
                    dispatcher?.let { this.dispatcher = it }
                    addHandler { request ->
                        calls += request
                        if (offline) {
                            throw IOException("Unable to resolve host")
                        }
                        val path = request.url.encodedPath.removePrefix("/cli/api")
                        val (status, body) = answers[path] ?: (HttpStatusCode.NotFound to """{"error":"no route"}""")
                        respond(body, status, headersOf(HttpHeaders.ContentType, "application/json"))
                    }
                },
            ),
        )

    fun bodyOf(path: String): String = (calls.last { it.url.encodedPath.endsWith(path) }.body as TextContent).text
}

internal val PROMPT = KeyPrompt("Join the vault", "Unseal this phone's slot")
