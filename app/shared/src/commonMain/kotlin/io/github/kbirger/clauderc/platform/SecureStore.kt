package io.github.kbirger.clauderc.platform

/** The encrypted store of the tokens and the settings of the app. */
interface SecureStore {
    suspend fun read(name: String): String?

    suspend fun write(
        name: String,
        value: String,
    )

    suspend fun delete(name: String)
}
