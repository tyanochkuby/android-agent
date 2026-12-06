package io.github.tyanochkuby.androidagent.timers

import android.app.AlarmManager
import android.app.Notification
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.AudioManager
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationChannelCompat
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import io.github.tyanochkuby.androidagent.MainApplication
import io.github.tyanochkuby.androidagent.R
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json

/** [endsAt] is wall-clock milliseconds, so a timer survives a reboot. */
@Serializable
data class Timer(val id: String, val label: String?, val seconds: Int, val endsAt: Long)

/**
 * Timers Android Agent owns. They are kept in app-private preferences, rung by an exact alarm and shown as countdown
 * notifications with a Cancel action, so every timer can be listed and cancelled. A timer is removed when it rings.
 */
internal class Timers(private val context: Context) {
  private val preferences = context.getSharedPreferences("timers", Context.MODE_PRIVATE)
  private val alarms = context.getSystemService(AlarmManager::class.java)
  private val notifications = NotificationManagerCompat.from(context)

  fun list(): List<Timer> = synchronized(this) { saved() }

  fun start(seconds: Int, label: String?): Timer {
    // Android delays app alarms set less than 5 seconds ahead.
    require(seconds in 5..86_400) { "Use 5 to 86400 seconds." }
    require(label == null || label.isNotBlank() && label.length <= 60) { "Use a label of up to 60 characters." }
    check(notifications.areNotificationsEnabled()) { "Allow notifications for Android Agent so timers can ring." }
    // Android 12 lets the user revoke exact alarms, and an inexact one can ring an hour late.
    check(exact) { "Allow Alarms & reminders for Android Agent so timers ring on time." }
    createChannels()
    if (Build.VERSION.SDK_INT >= 26) {
      // The user can block the channel, lower it to silent or pick no sound.
      val ringing = notifications.getNotificationChannelCompat(RINGING)!!
      check(ringing.importance >= NotificationManagerCompat.IMPORTANCE_DEFAULT && ringing.sound.let { it != null && it != Uri.EMPTY }) {
        "Let Android Agent's ${context.getString(R.string.timers_ringing)} notifications make sound so timers can ring."
      }
    }
    val timer = synchronized(this) {
      val saved = saved()
      check(saved.size < MAX_TIMERS) { "Cancel a timer before starting another one." }
      val ids = saved.map(Timer::id).toSet()
      val id = generateSequence { "t-" + (1..6).map { ID_CHARACTERS.random() }.joinToString("") }.first { it !in ids }
      Timer(id, label?.trim(), seconds, System.currentTimeMillis() + seconds * 1_000L).also { save(saved + it) }
    }
    arm(timer)
    return timer
  }

  /** Returns the cancelled timer, or null when no running timer has [id]. */
  fun cancel(id: String): Timer? = remove(id)?.also { notifications.cancel(it.id, COUNTDOWN) }

  /**
   * Arms every saved timer again, since a reboot, an update or a force stop clears alarms. Overdue timers ring now
   * rather than through an alarm, which Android would delay by at least 5 seconds.
   */
  fun restore() = list().forEach { if (it.endsAt <= System.currentTimeMillis()) ring(it.id) else arm(it) }

  /** Called by the alarm. A timer that was cancelled meanwhile stays silent. */
  fun ring(id: String) {
    val timer = remove(id) ?: return
    // A new notification rather than an update, so Android sorts it with alerting ones.
    notifications.cancel(timer.id, COUNTDOWN)
    val notification = builder(RINGING, timer)
      .setContentText(context.getString(R.string.timer_done))
      .setPriority(NotificationCompat.PRIORITY_MAX)
      .setCategory(NotificationCompat.CATEGORY_ALARM)
      .setSound(alarmSound, AudioManager.STREAM_ALARM)
      .setTimeoutAfter(RING_MS)
      .addAction(0, context.getString(R.string.timer_dismiss), broadcast(DISMISS, timer.id))
      .build()
    notification.flags = notification.flags or Notification.FLAG_INSISTENT
    notify(timer, ALARM, notification)
  }

  fun dismiss(id: String) = notifications.cancel(id, ALARM)

