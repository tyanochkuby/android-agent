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
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/**
 * A Google app the agent reaches through its Workspace MCP server, with the tools it may call.
 * The user turns each app on in Settings, which asks Google for its [scopes].
 */
enum class GoogleApp(val id: String, val host: String, val scopes: List<String>, val tools: Set<String>) {
  CALENDAR(
    "calendar", "calendarmcp.googleapis.com",
    listOf("calendar.calendarlist.readonly", "calendar.events.freebusy", "calendar.events.readonly", "calendar.events"),
    setOf(
      "list_calendars", "list_events", "search_events", "get_event", "suggest_time", "create_event", "update_event",
      "respond_to_event",
    ),
  ),
  // Filters and label settings are standing rules, so the agent doesn't get them. update_draft drops attachments it
  // isn't given again, and the draft tools don't show them.
  GMAIL(
    "gmail", "gmailmcp.googleapis.com",
    listOf("gmail.readonly", "gmail.compose", "gmail.modify"),
    setOf(
      "search_threads", "get_thread", "get_message", "list_labels", "list_drafts", "get_draft", "create_draft",
      "label_thread", "unlabel_thread", "label_message", "unlabel_message", "update_message_labels",
      "trash_thread", "untrash_thread", "trash_message", "untrash_message", "mark_thread_spam", "unmark_thread_spam",
      "mark_message_spam", "unmark_message_spam",
    ),
  );

  companion object {
    fun of(id: String) = entries.find { it.id == id } ?: error("Unknown Google app $id.")
  }
}

/**
 * The user's Google account and its Workspace MCP servers. Google Play services grants the access for the account
 * picked at sign-in, matched to an Android OAuth client by package name and signing key. Tasks is always on; other
 * apps add their scopes when the user turns them on.
 */
/**
 * [approve] asks the user a question from a service, such as "Google Gmail", and returns the chosen option's value,
 * or null when they dismiss it.
 */
internal class Google(context: Context, private val approve: suspend (service: String, Approval) -> String?) {
  private val preferences = context.getSharedPreferences("google", Context.MODE_PRIVATE)
  private val authorization = Identity.getAuthorizationClient(context)
  private val toolLists = mutableMapOf<GoogleApp, List<JsonObject>>()

  /** The signed-in Google account's email, or null. */
  val account: String? get() = preferences.getString(ACCOUNT, null)

  /** The apps the user turned on, in addition to Tasks. */
  val apps: List<GoogleApp>
    get() = preferences.getStringSet(APPS, emptySet())!!.mapNotNull { id -> GoogleApp.entries.find { it.id == id } }

  /** Signs in, showing Google's account picker and consent through [consent], which returns null when dismissed. */
  suspend fun signIn(consent: suspend (PendingIntent) -> Intent?): String {
    val result = authorize(scopes(apps), consent)
    // Google Play services leaves the account out of results that come back from the consent screen.
    val email = result.toGoogleSignInAccount()?.email
      ?: result.accessToken?.let { withContext(Dispatchers.IO) { email(it) } }
      ?: error("Google returned no account. Try again.")
    check(preferences.edit().putString(ACCOUNT, email).commit()) { "Could not save the Google sign-in." }
    return email
  }

  /** Turns on [app], asking Google for its access through [consent] when the user hasn't granted it yet. */
  suspend fun enable(app: GoogleApp, consent: suspend (PendingIntent) -> Intent?) {
    checkNotNull(account) { NOT_SIGNED_IN }
    authorize(scopes(apps + app), consent)
    save(apps + app)
  }

  /** Stops the agent using [app]. Google keeps the access until the user signs out. */
  fun disable(app: GoogleApp) = save(apps - app)

  /** Signs out on this phone and revokes the access at Google. */
  suspend fun signOut() {
    val email = account ?: return
    check(preferences.edit().remove(ACCOUNT).remove(APPS).commit()) { "Could not sign out of Google." }
    val revoke = RevokeAccessRequest.builder().setAccount(Account(email, "com.google")).setScopes(scopes(GoogleApp.entries)).build()
    runCatching { authorization.revokeAccess(revoke).await() }
  }

  /** Descriptions and input schemas of [names], which must be [app]'s allowed tools. */
  suspend fun tools(app: GoogleApp, names: List<String>): List<JsonObject> {
    allowed(app, names)
    val all = toolLists[app] ?: call(app.host, "tools/list", null)["tools"]?.jsonArray.orEmpty()
      .map { it.jsonObject }
      .filter { it.text("name") in app.tools }
      .map(::modelTool)
      .also { toolLists[app] = it }
    return all.filter { it.text("name") in names }
  }

