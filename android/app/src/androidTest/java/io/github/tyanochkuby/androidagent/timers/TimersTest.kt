package io.github.tyanochkuby.androidagent.timers

import android.Manifest
import android.app.Notification
import android.app.NotificationManager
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
    val shown = checkNotNull(shown(timer.id)).notification
    assertEquals("timers", shown.channelId)
    assertEquals("Tea", shown.extras.getString(Notification.EXTRA_TITLE))
    assertTrue(shown.extras.getBoolean(Notification.EXTRA_CHRONOMETER_COUNT_DOWN))
  }

  @Test
  fun aTimerRingsWhenItEnds() {
    val timer = timers.start(2, null)

    val ringing = waitFor(15_000) { shown(timer.id)?.notification?.takeIf { it.channelId == "timer_alarms" } }
    assertNotNull("The timer did not ring.", ringing)
    assertTrue(ringing!!.flags and Notification.FLAG_INSISTENT != 0)
    assertTrue(timers.list().isEmpty())
  }

  @Test
  fun aCancelledTimerNeverRings() {
    val timer = timers.start(2, null)

    assertEquals(timer, timers.cancel(timer.id))
    assertTrue(timers.list().isEmpty())
    assertNull(shown(timer.id))
    assertNull(timers.cancel(timer.id))
    SystemClock.sleep(4_000)
    assertNull(shown(timer.id))
  }

  @Test
  fun restoringKeepsEachTimerOnce() {
    val timer = timers.start(60, null)
    notifications.cancelAll()

    timers.restore()

    assertEquals(listOf(timer), timers.list())
    assertNotNull(shown(timer.id))
  }

  private fun shown(id: String) = notifications.activeNotifications.find { it.tag == id }

  private fun <T> waitFor(milliseconds: Long, read: () -> T?): T? {
    val deadline = SystemClock.elapsedRealtime() + milliseconds
    while (SystemClock.elapsedRealtime() < deadline) {
      read()?.let { return it }
      SystemClock.sleep(200)
    }
    return null
  }
}
