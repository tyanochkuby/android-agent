package io.github.tyanochkuby.androidagent.tasks

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConversationTest {
  @Test
  fun `a prompt within 30 minutes of the previous turn's start continues its session`() {
    val started = 1_000_000L
    assertEquals(812L, continuedSession(started + SESSION_GAP_MS - 1, 812, started))
    assertNull(continuedSession(started + SESSION_GAP_MS, 812, started))
  }

  @Test
  fun `search terms match literally`() {
    assertEquals("%Berlin%", containing("Berlin"))
    assertEquals("%50\\%\\_off\\\\%", containing("50%_off\\"))
  }
}
