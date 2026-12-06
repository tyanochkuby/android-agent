package io.github.tyanochkuby.androidagent

import android.app.Activity
import android.app.ActivityOptions
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.Settings
import androidx.activity.result.ActivityResultLauncher
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts.StartIntentSenderForResult
import androidx.annotation.RequiresApi
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReadableArray
import io.github.tyanochkuby.androidagent.assistant.SpeechModel
import io.github.tyanochkuby.androidagent.assistant.VoiceTurns
import io.github.tyanochkuby.androidagent.tasks.CapturedScreen
import io.github.tyanochkuby.androidagent.tasks.ScreenConsent
import io.github.tyanochkuby.androidagent.chatgpt.ChatGPTException
import io.github.tyanochkuby.androidagent.google.GoogleApp
import io.github.tyanochkuby.androidagent.tasks.ScreenGrants
import io.github.tyanochkuby.androidagent.tasks.UiSession
import io.github.tyanochkuby.androidagent.tasks.WindowObserver
import io.github.tyanochkuby.androidagent.tasks.TaskRequest
import io.github.tyanochkuby.androidagent.tasks.taskJson
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlin.coroutines.resume
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

class TaskModule(private val context: ReactApplicationContext) : NativeTasksSpec(context) {
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
  private val application = context.applicationContext as MainApplication
  private val executor = application.taskExecutor
  private val conversation = application.conversation
  private val chatgpt = application.chatgpt
  private val screenshots = application.screenshots
  private val timers = application.timers
  private val google = application.google
  private val googleTasks = application.googleTasks
  private val deadlines = mutableMapOf<String, CompletableDeferred<Unit>>()

  override fun waitForInferenceDeadline(id: String, milliseconds: Double, promise: Promise) = respond(promise) {
    require(milliseconds in 0.0..ScreenGrants.LIFETIME_MS.toDouble())
    val cancelled = CompletableDeferred<Unit>()
    check(id !in deadlines) { "The inference deadline is already running." }
    deadlines[id] = cancelled
    try {
      withTimeoutOrNull(milliseconds.toLong()) { cancelled.await() }
      null
    } finally {
      deadlines.remove(id)
    }
  }

  override fun cancelInferenceDeadline(id: String, promise: Promise) = respond(promise) {
    deadlines[id]?.complete(Unit)
    null
  }

  // Turns run in JavaScript, so a turn still running when this runtime starts was interrupted.
  private val recoveryLock = Mutex()
  private var recovered = false

  private suspend fun recoverConversation() = recoveryLock.withLock {
    if (!recovered) {
      conversation.interruptRunning()
      recovered = true
    }
  }

  override fun getName() = NAME

  override fun submit(request: String, turn: String?, promise: Promise) = respond(promise) {
    check(uiSession == null) { "Close the UI workflow before submitting another task." }
    require(request.length <= 65_536) { "Task request is too large." }
    val parsed = taskJson.decodeFromString<TaskRequest>(request)
    parsed.validate()
    if (turn != null) recoverConversation()
    taskJson.encodeToString(executor.submit(parsed, turn))
  }

  override fun read(id: String?, promise: Promise) = respond(promise) {
    executor.read(id)?.let { taskJson.encodeToString(it) }
  }

  override fun list(before: String?, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    taskJson.encodeToString(executor.list(before, limit.toInt()))
  }

  override fun readConversation(before: String?, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    recoverConversation()
    taskJson.encodeToString(conversation.read(before, limit.toInt()))
  }

  override fun readCompletedTurns(after: String?, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    recoverConversation()
    taskJson.encodeToString(conversation.readCompleted(after, limit.toInt()))
  }

  override fun readSessions(before: String?, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    recoverConversation()
    taskJson.encodeToString(conversation.sessions(before, limit.toInt()))
  }

  override fun readSessionTurns(session: String, after: String?, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    recoverConversation()
    taskJson.encodeToString(conversation.sessionTurns(session, after, limit.toInt()))
  }

  override fun readUnnamedSessions(before: String?, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    recoverConversation()
    taskJson.encodeToString(conversation.unnamedSessions(before, limit.toInt()))
  }

