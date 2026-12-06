package io.github.tyanochkuby.androidagent.google

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class GoogleTest {
  private val tasks = "tasksmcp.googleapis.com"
  private val created = """{"id":"jqlQa9rGhNLD87b0","title":"Call mom","description":"About Sunday","scheduledDate":"2026-12-06",
    |"scheduledTime":"17:59:00","timeZone":"Europe/Warsaw","completed":false}""".trimMargin()

  private fun json(text: String) = Json.parseToJsonElement(text).jsonObject

  @Test
  fun readsATaskFromAToolResult() {
    val result = rpcResult(tasks, 200, """{"jsonrpc":"2.0","id":1,"result":{"content":[],"structuredContent":$created}}""")

    assertEquals(GoogleTask("jqlQa9rGhNLD87b0", "Call mom", "About Sunday", "2026-12-06", "17:59"), task(result["structuredContent"]!!.jsonObject))
  }

  @Test
  fun readsAResultSentAsEvents() {
    val body = "event: message\ndata: {\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"structuredContent\":{\"tasks\":[]}}}\n\n"

    assertEquals(json("""{"structuredContent":{"tasks":[]}}"""), rpcResult(tasks, 200, body))
  }

  @Test
  fun reportsAToolErrorWithTheServiceName() {
    val result = rpcResult("calendarmcp.googleapis.com", 200, """{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"Event not found."}],"isError":true}}""")

    val error = assertThrows(IllegalStateException::class.java) { toolResult("calendarmcp.googleapis.com", result) }
    assertEquals("Google Calendar: Event not found.", error.message)
  }

  @Test
  fun reportsAFailureWithoutAReply() {
    val error = assertThrows(IllegalStateException::class.java) { rpcResult(tasks, 503, "Service Unavailable") }
    assertEquals("Google Tasks failed with HTTP 503. Try again.", error.message)
  }

  @Test
  fun readsATaskWithoutOptionalFields() {
    val task = task(json("""{"id":"a1","title":"Milk","completed":true,"description":""}"""))

    assertEquals(GoogleTask("a1", "Milk", completed = true), task)
  }

  @Test
  fun givesTheModelOnlyTheInputPartOfASchema() {
    val tool = json("""{"name":"create_event","description":"Creates an event.","annotations":{"title":"x"},
      |"outputSchema":{"type":"object"},
      |"inputSchema":{"${'$'}schema":"x","type":"object","required":["summary"],"properties":{
      |"summary":{"type":"string","title":"Summary"},
      |"id":{"type":"string","readOnly":true},
      |"attendees":{"type":"array","items":{"type":"object","properties":{"email":{"type":"string","format":"email"},"self":{"type":"boolean","readOnly":true}}}}}}}""".trimMargin())

    assertEquals(json("""{"name":"create_event","description":"Creates an event.","inputSchema":{"type":"object","required":["summary"],"properties":{
      |"summary":{"type":"string"},
      |"attendees":{"type":"array","items":{"type":"object","properties":{"email":{"type":"string"}}}}}}}""".trimMargin()), modelTool(tool))
  }

  @Test
  fun givesTheModelStructuredContentOrElseText() {
    assertEquals(json("""{"events":[]}"""), modelResult(json("""{"content":[{"type":"text","text":"ignored"}],"structuredContent":{"events":[]}}""")))
    assertEquals(JsonPrimitive("Done.\nMoved."), modelResult(json("""{"content":[{"type":"text","text":"Done."},{"type":"text","text":"Moved."}]}""")))
  }

  @Test
  fun cutsALongResult() {
    val result = modelResult(json("""{"structuredContent":{"body":"${"a".repeat(30_000)}"}}""")) as JsonObject

    assertEquals(24_000, (result["partial"] as JsonPrimitive).content.length)
    assertTrue((result["truncated"] as JsonPrimitive).content.startsWith("The result was cut"))
  }
}
