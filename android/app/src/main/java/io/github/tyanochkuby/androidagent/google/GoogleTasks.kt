package io.github.tyanochkuby.androidagent.google

import android.accounts.Account
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.auth.api.identity.RevokeAccessRequest
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Task
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.TimeZone
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** A Google Task as the agent sees it. [date] is YYYY-MM-DD and [time] HH:MM, in the phone's time zone. */
@Serializable
data class GoogleTask(
  val id: String,
  val title: String,
  val notes: String? = null,
  val date: String? = null,
  val time: String? = null,
  val completed: Boolean = false,
)

/**
 * The user's Google Tasks, through Google's Tasks MCP server. Google Play services grants the access for the account
 * picked at sign-in, matched to an Android OAuth client by package name and signing key.
 */
internal class GoogleTasks(context: Context) {
  private val preferences = context.getSharedPreferences("google", Context.MODE_PRIVATE)
  private val authorization = Identity.getAuthorizationClient(context)

  /** The signed-in Google account's email, or null. */
  val account: String? get() = preferences.getString(ACCOUNT, null)

  /** Signs in, showing Google's account picker and consent through [consent], which returns null when dismissed. */
  suspend fun signIn(consent: suspend (PendingIntent) -> Intent?): String {
    var result = authorization.authorize(request).await()
    if (result.hasResolution()) {
      val data = consent(checkNotNull(result.pendingIntent)) ?: error("Google sign-in was cancelled.")
      result = authorization.getAuthorizationResultFromIntent(data)
    }
    // Google Play services leaves the account out of results that come back from the consent screen.
    val email = result.toGoogleSignInAccount()?.email
      ?: result.accessToken?.let { withContext(Dispatchers.IO) { email(it) } }
      ?: error("Google returned no account. Try again.")
    check(preferences.edit().putString(ACCOUNT, email).commit()) { "Could not save the Google sign-in." }
    return email
  }

  /** Signs out on this phone and revokes the Tasks access at Google. */
  suspend fun signOut() {
    val email = account ?: return
    check(preferences.edit().remove(ACCOUNT).commit()) { "Could not sign out of Google." }
    val revoke = RevokeAccessRequest.builder().setAccount(Account(email, "com.google")).setScopes(SCOPES).build()
    runCatching { authorization.revokeAccess(revoke).await() }
  }

  suspend fun add(title: String, notes: String?, date: String?, time: String?) = task(call("create_task", buildJsonObject {
    put("title", title)
    notes?.let { put("description", it) }
    date?.let { put("scheduledDate", it) }
    time?.let { put("scheduledTime", "$it:00") }
    put("timeZone", TimeZone.getDefault().id)
  }))

  suspend fun list(completed: Boolean) = call("list_tasks", buildJsonObject {
    putJsonObject("filter") { put("state", if (completed) "ALL" else "UNCOMPLETED") }
    put("pageSize", 100)
  })["tasks"]?.jsonArray.orEmpty().map { task(it.jsonObject) }

  suspend fun complete(id: String) = task(call("complete_task", buildJsonObject { put("taskId", id) }))

  private suspend fun call(tool: String, arguments: JsonObject): JsonObject {
    checkNotNull(account) { NOT_SIGNED_IN }
    var token = token()
    var reply = withContext(Dispatchers.IO) { post(token, tool, arguments) }
    if (reply.status == 401) {
      // Google Play services cached a token Google no longer accepts.
      authorization.clearToken(ClearTokenRequest.builder().setToken(token).build()).await()
      token = token()
      reply = withContext(Dispatchers.IO) { post(token, tool, arguments) }
    }
    return toolResult(reply.status, reply.body)
  }

  private suspend fun token(): String {
    val result: AuthorizationResult = authorization.authorize(request).await()
    if (result.hasResolution()) {
      // The access was revoked elsewhere, so only signing in again helps.
      preferences.edit().remove(ACCOUNT).commit()
      error(NOT_SIGNED_IN)
    }
    return checkNotNull(result.accessToken) { NOT_SIGNED_IN }
  }