  override fun saveSessionName(session: String, title: String, summary: String, through: String, promise: Promise) =
    respond(promise) {
      recoverConversation()
      conversation.saveSessionName(session, title, summary, through)
      null
    }

  override fun searchTurns(query: String, limit: Double, promise: Promise) = respond(promise) {
    require(limit in 1.0..20.0 && limit % 1 == 0.0) { "Use a limit from 1 to 20." }
    recoverConversation()
    taskJson.encodeToString(conversation.search(query, limit.toInt()))
  }

  override fun readCheckpoint(promise: Promise) = respond(promise) {
    recoverConversation()
    conversation.readCheckpoint()?.let { taskJson.encodeToString(it) }
  }

  override fun saveCheckpoint(summary: String, covers: String, promise: Promise) = respond(promise) {
    recoverConversation()
    conversation.saveCheckpoint(summary, covers)
    null
  }

  override fun startTurn(prompt: String, attempt: String, owner: String?, promise: Promise) = respond(promise) {
    recoverConversation()
    conversation.start(prompt, attempt, owner)
  }

  override fun completeTurn(id: String, reply: String, promise: Promise) = respond(promise) {
    recoverConversation()
    conversation.complete(id, reply)
    null
  }

  override fun failTurn(id: String, detail: String, promise: Promise) = respond(promise) {
    recoverConversation()
    conversation.fail(id, detail)
    null
  }

  // Connection settings stay on the device so a voice turn can run while Android Agent is closed.
  private val preferences = context.getSharedPreferences(SETTINGS, Context.MODE_PRIVATE)

  override fun readSettings(promise: Promise) = respond(promise) {
    preferences.getString(SETTINGS, null)
  }

  override fun saveSettings(settings: String, promise: Promise) = respond(promise) {
    check(preferences.edit().putString(SETTINGS, settings).commit()) { "Could not save the settings." }
    null
  }

  // Kept apart from the settings, which a disconnect rewrites.
  private val memories = context.getSharedPreferences(MEMORIES, Context.MODE_PRIVATE)

  override fun readMemories(promise: Promise) = respond(promise) {
    memories.getString(MEMORIES, null)
  }

  override fun saveMemories(memories: String, promise: Promise) = respond(promise) {
    check(this.memories.edit().putString(MEMORIES, memories).commit()) { "Could not save the memories." }
    null
  }

  private val speechModel by lazy { SpeechModel(application) }

  override fun speechModelStatus(promise: Promise) = respond(promise) {
    if (!context.resources.getBoolean(R.bool.assistant_prototype_enabled)) null
    else if (speechModel.installed) "ready" else "missing"
  }

  override fun installSpeechModel(promise: Promise) = respond(promise) {
    check(context.resources.getBoolean(R.bool.assistant_prototype_enabled))
    speechModel.install()
    null
  }

  override fun chatgptStatus(promise: Promise) = respond(promise) {
    chatgpt.status()?.let { taskJson.encodeToString(it) }
  }

  override fun chatgptSignIn(promise: Promise) = respond(promise) {
    val connection = chatgpt.signIn({ url ->
      val activity = checkNotNull(MainActivity.foregroundSession?.activity) { "Open Android Agent first." }
      activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
    }, MainActivity::awaitForeground)
    taskJson.encodeToString(connection)
  }

  override fun chatgptCancelSignIn(promise: Promise) = respond(promise) {
    chatgpt.cancelSignIn()
    null
  }

  override fun chatgptConnect(promise: Promise) = respond(promise) {
    taskJson.encodeToString(chatgpt.connect())
  }

  override fun chatgptSignOut(promise: Promise) = respond(promise) {
    withContext(Dispatchers.IO) { screenshots.clear() }
    chatgpt.signOut().toString()
  }

  override fun chatgptRespond(account: String, instructions: String, input: String, promise: Promise) = respond(promise) {
    val reply = chatgpt.respond(account, instructions, input) { screenAccessActive(it) }
    buildJsonObject {
      put("text", reply.text)
      put("inputTokens", reply.inputTokens)
    }.toString()
  }

  override fun screenSharing(promise: Promise) = respond(promise) {
    ScreenConsent.enabled(context).toString()
  }