  /** Calls one of [app]'s allowed tools and returns its result for the model. */
  suspend fun use(app: GoogleApp, name: String, arguments: JsonObject): JsonElement {
    allowed(app, listOf(name))
    return modelResult(toolCall(app.host, name, arguments))
  }

  /** Calls `tools/call` on [host], the way [GoogleTasks] reaches Tasks. */
  suspend fun callTool(host: String, tool: String, arguments: JsonObject) =
    toolCall(host, tool, arguments)["structuredContent"]?.jsonObject ?: JsonObject(emptyMap())

  private suspend fun toolCall(host: String, tool: String, arguments: JsonObject) = toolResult(
    host,
    callWithApprovals(tool, arguments, { approve(service(host), it) }) { call(host, "tools/call", it) }
      ?: error("${service(host)} kept asking for approval. Try again."),
  )

  private fun allowed(app: GoogleApp, names: List<String>) {
    check(app in apps) { "Turn on Google ${app.label} in Android Agent's Settings first." }
    names.forEach { require(it in app.tools) { "Google ${app.label} has no tool $it for the agent." } }
  }

  private suspend fun authorize(scopes: List<Scope>, consent: suspend (PendingIntent) -> Intent?): AuthorizationResult {
    val result = authorization.authorize(request(scopes)).await()
    if (!result.hasResolution()) return result
    val data = consent(checkNotNull(result.pendingIntent)) ?: error("Google sign-in was cancelled.")
    return authorization.getAuthorizationResultFromIntent(data).also { granted ->
      // Google's consent screen lets the user untick scopes, and later calls fail without them.
      check(scopes.all { it.scopeUri == "email" || it.scopeUri in granted.grantedScopes }) {
        "Android Agent needs all the access Google asked for. Try again and allow everything."
      }
    }
  }

  /** Asks for [scopes] on the signed-in account, or lets the user pick one when signed out. */
  private fun request(scopes: List<Scope>) = AuthorizationRequest.builder().setRequestedScopes(scopes)
    .apply { account?.let { setAccount(Account(it, "com.google")) } }
    .build()

  private fun save(apps: List<GoogleApp>) {
    check(preferences.edit().putStringSet(APPS, apps.map { it.id }.toSet()).commit()) { "Could not save the Google apps." }
  }

  /** Sends one JSON-RPC request to [host] and returns its reply, retrying once with a new token after a 401. */
  private suspend fun call(host: String, method: String, params: JsonObject?): JsonObject {
    checkNotNull(account) { NOT_SIGNED_IN }
    var token = token()
    var reply = withContext(Dispatchers.IO) { post(host, token, method, params) }
    if (reply.status == 401) {
      // Google Play services cached a token Google no longer accepts.
      authorization.clearToken(ClearTokenRequest.builder().setToken(token).build()).await()
      token = token()
      reply = withContext(Dispatchers.IO) { post(host, token, method, params) }
    }
    return rpcResult(host, reply.status, reply.body)
  }

  private suspend fun token(): String {
    val result = authorization.authorize(request(scopes(apps))).await()
    if (result.hasResolution()) {
      // The access was revoked elsewhere, so only signing in again helps. Apps start off, so sign-in asks for Tasks only.
      preferences.edit().remove(ACCOUNT).remove(APPS).commit()
      error(NOT_SIGNED_IN)
    }
    return checkNotNull(result.accessToken) { NOT_SIGNED_IN }
  }