  private fun arm(timer: Timer) {
    val alarm = broadcast(RING, timer.id)
    if (exact) {
      // An alarm clock rings on time in Doze, where allow-while-idle alarms are rate limited.
      alarms.setAlarmClock(AlarmManager.AlarmClockInfo(timer.endsAt, openApp), alarm)
    } else {
      alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, timer.endsAt, alarm)
    }
    notify(timer, COUNTDOWN, builder(RUNNING, timer)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setShowWhen(true)
      .setWhen(timer.endsAt)
      .setUsesChronometer(true)
      .setChronometerCountDown(true)
      .addAction(0, context.getString(R.string.timer_cancel), broadcast(CANCEL, timer.id))
      .build())
  }

  private fun remove(id: String): Timer? {
    val timer = synchronized(this) {
      val saved = saved()
      saved.find { it.id == id }?.also { save(saved - it) }
    } ?: return null
    alarms.cancel(broadcast(RING, id))
    return timer
  }

  private fun builder(channel: String, timer: Timer) = NotificationCompat.Builder(context, channel)
    .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
    .setContentTitle(timer.label ?: context.getString(R.string.timer))

  private fun notify(timer: Timer, kind: Int, notification: Notification) {
    createChannels()
    try {
      notifications.notify(timer.id, kind, notification)
    } catch (_: SecurityException) {
      // Notifications were turned off after the timer started. Nothing can be shown.
    }
  }

  private fun createChannels() {
    notifications.createNotificationChannelsCompat(listOf(
      NotificationChannelCompat.Builder(RUNNING, NotificationManagerCompat.IMPORTANCE_LOW)
        .setName(context.getString(R.string.timers_running))
        .build(),
      NotificationChannelCompat.Builder(RINGING, NotificationManagerCompat.IMPORTANCE_HIGH)
        .setName(context.getString(R.string.timers_ringing))
        .setSound(alarmSound, AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_ALARM).build())
        .setVibrationEnabled(true)
        .build(),
    ))
  }

  private val alarmSound: Uri get() = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)

  private val exact get() = Build.VERSION.SDK_INT < 31 || alarms.canScheduleExactAlarms()

  // Shown by the system for the next alarm clock.
  private val openApp: PendingIntent get() = PendingIntent.getActivity(
    context,
    0,
    context.packageManager.getLaunchIntentForPackage(context.packageName),
    PendingIntent.FLAG_IMMUTABLE,
  )

  // The timer ID in the data URI keeps one pending intent per timer and action.
  private fun broadcast(action: String, id: String) = PendingIntent.getBroadcast(
    context,
    0,
    Intent(action, Uri.fromParts("timer", id, null), context, TimerReceiver::class.java),
    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
  )

  private fun saved(): List<Timer> =
    preferences.getString(KEY, null)?.let { Json.decodeFromString<List<Timer>>(it) } ?: emptyList()

  private fun save(timers: List<Timer>) {
    check(preferences.edit().putString(KEY, Json.encodeToString(timers.sortedBy(Timer::endsAt))).commit()) {
      "Could not save the timers."
    }
  }

  companion object {
    const val RING = "io.github.tyanochkuby.androidagent.timers.RING"
    const val CANCEL = "io.github.tyanochkuby.androidagent.timers.CANCEL"
    const val DISMISS = "io.github.tyanochkuby.androidagent.timers.DISMISS"
    private const val KEY = "timers"
    private const val RUNNING = "timers"
    private const val RINGING = "timer_alarms"
    private const val COUNTDOWN = 1
    private const val ALARM = 2
    private const val MAX_TIMERS = 20
    private const val RING_MS = 5 * 60_000L
    private const val ID_CHARACTERS = "abcdefghijklmnopqrstuvwxyz0123456789"
  }
}

/** Receives timer alarms and notification actions. Boot and app updates start the process, which restores timers. */
class TimerReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val timers = (context.applicationContext as MainApplication).timers
    val id = intent.data?.schemeSpecificPart ?: return
    when (intent.action) {
      Timers.RING -> timers.ring(id)
      Timers.CANCEL -> timers.cancel(id)
      Timers.DISMISS -> timers.dismiss(id)
    }
  }
}