  private fun screenAccessActive(grant: String?) =
    ScreenConsent.enabled(context) && (grant == null || ScreenGrants.active(grant) != null)

  override fun screenAccessActive(grant: String?, promise: Promise) = respond(promise) {
    screenAccessActive(grant).toString()
  }

  private val typedGrants = mutableSetOf<String>()
  private var invalidated = false

  override fun beginTypedScreenAccess(promise: Promise) = respond(promise) {
    synchronized(typedGrants) {
      check(!invalidated) { "The agent runtime ended." }
      if (ScreenConsent.enabled(context)) ScreenGrants.grant().id.also { typedGrants.add(it) } else null
    }
  }

  override fun endTypedScreenAccess(grant: String, promise: Promise) = respond(promise) {
    synchronized(typedGrants) {
      if (typedGrants.remove(grant)) ScreenGrants.revoke(grant)
    }
    null
  }

  /** Turning sharing off ends any open UI session and deletes every kept screenshot. */
  override fun setScreenSharing(enabled: Boolean, promise: Promise) = respond(promise) {
    ScreenConsent.set(context, enabled)
    if (!enabled) {
      closeUi()
      ScreenGrants.clear()
      withContext(Dispatchers.IO) { screenshots.clear() }
    }
    null
  }

  /**
   * Captures the open UI session's window for the connected account and keeps it. Resolves null when the window is not
   * ready yet; call again.
   */
  override fun captureUi(promise: Promise) = respond(promise) {
    check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
    check(Build.VERSION.SDK_INT >= 34) { "Screenshots need Android 14 or later." }
    val session = checkNotNull(uiSession) { "Open an app first." }
    val owner = owner()
    // React Native timers can pause when the target app opens.
    delay(250)
    val capture = session.capture() ?: return@respond null
    check(uiSession === session && session.hasAccess()) { "Screen sharing ended during the capture." }
    val screenshot = withContext(Dispatchers.IO) {
      screenshots.save(owner, capture.app, capture.jpeg) {
        check(session.hasAccess() && owner() == owner) { "Screen sharing ended during the capture." }
      }
    }
    taskJson.encodeToString(CapturedScreen(screenshot, capture.snapshot))
  }

  /** The connected account's kept screenshots, newest first. */
  override fun listScreenshots(grant: String?, promise: Promise) = respond(promise) {
    check(screenAccessActive(grant)) { "Screen access for this request ended." }
    val owner = owner()
    val saved = withContext(Dispatchers.IO) { screenshots.list(owner) }
    check(screenAccessActive(grant)) { "Screen access for this request ended." }
    taskJson.encodeToString(saved)
  }

  // Screenshots belong to the saved connection, matching the conversation history owner.
  private fun owner(): String {
    val session = preferences.getString(SETTINGS, null)
      ?.let { taskJson.parseToJsonElement(it).jsonObject["session"]?.jsonObject }
    val id = checkNotNull(session?.get("id")?.jsonPrimitive?.contentOrNull) { "Sign in with ChatGPT in Android Agent." }
    return "${if (session["chatgpt"]?.jsonPrimitive?.booleanOrNull == true) "chatgpt" else "companion"}:$id"
  }

  override fun startTimer(seconds: Double, label: String?, promise: Promise) = respond(promise) {
    require(seconds % 1 == 0.0) { "Use whole seconds." }
    taskJson.encodeToString(timers.start(seconds.toInt(), label))
  }

  override fun listTimers(promise: Promise) = respond(promise) {
    taskJson.encodeToString(timers.list())
  }

  override fun cancelTimer(id: String, promise: Promise) = respond(promise) {
    taskJson.encodeToString(checkNotNull(timers.cancel(id)) { "No running timer has this ID." })
  }

  override fun googleAccount(promise: Promise) = respond(promise) { google.account }

  override fun googleSignIn(promise: Promise) = respond(promise) { google.signIn(::googleConsent) }

  override fun googleSignOut(promise: Promise) = respond(promise) {
    google.signOut()
    null
  }

  override fun googleApps(promise: Promise) = respond(promise) { taskJson.encodeToString(google.apps.map { it.id }) }

