package io.github.kbirger.clauderc.auth

import io.ktor.client.HttpClient
import io.ktor.client.engine.HttpClientEngine
import io.ktor.client.plugins.HttpTimeout
import io.ktor.client.request.accept
import io.ktor.client.request.header
import io.ktor.client.request.post
import io.ktor.client.request.setBody
import io.ktor.client.statement.HttpResponse
import io.ktor.http.ContentType
import io.ktor.http.content.TextContent
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive

/** A client that follows no redirect and throws on no status: the app reads each answer itself. */
fun hubHttp(engine: HttpClientEngine): HttpClient =
    HttpClient(engine) {
        expectSuccess = false
        followRedirects = false
        // No limit of its own here: it lets one slow call ask for more time than the engine gives.
        install(HttpTimeout)
    }

/** Posts JSON with [headers]. Sends no `Origin`: the hub's CSRF check refuses any origin but its own. */
internal suspend fun HttpClient.postJson(
    url: String,
    body: JsonElement,
    headers: Map<String, String>,
): HttpResponse =
    post(url) {
        accept(ContentType.Application.Json)
        headers.forEach { (name, value) -> header(name, value) }
        setBody(TextContent(body.toString(), ContentType.Application.Json))
    }

/** The `error` text of a JSON answer, or null. */
internal fun errorOf(text: String): String? =
    try {
        ((Json.parseToJsonElement(text) as? JsonObject)?.get("error") as? JsonPrimitive)?.content
    } catch (ignoredNotJson: SerializationException) {
        null
    }
