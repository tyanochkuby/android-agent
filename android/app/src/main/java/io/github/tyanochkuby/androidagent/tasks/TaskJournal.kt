package io.github.tyanochkuby.androidagent.tasks

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.SerializationException
import kotlinx.serialization.json.Json

internal val taskJson = Json { encodeDefaults = true }

// Tasks saved by earlier builds can hold actions this build removed, such as the Clock timer. They read as absent.
private fun decode(snapshot: String) = try {
  taskJson.decodeFromString<Task>(snapshot)
} catch (_: SerializationException) {
  null
}

internal class TaskJournal(context: Context) : SQLiteOpenHelper(context, "tasks.db", null, 1), TaskStore {
  override fun onCreate(db: SQLiteDatabase) {
    db.execSQL(
      "CREATE TABLE tasks (sequence INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, snapshot TEXT NOT NULL)",
    )
  }

  override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    error("No task journal migration from $oldVersion to $newVersion.")
  }

  override fun onDowngrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
    // The earlier chat build used version 2 with the same task table.
    check(oldVersion == 2 && newVersion == 1) {
      "No task journal downgrade from $oldVersion to $newVersion."
    }
  }

  // The schema version stays at 1 so earlier builds can still open the journal.
  override fun onOpen(db: SQLiteDatabase) {
    if (db.isReadOnly) return
    db.beginTransaction()
    try {
      createConversationSchema(db)
      db.setTransactionSuccessful()
    } finally {
      db.endTransaction()
    }
  }

  override suspend fun read(id: String?): Task? = withContext(Dispatchers.IO) {
    if (id == null) return@withContext newest(null, 1).firstOrNull()
    readableDatabase.rawQuery("SELECT snapshot FROM tasks WHERE id = ?", arrayOf(id)).use { cursor ->
      if (cursor.moveToFirst()) decode(cursor.getString(0)) else null
    }
  }

  override suspend fun list(before: String?, limit: Int): List<Task> = withContext(Dispatchers.IO) {
    newest(before, limit)
  }

  /** Up to [limit] tasks older than [before], newest first. Rows that no longer decode don't count toward [limit]. */
  private fun newest(before: String?, limit: Int): List<Task> {
    val older = if (before == null) "" else "WHERE sequence < (SELECT sequence FROM tasks WHERE id = ?) "
    return readableDatabase.rawQuery(
      "SELECT snapshot FROM tasks ${older}ORDER BY sequence DESC",
      listOfNotNull(before).toTypedArray(),
    ).use { cursor ->
      buildList {
        while (size < limit && cursor.moveToNext()) decode(cursor.getString(0))?.let(::add)
      }
    }
  }

  override suspend fun save(task: Task, turn: String?): Unit = withContext(Dispatchers.IO) {
    val snapshot = ContentValues().apply {
      put("snapshot", taskJson.encodeToString(task))
    }
    val db = writableDatabase
    if (turn != null) {
      db.beginTransaction()
      try {
        snapshot.put("id", task.request.id)
        db.insertOrThrow("tasks", null, snapshot)
        linkTaskToTurn(db, turn, task.request.id)
        db.setTransactionSuccessful()
      } finally {
        db.endTransaction()
      }
      return@withContext
    }
    if (db.update("tasks", snapshot, "id = ?", arrayOf(task.request.id)) == 0) {
      snapshot.put("id", task.request.id)
      db.insertOrThrow("tasks", null, snapshot)
    }
  }
}