  override fun enableGoogleApp(app: String, promise: Promise) = respond(promise) {
    google.enable(GoogleApp.of(app), ::googleConsent)
    null
  }

  override fun disableGoogleApp(app: String, promise: Promise) = respond(promise) {
    google.disable(GoogleApp.of(app))
    null
  }

  override fun loadGoogleTools(app: String, names: ReadableArray, promise: Promise) = respond(promise) {
    val tools = google.tools(GoogleApp.of(app), names.toArrayList().map { it as String })
    JsonArray(tools).toString()
  }

  override fun callGoogle(app: String, name: String, arguments: String, promise: Promise) = respond(promise) {
    google.use(GoogleApp.of(app), name, Json.parseToJsonElement(arguments).jsonObject).toString()
  }

  // Shows Google's account picker or consent screen over Android Agent and returns its result, or null when dismissed.
  private suspend fun googleConsent(consent: PendingIntent): Intent? {
    val activity = checkNotNull(MainActivity.foregroundSession?.activity) { "Open Android Agent first." }
    return suspendCancellableCoroutine { continuation ->
      lateinit var launcher: ActivityResultLauncher<IntentSenderRequest>
      launcher = activity.activityResultRegistry.register("google-sign-in", StartIntentSenderForResult()) {
        launcher.unregister()
        continuation.resume(it.data.takeIf { _ -> it.resultCode == Activity.RESULT_OK })
      }
      launcher.launch(IntentSenderRequest.Builder(consent).build())
    }
  }

  override fun addGoogleTask(title: String, notes: String?, date: String?, time: String?, promise: Promise) =
    respond(promise) { taskJson.encodeToString(googleTasks.add(title, notes, date, time)) }

  override fun listGoogleTasks(completed: Boolean, promise: Promise) = respond(promise) {
    taskJson.encodeToString(googleTasks.list(completed))
  }

  override fun completeGoogleTask(id: String, promise: Promise) = respond(promise) {
    taskJson.encodeToString(googleTasks.complete(id))
  }

  override fun finishVoiceTurn(id: String, text: String, failed: Boolean, promise: Promise) = respond(promise) {
    VoiceTurns.finish(id, text, failed)
    null
  }

  override fun acceptVoiceReply(id: String, reply: String, promise: Promise) = respond(promise) {
    VoiceTurns.acceptReply(id, context, reply).toString()
  }

  override fun resume(id: String, promise: Promise) = respond(promise) {
    check(uiSession == null) { "Close the UI workflow before resuming another task." }
    taskJson.encodeToString(executor.resume(id))
  }

  override fun cancel(id: String, promise: Promise) = respond(promise) {
    taskJson.encodeToString(executor.cancel(id))
  }

  override fun isAppControlOn(promise: Promise) {
    promise.resolve(WindowObserver.connected != null)
  }

  override fun openAccessibilitySettings(promise: Promise) = respond(promise) {
    val activity = checkNotNull(MainActivity.foregroundSession?.activity) { "Open Android Agent first." }
    activity.startActivity(Intent(Settings.ACTION_ACCESSIBILITY_SETTINGS))
    null
  }

  private var uiSession: UiSession? = null

  override fun openSettingsPage(page: String, grant: String?, promise: Promise) = respond(promise) {
    val action = when (page) {
      "security" -> Settings.ACTION_SECURITY_SETTINGS
      "about" -> Settings.ACTION_DEVICE_INFO_SETTINGS
      else -> error("Unknown Settings page.")
    }
    val intent = Intent(action)
    val system = context.packageManager.resolveActivity(intent, android.content.pm.PackageManager.MATCH_SYSTEM_ONLY)
      ?.activityInfo ?: error("Android could not find this Settings page.")
    intent.component = ComponentName(system.packageName, system.name)
    check(screenAccessActive(grant)) { "Screen access for this request ended." }
    val source = grant?.let { ScreenGrants.active(it)?.source }
    if (source != null) {
      val observer = checkNotNull(WindowObserver.connected) { "Enable Android Agent in Accessibility settings." }
      observer.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    } else {
      val activity = checkNotNull(MainActivity.foregroundSession?.activity) { "Open Android Agent first." }
      activity.startActivity(intent)
    }
    "issued"
  }

