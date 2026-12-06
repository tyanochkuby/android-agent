package io.github.tyanochkuby.androidagent.google

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class GoogleTasksTest {
  private val created = """{"id":"jqlQa9rGhNLD87b0","title":"Call mom","description":"About Sunday","scheduledDate":"2026-12-06",
    |"scheduledTime":"17:59:00","timeZone":"Europe/Warsaw","completed":false}""".trimMargin()

  @Test
  fun readsAToolResult() {
    val result = toolResult(200, """{"jsonrpc":"2.0","id":1,"result":{"content":[],"structuredContent":$created}}""")

    assertEquals(GoogleTask("jqlQa9rGhNLD87b0", "Call mom", "About Sunday", "2026-12-06", "17:59"), task(result))
  }

  @Test
  fun readsAResultSentAsEvents() {
    val body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"structuredContent\":{\"tasks\":[]}}}\n\n"

    assertEquals(Json.parseToJsonElement("""{"tasks":[]}""").jsonObject, toolResult(200, body))
  }

  @Test
  fun reportsAToolError() {
    val body = """{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"taskId is malformed."}],"isError":true}}"""

    val error = assertThrows(IllegalStateException::class.java) { toolResult(200, body) }
    assertEquals("Google Tasks: taskId is malformed.", error.message)
  }

  @Test
  fun reportsAFailureWithoutAReply() {
    val error = assertThrows(IllegalStateException::class.java) { toolResult(503, "Service Unavailable") }
    assertEquals("Google Tasks failed with HTTP 503. Try again.", error.message)
  }

  @Test
  fun readsATaskWithoutOptionalFields() {
    val task = task(Json.parseToJsonElement("""{"id":"a1","title":"Milk","completed":true,"description":""}""").jsonObject)

    assertEquals(GoogleTask("a1", "Milk", completed = true), task)
  }
}