  private fun post(token: String, tool: String, arguments: JsonObject): Reply {
    val body = buildJsonObject {
      put("jsonrpc", "2.0")
      put("id", 1)
      put("method", "tools/call")
      putJsonObject("params") {
        put("name", tool)
        put("arguments", arguments)
      }
    }.toString()
    val connection = URL(ENDPOINT).openConnection() as HttpURLConnection
    return try {
      connection.requestMethod = "POST"
      connection.connectTimeout = 15_000
      connection.readTimeout = 30_000
      connection.doOutput = true
      connection.setRequestProperty("Authorization", "Bearer $token")
      connection.setRequestProperty("Content-Type", "application/json")
      connection.setRequestProperty("Accept", "application/json, text/event-stream")
      connection.outputStream.use { it.write(body.toByteArray()) }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      Reply(status, stream?.bufferedReader()?.use { it.readText() }.orEmpty())
    } catch (_: IOException) {
      error("Could not reach Google Tasks. Check the connection and try again.")
    } finally {
      connection.disconnect()
    }
  }

  private fun email(token: String): String? {
    val connection = URL(USER_INFO).openConnection() as HttpURLConnection
    return try {
      connection.connectTimeout = 15_000
      connection.readTimeout = 30_000
      connection.setRequestProperty("Authorization", "Bearer $token")
      if (connection.responseCode != 200) return null
      val body = connection.inputStream.bufferedReader().use { it.readText() }
      Json.parseToJsonElement(body).jsonObject.text("email")
    } catch (_: IOException) {
      error("Could not reach Google. Check the connection and try again.")
    } finally {
      connection.disconnect()
    }
  }

  private class Reply(val status: Int, val body: String)

  private companion object {
    const val ENDPOINT = "https://tasksmcp.googleapis.com/mcp/v1self"
    const val USER_INFO = "https://openidconnect.googleapis.com/v1/userinfo"
    const val ACCOUNT = "account"
    const val NOT_SIGNED_IN = "Sign in with Google in Android Agent's Settings to use Google Tasks."
    val SCOPES = listOf(Scope("https://www.googleapis.com/auth/tasks"), Scope("email"))
    val request: AuthorizationRequest = AuthorizationRequest.builder().setRequestedScopes(SCOPES).build()
  }
}

/** Reads the result of a JSON-RPC `tools/call` reply, sent as JSON or as server-sent events. */
internal fun toolResult(status: Int, body: String): JsonObject {
  val json = body.takeUnless { it.trimStart().startsWith("event:") || it.trimStart().startsWith("data:") }
    ?: body.lines().last { it.startsWith("data:") }.removePrefix("data:")
  val reply = runCatching { Json.parseToJsonElement(json).jsonObject }.getOrNull()
    ?: error("Google Tasks failed with HTTP $status. Try again.")
  reply["error"]?.let { error("Google Tasks failed: ${it.jsonObject["message"]?.jsonPrimitive?.contentOrNull ?: it}") }
  val result = reply["result"]?.jsonObject ?: error("Google Tasks failed with HTTP $status. Try again.")
  if (result["isError"]?.jsonPrimitive?.booleanOrNull == true || status !in 200..299) {
    val message = result["content"]?.jsonArray?.firstNotNullOfOrNull { it.jsonObject["text"]?.jsonPrimitive?.contentOrNull }
    error("Google Tasks: ${message ?: "HTTP $status"}")
  }
  return result["structuredContent"]?.jsonObject ?: JsonObject(emptyMap())
}

internal fun task(json: JsonObject) = GoogleTask(
  id = json.text("id") ?: error("Google Tasks returned a task without an ID."),
  title = json.text("title").orEmpty(),
  notes = json.text("description"),
  date = json.text("scheduledDate"),
  time = json.text("scheduledTime")?.take(5),
  completed = json["completed"]?.jsonPrimitive?.booleanOrNull == true,
)

private fun JsonObject.text(key: String) = get(key)?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotEmpty)

private suspend fun <T> Task<T>.await(): T = suspendCancellableCoroutine { continuation ->
  addOnSuccessListener { continuation.resume(it) }
  addOnFailureListener { continuation.resumeWithException(it) }
  addOnCanceledListener { continuation.cancel() }
}
