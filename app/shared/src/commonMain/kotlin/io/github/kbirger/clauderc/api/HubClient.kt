package io.github.kbirger.clauderc.api

import io.github.kbirger.clauderc.auth.LoginNeeded
import io.github.kbirger.clauderc.auth.Session
import io.ktor.client.HttpClient
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.request.accept
import io.ktor.client.request.header
import io.ktor.client.request.request
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.client.statement.bodyAsText
import io.ktor.http.ContentType
import io.ktor.http.HttpHeaders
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
 * included. A 401 renews the login once and sends the call again.
 */
class HubClient(
    private val session: Session,
    engine: HttpClientEngine,
) {
    private val http = noRedirects(engine)

    /** `GET /cli/api` + [path]: the JSON body, or null for 204. */
    suspend fun get(path: String): JsonElement? = call(HttpMethod.Get, path, null)

    suspend fun post(
        path: String,
        body: JsonElement? = null,
    ): JsonElement? = call(HttpMethod.Post, path, body)

    suspend fun delete(path: String): JsonElement? = call(HttpMethod.Delete, path, null)

    private suspend fun call(
        method: HttpMethod,
        path: String,
        body: JsonElement?,
    ): JsonElement? {
        val call = Call(method, path, body)
        val token = session.idToken()
        var response = send(call, token)
        if (response.status == HttpStatusCode.Unauthorized) {
            session.renew(token)
            response = send(call, session.idToken())
            if (response.status == HttpStatusCode.Unauthorized) {
                throw LoginNeeded()
            }
        }
        return readAnswer(response)
    }

    private suspend fun send(
        call: Call,
        token: String?,
    ): HttpResponse =
        http.request(session.hub + CLI_API + call.path) {
            method = call.method
            accept(ContentType.Application.Json)
            token?.let { header(HttpHeaders.Authorization, "Bearer $it") }
            if (call.method != HttpMethod.Get) {
                setBody(TextContent(call.body?.toString() ?: "", ContentType.Application.Json))
            }
        }

    private class Call(
        val method: HttpMethod,
        val path: String,
        val body: JsonElement?,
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
    val response = noRedirects(engine).request("$hub/cli/config")
    if (!response.status.isSuccess()) {
        throw NotAHub("$hub/cli/config answered ${response.status.value}. Check the address and that the hub runs.")
    }
    return parseHubConfig(response.bodyAsText())
}

private fun noRedirects(engine: HttpClientEngine): HttpClient =
    HttpClient(engine) {
        expectSuccess = false
        followRedirects = false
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
