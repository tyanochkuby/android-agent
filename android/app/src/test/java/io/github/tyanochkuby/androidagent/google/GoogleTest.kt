package io.github.tyanochkuby.androidagent.google

import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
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

  // The shape Gmail's search_threads returned when it needed approval.
  private val question = json("""{"resultType":"input_required","requestState":"opaque","content":[],
    |"inputRequests":{"approval_choice":{"method":"elicitation/create","params":{"mode":"form",
    |"message":"This agent needs permission to read **2 external items**. Do you want to allow this?",
    |"requestedSchema":{"type":"object","required":["approval_choice"],"properties":{"approval_choice":{"type":"string",
    |"title":"Allow Android Agent to use search_threads?","enum":["ALLOW_ONCE","ALLOW_TOOL_ALWAYS","DENY_ONCE"],
    |"enumNames":["Allow once","Always allow this tool","Don't allow"]}}}}}}}""".trimMargin())

  @Test
  fun readsGooglesQuestion() {
    assertEquals(
      listOf(Approval(
        "approval_choice", "approval_choice", "Allow Android Agent to use search_threads?",
        "This agent needs permission to read 2 external items. Do you want to allow this?",
        listOf("ALLOW_ONCE" to "Allow once", "ALLOW_TOOL_ALWAYS" to "Always allow this tool", "DENY_ONCE" to "Don't allow"),
      )),
      approvals(question),
    )
  }

  @Test
  fun asksForApprovalsWithANewIdEachTime() {
    val first = rpcRequest("tools/call", json("""{"name":"search_threads"}"""))
    val again = rpcRequest("tools/call", json("""{"name":"search_threads"}"""))

    assertTrue(first["id"] != again["id"])
    val meta = first["params"]!!.jsonObject["_meta"]!!.jsonObject
    assertEquals(JsonPrimitive("2026-07-28"), meta["io.modelcontextprotocol/protocolVersion"])
    assertEquals(json("""{"elicitation":{"form":{}}}"""), meta["io.modelcontextprotocol/clientCapabilities"])
  }

  @Test
  fun refusesAQuestionWithoutChoices() {
    assertThrows(IllegalStateException::class.java) { approvals(json("""{"resultType":"input_required"}""")) }
    val noChoices = json(question.toString().replace(""""ALLOW_ONCE","ALLOW_TOOL_ALWAYS","DENY_ONCE"""", ""))
    assertThrows(IllegalStateException::class.java) { approvals(noChoices) }
  }

  @Test
  fun sendsTheCallAgainWithTheAnswer() = runBlocking {
    val sent = mutableListOf<JsonObject>()
    val done = json("""{"content":[],"structuredContent":{"threads":[]}}""")
    val result = callWithApprovals("search_threads", json("""{"query":"in:inbox"}"""), { "ALLOW_ONCE" }) {
      sent += it
      if (sent.size == 1) question else done
    }

    assertEquals(done, result)
    assertEquals(json("""{"name":"search_threads","arguments":{"query":"in:inbox"}}"""), sent[0])
    assertEquals(
      json("""{"name":"search_threads","arguments":{"query":"in:inbox"},"requestState":"opaque",
        |"inputResponses":{"approval_choice":{"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}}}}""".trimMargin()),
      sent[1],
    )
  }

  @Test
  fun cancelsWhenTheUserDismissesTheQuestion() = runBlocking {
    val sent = mutableListOf<JsonObject>()
    callWithApprovals("trash_thread", json("""{"threadId":"t1"}"""), { null }) {
      sent += it
      if (sent.size == 1) question else JsonObject(emptyMap())
    }

    assertEquals(
      json("""{"name":"trash_thread","arguments":{"threadId":"t1"},"requestState":"opaque",
        |"inputResponses":{"approval_choice":{"action":"cancel"}}}""".trimMargin()),
      sent[1],
    )
  }

  @Test
  fun sendsTheLastAnswerBeforeGivingUp() = runBlocking {
    var calls = 0
    var asked = 0
    val result = callWithApprovals("search_threads", JsonObject(emptyMap()), { asked++; "ALLOW_ONCE" }) {
      calls++
      question
    }

    assertNull(result)
    assertEquals(4, asked)
    assertEquals(5, calls)
  }

  @Test
  fun answersWithTheChoiceOrACancel() {
    val approval = approvals(question).single()

    assertEquals(json("""{"action":"accept","content":{"approval_choice":"ALLOW_ONCE"}}"""), answer(approval, "ALLOW_ONCE"))
    assertEquals(json("""{"action":"cancel"}"""), answer(approval, null))
  }

  @Test
  fun refusesAQuestionItCannotShow() {
    val url = json("""{"inputRequests":{"login":{"method":"elicitation/create","params":{"mode":"url","url":"https://example.com","message":"Sign in"}}}}""")

    val error = assertThrows(IllegalStateException::class.java) { approvals(url) }
    assertEquals("Google asked a question Android Agent can't show.", error.message)
  }
}
