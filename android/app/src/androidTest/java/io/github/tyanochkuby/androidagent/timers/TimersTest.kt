package io.github.tyanochkuby.androidagent.timers

import android.Manifest
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import io.github.tyanochkuby.androidagent.MainApplication
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

/** Runs real alarms and notifications. Each test cancels every timer it leaves behind. */
class TimersTest {
  private val instrumentation = InstrumentationRegistry.getInstrumentation()
  private val context = instrumentation.targetContext
  private val timers = (context.applicationContext as MainApplication).timers
  private val notifications = context.getSystemService(NotificationManager::class.java)
  private val alarms = context.getSystemService(AlarmManager::class.java)

  @Before
  fun allowNotifications() {
    if (Build.VERSION.SDK_INT >= 33) {
      instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
    }
    cancelAll()
  }

  @After
  fun cancelAll() {
    timers.list().forEach { timers.cancel(it.id) }
    notifications.cancelAll()
  }

  @Test
  fun aRunningTimerIsListedWithACountdown() {
    val timer = timers.start(60, "Tea")

    assertEquals(listOf(timer), timers.list())
    val shown = checkNotNull(countdown(timer.id)) { "No countdown." }
    assertEquals("Tea", shown.extras.getString(Notification.EXTRA_TITLE))
    assertTrue(shown.extras.getBoolean(Notification.EXTRA_CHRONOMETER_COUNT_DOWN))
  }

  @Test
  fun aTimerRingsWhenItEnds() {
    val timer = timers.start(5, null)

    val ringing = checkNotNull(ringing(timer.id)) { "The timer did not ring." }
    assertTrue(ringing.flags and Notification.FLAG_INSISTENT != 0)
    assertTrue(timers.list().isEmpty())
  }

  @Test
  fun aCancelledTimerNeverRings() {
    val timer = timers.start(5, null)

    assertEquals(timer, timers.cancel(timer.id))
    assertTrue(timers.list().isEmpty())
    assertTrue("The countdown stayed.", gone(timer.id))
    assertNull(timers.cancel(timer.id))
    SystemClock.sleep(7_000)
    assertNull(shown(timer.id))
  }

  @Test
  fun aRestoredTimerRingsOnce() {
    val timer = timers.start(5, null)
    // A reboot clears the alarm and the countdown.
    alarms.cancel(ringAlarm(timer.id))
    notifications.cancelAll()
    assertTrue(gone(timer.id))

    timers.restore()

    assertEquals(listOf(timer), timers.list())
    assertNotNull("No countdown.", countdown(timer.id))
    assertNotNull("The restored timer did not ring.", ringing(timer.id))
    assertTrue(timers.list().isEmpty())
  }

  @Test
  fun anOverdueTimerRingsAtOnceOnRestore() {
    val timer = timers.start(5, null)
    alarms.cancel(ringAlarm(timer.id))
    SystemClock.sleep(6_000)

    timers.restore()

    // An alarm would take at least 5 seconds.
    assertNotNull("The overdue timer did not ring at once.", waitFor(2_000) { shown(timer.id)?.takeIf { it.id == 2 } })
    assertTrue(timers.list().isEmpty())
  }

  @Test
  fun theCancelButtonCancelsOnlyItsTimer() {
    val tea = timers.start(60, "Tea")
    val pasta = timers.start(60, "Pasta")

    checkNotNull(countdown(tea.id)) { "No countdown." }.actions.single().actionIntent.send()

    assertTrue("The countdown stayed.", gone(tea.id))
    assertEquals(listOf(pasta), timers.list())
    assertNotNull(countdown(pasta.id))
  }

  @Test
  fun theDismissButtonSilencesARingingTimer() {
    val timer = timers.start(5, null)

    checkNotNull(ringing(timer.id)) { "The timer did not ring." }.actions.single().actionIntent.send()

    assertTrue("The alarm stayed.", gone(timer.id))
  }

  // Android posts and cancels notifications asynchronously, so these wait.
  // Timers posts the countdown with notification ID 1 and the ringing alarm with ID 2.
  private fun countdown(id: String) = waitFor(2_000) { shown(id)?.takeIf { it.id == 1 }?.notification }

  private fun ringing(id: String) = waitFor(15_000) { shown(id)?.takeIf { it.id == 2 }?.notification }

  private fun gone(id: String) = waitFor(2_000) { true.takeIf { shown(id) == null } } == true

  private fun shown(id: String) = notifications.activeNotifications.find { it.tag == id }

  // Matches the pending intent Timers arms for this timer.
  private fun ringAlarm(id: String) = checkNotNull(PendingIntent.getBroadcast(
    context,
    0,
    Intent(Timers.RING, Uri.fromParts("timer", id, null), context, TimerReceiver::class.java),
    PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_NO_CREATE,
  ))

  private fun <T> waitFor(milliseconds: Long, read: () -> T?): T? {
    val deadline = SystemClock.elapsedRealtime() + milliseconds
    while (SystemClock.elapsedRealtime() < deadline) {
      read()?.let { return it }
      SystemClock.sleep(200)
    }
    return null
  }
}
