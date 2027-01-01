package io.github.kbirger.clauderc.api

import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.Session
import io.github.kbirger.clauderc.auth.hubHttp
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.plugins.timeout
import io.ktor.client.request.accept
import io.ktor.client.request.header
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpMethod
import io.ktor.http.HttpStatusCode
import io.ktor.http.content.TextContent
import io.ktor.http.isSuccess
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A non-2xx answer of the hub, with its status and the `error` text of its body when it has one. */
class HubRefused(
    val status: Int,
    message: String,
) : IllegalStateException(message)

/**
 * The hub's command-line API (`/cli/api`), which the app uses as the CLI does. Every call sends no `Origin` (the hub's
 * CSRF check refuses any origin but `public_url`) and sends `content-type: application/json` on every write, `DELETE`
 * included. Each call carries the app's session and a proof of the phone's session key. A 401 renews the login once
 * and sends the call again.
 */
class HubClient(
    private val session: Session,
    engine: HttpClientEngine,
) {
    private val http = hubHttp(engine)

    /** `GET /cli/api` + [path]: the JSON body, or null for 204. */
    suspend fun get(path: String): JsonElement? = answerOf(Call(HttpMethod.Get, path))

    /** [waitMs]: how long the hub may take to answer, for a call that takes longer than the engine waits. */
    suspend fun post(
        path: String,
        body: JsonElement? = null,
        waitMs: Long? = null,
    ): JsonElement? = answerOf(Call(HttpMethod.Post, path, body, waitMs))

    suspend fun delete(path: String): JsonElement? = answerOf(Call(HttpMethod.Delete, path))

    private suspend fun answerOf(call: Call): JsonElement? {
        val token = session.current()
        var response = send(call)
        if (response.status == HttpStatusCode.Unauthorized) {
            session.renew(token)
            response = send(call)
            if (response.status == HttpStatusCode.Unauthorized) {
                throw LoginNeeded()
            }
        }
        return readAnswer(response)
    }

    private suspend fun send(call: Call): HttpResponse {
        val url = session.hub + CLI_API + call.path
        val headers = session.headers(call.method.value, url)
        return http.request(url) {
            method = call.method
            accept(ContentType.Application.Json)
            headers.forEach { (name, value) -> header(name, value) }
            call.waitMs?.let { wait -> timeout { socketTimeoutMillis = wait } }
            if (call.method != HttpMethod.Get) {
                setBody(TextContent(call.body?.toString() ?: "", ContentType.Application.Json))
            }
        }
    }

    private class Call(
        val method: HttpMethod,
        val path: String,
        val body: JsonElement? = null,
        val waitMs: Long? = null,
    )

    private companion object {
        const val CLI_API = "/cli/api"
    }
}

/** Reads `GET /cli/config` of [hub], which needs no login. */
suspend fun fetchHubConfig(
    hub: String,
    engine: HttpClientEngine,
): HubConfig {
    val response = hubHttp(engine).request("$hub/cli/config")
    if (!response.status.isSuccess()) {
        throw NotAHub("$hub/cli/config answered ${response.status.value}. Check the address and that the hub runs.")
    }
    return parseHubConfig(response.bodyAsText())
}

private suspend fun readAnswer(response: HttpResponse): JsonElement? {
    val text = response.bodyAsText()
    val body =
        try {
            if (text.isEmpty()) null else Json.parseToJsonElement(text)
        } catch (ignoredNotJson: SerializationException) {
            null
        }
    if (!response.status.isSuccess()) {
        val error = ((body as? JsonObject)?.get("error") as? JsonPrimitive)?.content
        throw HubRefused(response.status.value, error ?: "The hub answered ${response.status.value}")
    }
    return body
}
