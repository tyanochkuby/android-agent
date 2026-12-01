package io.github.tyanochkuby.androidagent.assistant

import android.content.Intent
import android.app.KeyguardManager
import android.os.PowerManager
import android.provider.AlarmClock
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.facebook.react.ReactApplication
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import io.github.tyanochkuby.androidagent.tasks.ScreenGrants
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Hands a final transcript to the shared React Native runtime as the `VoiceTurn` headless task, starting the runtime
 * without an Activity when needed. Pending turns live only in memory, so a turn lost with the process is never replayed.
 * Call [start] and [finish] on the main thread.
 */
internal object VoiceTurns {
  private val main = Handler(Looper.getMainLooper())
  private data class Pending(
    val result: (String, Boolean) -> Unit,
    val timeout: Runnable,
    val screen: ScreenGrants.Grant?,
    val service: AssistantService,
    val expiresAt: Long,
    var timerIssued: Boolean = false,
    var runtime: ReactContext? = null,
  )
  private val pending = mutableMapOf<String, Pending>()

  /**
   * Starts one turn. [screen] is the screen sharing the user allowed for it, revoked when the turn ends.
   * [onResult] receives the reply, or the failure text with `failed = true`.
   */
  fun start(context: AssistantService, transcript: String, screen: ScreenGrants.Grant?, onResult: (text: String, failed: Boolean) -> Unit) {
    UiThreadUtil.assertOnUiThread()
    val id = UUID.randomUUID().toString()
    val timeout = Runnable { finish(id, TIMEOUT, true) }
    val expiresAt = SystemClock.elapsedRealtime() + ScreenGrants.LIFETIME_MS
    pending[id] = Pending(onResult, timeout, screen, context, expiresAt)
    main.postDelayed(timeout, ScreenGrants.LIFETIME_MS)
    val data = Arguments.createMap().apply {
      putString("id", id)
      putString("transcript", transcript)
      putDouble("deadline", (System.currentTimeMillis() + ScreenGrants.LIFETIME_MS).toDouble())
      screen?.let {
        putMap("screen", Arguments.createMap().apply {
          putString("grant", it.id)
          putString("source", it.source)
        })
      }
    }
    // Allowed in the foreground because Android Agent's own screen may be open; the JS side reports it busy.
    val task = HeadlessJsTaskConfig("VoiceTurn", data, isAllowedInForeground = true)
    val host = checkNotNull((context.applicationContext as ReactApplication).reactHost)
    val startup = host.start()
    thread(name = "VoiceTurnStartup") {
      val ready = runCatching {
        startup.waitForCompletion(30, TimeUnit.SECONDS) &&
          !startup.isCancelled() && !startup.isFaulted()
      }.getOrDefault(false)
      UiThreadUtil.runOnUiThread {
        val reactContext = if (ready) host.currentReactContext?.takeIf { it.hasActiveReactInstance() } else null
        if (reactContext == null) finish(id, "Android Agent could not start. Try again.", true)
        else run(id, reactContext, task)
      }
    }
  }

  private fun run(id: String, context: ReactContext, task: HeadlessJsTaskConfig) {
    val turn = pending[id] ?: return
    turn.runtime = context
    try {
      HeadlessJsTaskContext.getInstance(context).startTask(task)
    } catch (_: RuntimeException) {
      finish(id, "Android Agent could not start this voice turn.", true)
    }
  }

  fun startTimer(id: String, runtime: ReactContext, seconds: Int) {
    UiThreadUtil.assertOnUiThread()
    require(seconds in 1..86_400)
    val turn = checkNotNull(active(id, runtime)) { "The voice request ended." }
    check(!turn.timerIssued) { "A timer was already requested." }
    val service = turn.service
    check(!service.getSystemService(KeyguardManager::class.java).isKeyguardLocked &&
      service.getSystemService(PowerManager::class.java).isInteractive
    ) { "Unlock the device before setting a timer." }
    turn.timerIssued = true
    service.startActivity(Intent(AlarmClock.ACTION_SET_TIMER)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
      .putExtra(AlarmClock.EXTRA_LENGTH, seconds)
      .putExtra(AlarmClock.EXTRA_SKIP_UI, true))
  }

  private fun active(id: String, runtime: ReactContext) =
    pending[id]?.takeIf { it.runtime === runtime && SystemClock.elapsedRealtime() < it.expiresAt }

  /** Delivers a successful reply before the JavaScript turn records it as completed. */
  fun acceptReply(id: String, runtime: ReactContext, reply: String): Boolean {
    UiThreadUtil.assertOnUiThread()
    val turn = active(id, runtime) ?: return false
    pending.remove(id)
    deliver(turn, reply, false)
    return true
  }

  fun invalidate(context: ReactContext) = UiThreadUtil.runOnUiThread {
    pending.filterValues { it.runtime === context }.keys.toList().forEach { id ->
      finish(id, "Android Agent restarted before replying.", true)
    }
  }

  /** Called by the runtime once per turn. Unknown IDs, such as turns started before a process restart, are ignored. */
  fun finish(id: String, text: String, failed: Boolean) {
    val turn = pending.remove(id) ?: return
    if (SystemClock.elapsedRealtime() >= turn.expiresAt) deliver(turn, TIMEOUT, true)
    else deliver(turn, text, failed)
  }

  private fun deliver(turn: Pending, text: String, failed: Boolean) {
    main.removeCallbacks(turn.timeout)
    turn.screen?.let { ScreenGrants.revoke(it.id) }
    turn.result(text, failed)
  }

  private const val TIMEOUT = "Android Agent did not return a reply in time."
}