  private fun post(host: String, token: String, method: String, params: JsonObject?): Reply {
    val body = rpcRequest(method, params).toString()
    val connection = URL("https://$host/mcp/v1self").openConnection() as HttpURLConnection
    return try {
      connection.requestMethod = "POST"
      connection.connectTimeout = 15_000
      connection.readTimeout = 30_000
      connection.doOutput = true
      connection.setRequestProperty("Authorization", "Bearer $token")
      connection.setRequestProperty("Content-Type", "application/json")
      connection.setRequestProperty("Accept", "application/json, text/event-stream")
      // The 2026-07-28 protocol, where a call can return a question for the user. It repeats the method in headers.
      connection.setRequestProperty("MCP-Protocol-Version", PROTOCOL)
      connection.setRequestProperty("Mcp-Method", method)
      params?.text("name")?.let { connection.setRequestProperty("Mcp-Name", it) }
      connection.outputStream.use { it.write(body.toByteArray()) }
      val status = connection.responseCode
      val stream = if (status in 200..299) connection.inputStream else connection.errorStream
      Reply(status, stream?.bufferedReader()?.use { it.readText() }.orEmpty())
    } catch (_: IOException) {
      error("Could not reach ${service(host)}. Check the connection and try again.")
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
    const val USER_INFO = "https://openidconnect.googleapis.com/v1/userinfo"
    const val ACCOUNT = "account"
    const val APPS = "apps"
    const val NOT_SIGNED_IN = "Sign in with Google in Android Agent's Settings first."

    fun scopes(apps: List<GoogleApp>) = (listOf(Scope(TASKS_SCOPE), Scope("email")) +
      apps.distinct().flatMap { app -> app.scopes.map { Scope("https://www.googleapis.com/auth/$it") } })

    const val TASKS_SCOPE = "https://www.googleapis.com/auth/tasks"
  }
}

/** A question Google asks before a call runs. The user picks one of [options], pairs of value and label. */
data class Approval(
  val key: String,
  val field: String,
  val title: String,
  val message: String,
  val options: List<Pair<String, String>>,
)

/** The questions in an `input_required` result. Android Agent shows single-choice forms, which is what Google sends. */
internal fun approvals(result: JsonObject): List<Approval> =
  result["inputRequests"]?.jsonObject.orEmpty().ifEmpty { error("Google asked for input without a question.") }
    .map { (key, request) ->
    val params = request.jsonObject["params"]?.jsonObject
    val (field, property) = params?.get("requestedSchema")?.jsonObject?.get("properties")?.jsonObject?.entries
      ?.singleOrNull()
      ?.takeIf { request.jsonObject.text("method") == "elicitation/create" && (params.text("mode") ?: "form") == "form" }
      ?.let { it.key to it.value.jsonObject }
      ?: error("Google asked a question Android Agent can't show.")
    val values = property["enum"]?.jsonArray?.map { it.jsonPrimitive.content }?.takeIf { it.isNotEmpty() }
      ?: error("Google asked a question Android Agent can't show.")
    val labels = property["enumNames"]?.jsonArray?.map { it.jsonPrimitive.content }?.takeIf { it.size == values.size } ?: values
    Approval(
      key = key,
      field = field,
      title = property.text("title") ?: "Allow Android Agent?",
      // Google writes the message in Markdown; only its bold marks show up in plain text.
      message = params.text("message").orEmpty().replace("**", ""),
      options = values.zip(labels),
    )
  }

/** The reply to [approval]: the chosen value, or a decline when the user dismissed the question. */
/**
 * Calls [tool] through [send], which posts one `tools/call` with the given params and returns its result. When the
 * server first needs the user's approval, such as to read mail from outside senders, it asks through [approve] and
 * sends the same call again with the answers. Returns null when the server still asks after [MAX_APPROVAL_ROUNDS].
 */
internal suspend fun callWithApprovals(
  tool: String,
  arguments: JsonObject,
  approve: suspend (Approval) -> String?,
  send: suspend (JsonObject) -> JsonObject,
): JsonObject? {
  var state: JsonElement? = null
  var answers: JsonObject? = null
  for (round in 0..MAX_APPROVAL_ROUNDS) {
    val result = send(buildJsonObject {
      put("name", tool)
      put("arguments", arguments)
      state?.let { put("requestState", it) }
      answers?.let { put("inputResponses", it) }
    })
    if (result.text("resultType") != "input_required") return result
    if (round == MAX_APPROVAL_ROUNDS) break
    state = result["requestState"]
    answers = JsonObject(approvals(result).associate { it.key to answer(it, approve(it)) })
  }
  return null
}

/** A JSON-RPC request for [method], with the client metadata every 2026-07-28 request carries. */
internal fun rpcRequest(method: String, params: JsonObject?) = buildJsonObject {
  put("jsonrpc", "2.0")
  put("id", requestIds.incrementAndGet())
  put("method", method)
  put("params", JsonObject((params ?: JsonObject(emptyMap())) + ("_meta" to CLIENT)))
}

/** The user's [choice], or a cancel when they dismissed the question. */
internal fun answer(approval: Approval, choice: String?) = buildJsonObject {
  if (choice == null) {
    put("action", "cancel")
  } else {
    put("action", "accept")
    putJsonObject("content") { put(approval.field, choice) }
  }
}

private val GoogleApp.label get() = id.replaceFirstChar(Char::uppercase)

/** "Google Tasks" for tasksmcp.googleapis.com, used in error messages. */
internal fun service(host: String) = "Google " + host.substringBefore("mcp.").replaceFirstChar(Char::uppercase)

/** Reads the result of a JSON-RPC reply from [host], sent as JSON or as server-sent events. */
internal fun rpcResult(host: String, status: Int, body: String): JsonObject {
  val json = body.takeUnless { it.trimStart().startsWith("event:") || it.trimStart().startsWith("data:") }
    ?: body.lines().last { it.startsWith("data:") }.removePrefix("data:")
  val reply = runCatching { Json.parseToJsonElement(json).jsonObject }.getOrNull()
    ?: error("${service(host)} failed with HTTP $status. Try again.")
  reply["error"]?.let { error("${service(host)} failed: ${it.jsonObject["message"]?.jsonPrimitive?.contentOrNull ?: it}") }
  val result = reply["result"]?.jsonObject ?: error("${service(host)} failed with HTTP $status. Try again.")
  if (status !in 200..299) error("${service(host)}: ${errorText(result) ?: "HTTP $status"}")
  return result
}

/** Fails with the tool's message when a `tools/call` result reports an error. */
internal fun toolResult(host: String, result: JsonObject): JsonObject {
  if (result["isError"]?.jsonPrimitive?.booleanOrNull == true) error("${service(host)}: ${errorText(result) ?: "the call failed."}")
  return result
}

private fun errorText(result: JsonObject) =
  result["content"]?.jsonArray?.firstNotNullOfOrNull { it.jsonObject["text"]?.jsonPrimitive?.contentOrNull }

/** A tool from `tools/list` as the model needs it: name, description and input schema without output-only fields. */
internal fun modelTool(tool: JsonObject) = buildJsonObject {
  put("name", tool["name"] ?: JsonNull)
  put("description", tool["description"] ?: JsonNull)
  put("inputSchema", tool["inputSchema"]?.let(::inputOnly) ?: JsonObject(emptyMap()))
}

private fun inputOnly(schema: JsonElement): JsonElement? = when (schema) {
  is JsonObject -> if (schema["readOnly"]?.jsonPrimitive?.booleanOrNull == true) null else JsonObject(
    schema.filterKeys { it !in DROPPED_KEYWORDS }.mapNotNull { (key, value) ->
      if (key == "properties" && value is JsonObject) {
        key to JsonObject(value.mapNotNull { (name, property) -> inputOnly(property)?.let { name to it } }.toMap())
      } else {
        inputOnly(value)?.let { key to it }
      }
    }.toMap(),
  )
  is JsonArray -> JsonArray(schema.mapNotNull(::inputOnly))
  else -> schema
}

private val DROPPED_KEYWORDS = setOf("format", "title", "readOnly", "\$schema")

/**
 * A `tools/call` result for the model: its structured content, or else its text. Results longer than
 * [MAX_RESULT_CHARS] are cut, so one long thread can't fill the model's context.
 */
internal fun modelResult(result: JsonObject): JsonElement {
  val content = result["structuredContent"]
    ?: result["content"]?.jsonArray?.mapNotNull { it.jsonObject["text"]?.jsonPrimitive?.contentOrNull }
      ?.joinToString("\n")?.let(::JsonPrimitive)
    ?: JsonObject(emptyMap())
  val text = content.toString()
  if (text.length <= MAX_RESULT_CHARS) return content
  return buildJsonObject {
    put("truncated", "The result was cut to its first $MAX_RESULT_CHARS characters. Ask for less, such as fewer results.")
    put("partial", text.take(MAX_RESULT_CHARS))
  }
}

private const val MAX_RESULT_CHARS = 24_000
private const val MAX_APPROVAL_ROUNDS = 4
private const val PROTOCOL = "2026-07-28"

// The protocol wants a new ID when a call is sent again with answers.
private val requestIds = AtomicLong()

// Sent with every request: the protocol has no session, and form questions are what Android Agent can show.
private val CLIENT = buildJsonObject {
  put("io.modelcontextprotocol/protocolVersion", PROTOCOL)
  putJsonObject("io.modelcontextprotocol/clientInfo") {
    put("name", "Android Agent")
    put("version", "1")
  }
  putJsonObject("io.modelcontextprotocol/clientCapabilities") {
    putJsonObject("elicitation") { putJsonObject("form") {} }
  }
}

internal fun JsonObject.text(key: String) = get(key)?.jsonPrimitive?.contentOrNull?.takeIf(String::isNotEmpty)

internal suspend fun <T> Task<T>.await(): T = suspendCancellableCoroutine { continuation ->
  addOnSuccessListener { continuation.resume(it) }
  addOnFailureListener { continuation.resumeWithException(it) }
  addOnCanceledListener { continuation.cancel() }
}
