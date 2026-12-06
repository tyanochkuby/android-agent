package io.github.tyanochkuby.androidagent.tasks

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ConversationTest {
  @Test
  fun `a prompt within 30 minutes of the previous turn's start continues its session`() {
    val started = 1_000_000L
    assertEquals(812L, continuedSession(started + SESSION_GAP_MS - 1, 812, started))
    assertNull(continuedSession(started + SESSION_GAP_MS, 812, started))
  }

  @Test
  fun `search matches every term literally, ignoring case in any script`() {
    assertTrue(mentionsAll(listOf("łódź", "tryb"), "Jadę do ŁÓDŹ", "TRYB nocny"))
    assertTrue(mentionsAll(listOf("50%_off"), null, "Sale: 50%_OFF"))
    assertFalse(mentionsAll(listOf("50%_off"), "Sale: 50% off", null))
    assertFalse(mentionsAll(listOf("berlin", "anna"), "Berlin", null))
  }

  @Test
  fun `a search reports where its first term starts, matched the same way`() {
    assertEquals(4, firstMatch(listOf("istanbul", "trip"), "Our İSTANBUL TRIP"))
    assertEquals(0, firstMatch(listOf("σ"), "ΣΟΣ"))
    assertNull(firstMatch(listOf("berlin"), null))
    assertNull(firstMatch(listOf("berlin"), "Paris"))
  }
}
