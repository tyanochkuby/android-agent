package io.github.tyanochkuby.androidagent.google

import java.util.TimeZone
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject

/** A Google Task as the agent sees it. [date] is YYYY-MM-DD and [time] HH:MM, in the phone's time zone. */
@Serializable
data class GoogleTask(
  val id: String,
  val title: String,
  val notes: String? = null,
  val date: String? = null,
  val time: String? = null,
  val completed: Boolean = false,
)

/** The user's Google Tasks, which the agent always has once the user signs in with Google. */
internal class GoogleTasks(private val google: Google) {
  suspend fun add(title: String, notes: String?, date: String?, time: String?) = task(call("create_task", buildJsonObject {
    put("title", title)
    notes?.let { put("description", it) }
    date?.let { put("scheduledDate", it) }
    time?.let { put("scheduledTime", "$it:00") }
    put("timeZone", TimeZone.getDefault().id)
  }))

  suspend fun list(completed: Boolean) = call("list_tasks", buildJsonObject {
    putJsonObject("filter") { put("state", if (completed) "ALL" else "UNCOMPLETED") }
    put("pageSize", 100)
  })["tasks"]?.jsonArray.orEmpty().map { task(it.jsonObject) }

  suspend fun complete(id: String) = task(call("complete_task", buildJsonObject { put("taskId", id) }))

  private suspend fun call(tool: String, arguments: JsonObject) = google.callTool(HOST, tool, arguments)

  private companion object {
    const val HOST = "tasksmcp.googleapis.com"
  }
}

internal fun task(json: JsonObject) = GoogleTask(
  id = json.text("id") ?: error("Google Tasks returned a task without an ID."),
  title = json.text("title").orEmpty(),
  notes = json.text("description"),
  date = json.text("scheduledDate"),
  time = json.text("scheduledTime")?.take(5),
  completed = json["completed"]?.jsonPrimitive?.booleanOrNull == true,
)