  override fun findApps(name: String, promise: Promise) = respond(promise) {
    check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
    require(name.isNotBlank() && name.length <= 80)
    val manager = context.packageManager
    val query = name.trim()
    val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
    val matches = manager.queryIntentActivities(launcher, 0).asSequence()
      .map { it.loadLabel(manager).toString() to it.activityInfo.packageName }
      .filter { (label, _) -> label.contains(query, ignoreCase = true) }
      .distinct()
      .sortedBy { (label, _) -> !label.equals(query, ignoreCase = true) }
      .take(12)
      .map { (label, packageName) -> mapOf("name" to label, "packageName" to packageName) }
      .toList()
    taskJson.encodeToString(matches)
  }

  private fun sharesheetActivity() = context.packageManager.resolveActivity(
    Intent.createChooser(Intent(Intent.ACTION_SEND).setType("image/*"), null),
    PackageManager.MATCH_SYSTEM_ONLY,
  )?.activityInfo

  override fun startUi(app: String, grant: String?, attachOnly: Boolean, url: String?, promise: Promise) = respond(promise) {
    check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
    check(uiSession == null) { "Close the current UI session first." }
    check(app != sharesheetActivity()?.packageName) { "Open the Android Sharesheet from the app that is sharing." }
    val observer = checkNotNull(WindowObserver.connected) { "Enable Android Agent in Accessibility settings." }
    val link = url?.let {
      val uri = Uri.parse(it)
      require(!attachOnly && it.length <= 2048 && uri.scheme == "https" &&
        !uri.host.isNullOrBlank() && uri.userInfo == null) { "Provide a valid HTTPS link." }
      Intent(Intent.ACTION_VIEW, uri).setPackage(app)
    }
    val access = grant?.let { checkNotNull(ScreenGrants.active(it)) { "Screen access for this request ended." } }
    if (access?.source != null) {
      return@respond if (Build.VERSION.SDK_INT >= 36) startGrantedUi(app, access.id, attachOnly, observer, link)
      else error("Screen sharing for voice requests needs Android 16.")
    }
    val foreground = checkNotNull(MainActivity.foregroundSession) { "Open Android Agent first." }
    require(app.matches(PACKAGE_NAME) && app != foreground.activity.packageName) { "Choose a valid external app." }
    val expiresAt = access?.expiresAt ?: SystemClock.elapsedRealtime() + 60_000
    val session = UiSession(observer, app, expiresAt) { screenAccessActive(grant) }
    uiSession = session
    try {
      check(executor.read(null)?.finished != false) { "Finish the current task first." }
      check(MainActivity.foregroundSession === foreground && WindowObserver.connected === observer && uiSession === session) {
        "Return to Android Agent and start the workflow again."
      }
      check(screenAccessActive(grant)) { "Screen access for this request ended." }
      val activity = foreground.activity
      val launch = link ?: activity.packageManager.getLaunchIntentForPackage(app)
      if (launch != null) {
        activity.startActivity(launch)
      } else if (Build.VERSION.SDK_INT >= 33) {
        activity.startIntentSender(activity.packageManager.getLaunchIntentSenderForPackage(app), null, 0, 0, 0)
      } else {
        throw IllegalStateException("Install the target app first.")
      }
      observer.session = session
      null
    } catch (error: Exception) {
      if (uiSession === session) closeUi()
      throw error
    }
  }

  /**
   * Starts a session for a voice request whose screen sharing the user allowed. An app already in front, such as the
   * one the user asked from, is read where it is. Any other app is launched from the Accessibility service, which
   * Android lets start activities from the background.
   */
  @RequiresApi(36)
  private suspend fun startGrantedUi(app: String, id: String, attachOnly: Boolean, observer: WindowObserver, link: Intent?): String? {
    require(app.matches(PACKAGE_NAME) && app != context.packageName) { "Choose a valid external app." }
    check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
    check(executor.read(null)?.finished != false) { "Finish the current task first." }
    val grant = checkNotNull(ScreenGrants.active(id)) { "Screen sharing for this request ended." }
    check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
    if (attachOnly) check(grant.source == app && observer.activePackage() == app) { "The source app is no longer in front." }
    val session = UiSession(observer, app, grant.expiresAt) { screenAccessActive(id) }
    uiSession = session
    try {
      if (link != null) {
        observer.startActivity(link.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      } else if (!attachOnly && observer.activePackage() != app) {
        val options = ActivityOptions.makeBasic()
          .setPendingIntentBackgroundActivityStartMode(ActivityOptions.MODE_BACKGROUND_ACTIVITY_START_ALLOW_ALWAYS)
        observer.startIntentSender(
          observer.packageManager.getLaunchIntentSenderForPackage(app), null,
          Intent.FLAG_ACTIVITY_NEW_TASK, Intent.FLAG_ACTIVITY_NEW_TASK, 0, options.toBundle(),
        )
      }
      observer.session = session
    } catch (error: Exception) {
      if (uiSession === session) closeUi()
      throw error
    }
    return null
  }

  override fun observeUi(promise: Promise) = respond(promise) {
    val session = checkNotNull(uiSession)
    // Let a cold start reach the foreground even if React Native timers are paused.
    repeat(8) {
      delay(250)
      check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
      session.observe()?.let { return@respond taskJson.encodeToString(it) }
    }
    null
  }

  override fun actUi(snapshot: String, element: Double, witness: Double, text: String?, action: String?, promise: Promise) = respond(promise) {
    var command = action
    var chooserClasses = emptySet<String>()
    if (action == "verify_landing:wallpaper") {
      val activity = context.packageManager.resolveActivity(
        Intent(Intent.ACTION_SET_WALLPAPER), android.content.pm.PackageManager.MATCH_SYSTEM_ONLY,
      )?.activityInfo ?: error("Android's wallpaper picker is unavailable.")
      command = "verify_landing:${activity.packageName}"
    }
    if (action?.startsWith("handoff:") == true) {
      val destination = action.substringAfter(':')
      require(text == null && (destination == "sharesheet" || destination == "android" || destination.matches(PACKAGE_NAME)))
      val activity = sharesheetActivity()
      check(destination != "sharesheet" || activity != null) { "Android Sharesheet is unavailable." }
      if (activity != null && (destination == "sharesheet" || destination == activity.packageName)) {
        command = "handoff:${activity.packageName}"
        chooserClasses = setOfNotNull(activity.name, activity.targetActivity)
      }
    }
    require(element in 0.0..399.0 && element % 1 == 0.0)
    require(witness in 0.0..399.0 && witness % 1 == 0.0)
    check(ScreenConsent.enabled(context)) { ScreenConsent.OFF }
    checkNotNull(uiSession).act(snapshot, element.toInt(), witness.toInt(), text, command, chooserClasses)
  }

  override fun stopUi(promise: Promise) = respond(promise) {
    closeUi()
    null
  }

  private fun closeUi() {
    uiSession?.stop()
    val observer = WindowObserver.connected
    if (observer?.session === uiSession) observer?.session = null
    uiSession = null
  }

  override fun invalidate() {
    synchronized(typedGrants) {
      invalidated = true
      typedGrants.forEach(ScreenGrants::revoke)
      typedGrants.clear()
    }
    VoiceTurns.invalidate(context)
    closeUi()
    scope.cancel()
    super.invalidate()
  }

  private fun respond(promise: Promise, operation: suspend () -> String?) {
    scope.launch {
      try {
        promise.resolve(operation())
      } catch (error: CancellationException) {
        throw error
      } catch (error: Exception) {
        promise.reject(if (error is ChatGPTException) error.code else "E_TASK", error)
      }
    }
  }

  companion object {
    private val PACKAGE_NAME = Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z][A-Za-z0-9_]*)+")
    private const val SETTINGS = "settings"
    private const val MEMORIES = "memories"
    internal fun hasSavedConnection(context: Context): Boolean = runCatching {
      val saved = context.getSharedPreferences(SETTINGS, Context.MODE_PRIVATE).getString(SETTINGS, null)
        ?: return false
      !taskJson.parseToJsonElement(saved).jsonObject["session"]?.jsonObject
        ?.get("id")?.jsonPrimitive?.contentOrNull.isNullOrBlank()
    }.getOrDefault(false)

    const val NAME = "NativeTasks"
  }
}
