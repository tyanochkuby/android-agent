package io.github.tyanochkuby.androidagent.tasks

import android.content.ContentValues
import android.database.Cursor
import android.database.DatabaseUtils
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.Serializable

private const val MAX_TEXT = 2_000
private const val MAX_TITLE = 80
private const val MAX_SUMMARY = 300

/** A prompt this long after the previous one started begins a new session, as the provider's prompt cache goes cold. */
internal const val SESSION_GAP_MS = 30 * 60_000L

@Serializable
enum class TurnStatus { RUNNING, COMPLETED, FAILED, INTERRUPTED }

@Serializable
data class Turn(
  val id: String,
  val prompt: String,
  val reply: String?,
  val status: TurnStatus,
  val detail: String?,
  val taskIds: List<String>,
  val owner: String? = null,
  val startedAt: Long? = null,
  val session: String? = null,
  /** Where a search found its first term in [prompt] and [reply], when it did. */
  val promptMatch: Int? = null,
  val replyMatch: Int? = null,
)

/**
 * A session with at least one completed turn: when its first and last turns started, its first prompt, and its
 * model-written title and summary once idle naming saved them.
 */
@Serializable
data class SessionSummary(
  val id: String,
  val startedAt: Long?,
  val endedAt: Long?,
  val turns: Int,
  val prompt: String,
  val title: String? = null,
  val summary: String? = null,
)

/** A model-written summary of every completed turn up to and including [covers]. */
@Serializable
data class Checkpoint(val summary: String, val covers: String)

/** Creates the conversation tables in the task database and copies rows from the earlier `conversation` table, which stays for rollback. */
internal fun createConversationSchema(db: SQLiteDatabase) {
  db.execSQL(
    "CREATE TABLE IF NOT EXISTS turns (sequence INTEGER PRIMARY KEY, prompt TEXT NOT NULL, reply TEXT, " +
      "status TEXT NOT NULL, detail TEXT, legacy_sequence INTEGER UNIQUE)",
  )
  val columns = db.rawQuery("PRAGMA table_info(turns)", null).use { cursor ->
    buildSet { while (cursor.moveToNext()) add(cursor.getString(1)) }
  }
  if ("owner" !in columns) db.execSQL("ALTER TABLE turns ADD COLUMN owner TEXT")
  if ("started_at" !in columns) db.execSQL("ALTER TABLE turns ADD COLUMN started_at INTEGER")
  if ("session" !in columns) db.execSQL("ALTER TABLE turns ADD COLUMN session INTEGER")
  db.execSQL("CREATE INDEX IF NOT EXISTS turns_session ON turns (session)")
  db.execSQL("CREATE TABLE IF NOT EXISTS turn_tasks (turn INTEGER NOT NULL, task TEXT NOT NULL, PRIMARY KEY (turn, task))")
  db.execSQL("CREATE TABLE IF NOT EXISTS turn_starts (attempt TEXT PRIMARY KEY, turn INTEGER NOT NULL)")
  db.execSQL("CREATE TABLE IF NOT EXISTS checkpoints (sequence INTEGER PRIMARY KEY, summary TEXT NOT NULL, covers INTEGER NOT NULL)")
  db.execSQL(
    "CREATE TABLE IF NOT EXISTS session_names (session INTEGER PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL, " +
      "through INTEGER NOT NULL)",
  )
  if (DatabaseUtils.queryNumEntries(db, "sqlite_master", "type = 'table' AND name = 'conversation'") > 0L) {
    db.execSQL(
      "INSERT INTO turns (prompt, reply, status, detail, legacy_sequence) " +
        "SELECT prompt, reply, CASE WHEN reply IS NULL THEN 'INTERRUPTED' ELSE 'COMPLETED' END, " +
        "CASE WHEN reply IS NULL THEN 'Imported without a saved reply.' END, sequence FROM conversation " +
        "WHERE sequence NOT IN (SELECT legacy_sequence FROM turns WHERE legacy_sequence IS NOT NULL) ORDER BY sequence",
    )
  }
  // Turns saved before sessions have no start time, so they form one session that ends before the next prompt.
  db.execSQL("UPDATE turns SET session = (SELECT MIN(sequence) FROM turns WHERE session IS NULL) WHERE session IS NULL")
}

/**
 * The session a turn starting at [now] joins: the newest turn's [session] when that turn started less than
 * [SESSION_GAP_MS] earlier, or null to start a new one.
 */
internal fun continuedSession(now: Long, session: Long, startedAt: Long): Long? =
  session.takeIf { now - startedAt < SESSION_GAP_MS }

/** Where the first of [terms] starts in [text], ignoring case as [mentionsAll] does, or null. */
internal fun firstMatch(terms: List<String>, text: String?) =
  terms.mapNotNull { term -> text?.indexOf(term, ignoreCase = true)?.takeIf { it >= 0 } }.minOrNull()

/** Whether every term appears in one of [texts], ignoring case in any script. SQLite's LIKE folds ASCII only. */
internal fun mentionsAll(terms: List<String>, vararg texts: String?) =
  terms.all { term -> texts.any { it?.contains(term, ignoreCase = true) == true } }

/** Rejects a session title or summary that is blank or longer than the session index can show. */
internal fun checkSessionName(title: String, summary: String) {
  require(title.isNotBlank() && title.length <= MAX_TITLE) { "Invalid session title." }
  require(summary.isNotBlank() && summary.length <= MAX_SUMMARY) { "Invalid session summary." }
}

/** Links a new task to its running turn within the task insert transaction. */
internal fun linkTaskToTurn(db: SQLiteDatabase, turn: String, task: String) {
  check(DatabaseUtils.queryNumEntries(db, "turns", "sequence = ? AND status = 'RUNNING'", arrayOf(turn)) == 1L) {
    "This prompt is no longer running."
  }
  val values = ContentValues().apply {
    put("turn", turn)
    put("task", task)
  }
  db.insertOrThrow("turn_tasks", null, values)
}


/**
 * Device-local prompts, replies and turn status. Actions stay in the task journal; a turn only records the IDs of
 * tasks submitted while it ran. Turns group into sessions, each a contiguous run of turns identified by its first turn's
 * sequence.
 */
internal class Conversation(private val database: SQLiteOpenHelper, private val clock: () -> Long = System::currentTimeMillis) {
  suspend fun start(prompt: String, attempt: String, owner: String?): String = write { db ->
    require(prompt.isNotBlank() && prompt.length <= MAX_TEXT) { "Invalid prompt." }
    val interrupted = ContentValues().apply { put("status", TurnStatus.INTERRUPTED.name) }
    db.update(
      "turns", interrupted,
      "status = 'RUNNING' AND sequence = (SELECT turn FROM turn_starts WHERE attempt = ?)",
      arrayOf(attempt),
    )
    check(DatabaseUtils.queryNumEntries(db, "turns", "status = 'RUNNING'") == 0L) { "Finish the current prompt first." }
    val now = clock()
    val session = db.rawQuery("SELECT session, started_at FROM turns ORDER BY sequence DESC LIMIT 1", null).use {
      if (it.moveToFirst() && !it.isNull(0) && !it.isNull(1)) continuedSession(now, it.getLong(0), it.getLong(1)) else null
    }
    val values = ContentValues().apply {
      put("prompt", prompt)
      put("owner", owner)
      put("status", TurnStatus.RUNNING.name)
      put("started_at", now)
      put("session", session)
    }
    val id = db.insertOrThrow("turns", null, values)
    if (session == null) {
      db.update("turns", ContentValues().apply { put("session", id) }, "sequence = ?", arrayOf(id.toString()))
    }
    val start = ContentValues().apply {
      put("attempt", attempt)
      put("turn", id)
    }
    db.insertWithOnConflict("turn_starts", null, start, SQLiteDatabase.CONFLICT_REPLACE).also {
      check(it != -1L) { "Could not record the prompt start." }
    }
    id.toString()
  }

  suspend fun complete(id: String, reply: String) = finish(id, TurnStatus.COMPLETED, "reply", reply)

  suspend fun fail(id: String, detail: String) = finish(id, TurnStatus.FAILED, "detail", detail)

  /** Marks turns left running by an earlier JavaScript runtime. Their prompts are never replayed. */
  suspend fun interruptRunning(): Unit = write { db ->
    val values = ContentValues().apply { put("status", TurnStatus.INTERRUPTED.name) }
    db.update("turns", values, "status = 'RUNNING'", null)
  }

  /** Returns up to [limit] turns, newest first, starting below the turn [before]. */
  suspend fun read(before: String?, limit: Int): List<Turn> = withContext(Dispatchers.IO) {
    val db = database.readableDatabase
    require(before == null || DatabaseUtils.queryNumEntries(db, "turns", "sequence = ?", arrayOf(before)) == 1L) {
      "Unknown conversation turn."
    }
    val older = if (before == null) "" else "WHERE sequence < ? "
    val turns = db.rawQuery(
      "SELECT sequence, prompt, reply, status, detail, owner, started_at, session FROM turns " +
        "${older}ORDER BY sequence DESC LIMIT ?",
      listOfNotNull(before, limit.toString()).toTypedArray(),
    ).use { cursor ->
      buildList {
        while (cursor.moveToNext()) {
          add(
            Turn(
              cursor.getString(0), cursor.getString(1), cursor.getString(2),
              TurnStatus.valueOf(cursor.getString(3)), cursor.getString(4), emptyList(), cursor.getString(5),
              cursor.getLongOrNull(6), cursor.getString(7),
            ),
          )
        }
      }
    }
    if (turns.isEmpty()) return@withContext turns
    val tasks = db.rawQuery(
      "SELECT turn, task FROM turn_tasks WHERE turn BETWEEN ? AND ? ORDER BY rowid",
      arrayOf(turns.last().id, turns.first().id),
    ).use { cursor ->
      buildList { while (cursor.moveToNext()) add(cursor.getString(0) to cursor.getString(1)) }
    }.groupBy({ it.first }, { it.second })
    turns.map { it.copy(taskIds = tasks[it.id].orEmpty()) }
  }

  /** Returns up to [limit] completed turns, oldest first, starting above the turn [after]. */
  suspend fun readCompleted(after: String?, limit: Int): List<Turn> =
    completed("sequence > ? ORDER BY sequence LIMIT ?", after ?: "0", limit.toString())

  /** Returns up to [limit] sessions with completed turns, newest first, starting below the session [before]. */
  suspend fun sessions(before: String?, limit: Int): List<SessionSummary> = summaries(
    "AND t.session < ? GROUP BY t.session",
    (before?.toLong() ?: Long.MAX_VALUE).toString(), limit.toString(),
  )

  /**
   * Returns up to [limit] sessions below the session [before], newest first, whose newest completed turn came after
   * the turn their name covers, including sessions without a name.
   */
  suspend fun unnamedSessions(before: String?, limit: Int): List<SessionSummary> = summaries(
    "AND t.session < ? GROUP BY t.session HAVING MAX(t.sequence) > COALESCE(MAX(n.through), 0)",
    (before?.toLong() ?: Long.MAX_VALUE).toString(), limit.toString(),
  )

  /** Names [session] from its prompts up to the completed turn [through], replacing a name that covers no more. */
  suspend fun saveSessionName(session: String, title: String, summary: String, through: String): Unit = write { db ->
    checkSessionName(title, summary)
    val end = DatabaseUtils.queryNumEntries(db, "turns", "sequence = ? AND session = ? AND status = 'COMPLETED'", arrayOf(through, session))
    check(end == 1L) { "The name must end at a completed turn of the session." }
    val named = DatabaseUtils.longForQuery(
      db, "SELECT COALESCE(MAX(through), 0) FROM session_names WHERE session = ?", arrayOf(session),
    )
    check(through.toLong() >= named) { "The name is older than the current one." }
    val values = ContentValues().apply {
      put("session", session.toLong())
      put("title", title)
      put("summary", summary)
      put("through", through.toLong())
    }
    db.insertWithOnConflict("session_names", null, values, SQLiteDatabase.CONFLICT_REPLACE).also {
      check(it != -1L) { "Could not save the session name." }
    }
  }

  // Sessions with completed turns and their names, grouped by [grouping] and its arguments, then a LIMIT argument.
  private suspend fun summaries(grouping: String, vararg args: String): List<SessionSummary> = withContext(Dispatchers.IO) {
    database.readableDatabase.rawQuery(
      "SELECT t.session, COALESCE((SELECT started_at FROM turns s WHERE s.sequence = t.session), MIN(t.started_at)), MAX(t.started_at), COUNT(*), (SELECT substr(prompt, 1, 200) FROM turns f " +
        "WHERE f.session = t.session AND f.status = 'COMPLETED' ORDER BY sequence LIMIT 1), MAX(n.title), MAX(n.summary) " +
        "FROM turns t LEFT JOIN session_names n ON n.session = t.session WHERE t.status = 'COMPLETED' $grouping " +
        "ORDER BY t.session DESC LIMIT ?",
      arrayOf(*args),
    ).use { cursor ->
      buildList {
        while (cursor.moveToNext()) {
          add(
            SessionSummary(
              cursor.getString(0), cursor.getLongOrNull(1), cursor.getLongOrNull(2), cursor.getInt(3), cursor.getString(4),
              cursor.getString(5), cursor.getString(6),
            ),
          )
        }
      }
    }
  }

  /** Returns up to [limit] completed turns of [session], oldest first, starting above the turn [after]. */
  suspend fun sessionTurns(session: String, after: String?, limit: Int): List<Turn> =
    completed("session = ? AND sequence > ? ORDER BY sequence LIMIT ?", session, after ?: "0", limit.toString())

  /** Returns up to [limit] completed turns, newest first, whose prompt or reply contains every word of [query]. */
  suspend fun search(query: String, limit: Int): List<Turn> {
    val terms = query.split(Regex("\\s+")).filter { it.isNotEmpty() }
    require(terms.isNotEmpty() && query.length <= 200) { "Invalid search." }
    return completed("1 ORDER BY sequence DESC", limit = limit) { mentionsAll(terms, it.prompt, it.reply) }
      .map { it.copy(promptMatch = firstMatch(terms, it.prompt), replyMatch = firstMatch(terms, it.reply)) }
  }

  // Reads completed turns matching [where] that [keep] accepts, up to [limit].
  private suspend fun completed(
    where: String,
    vararg args: String,
    limit: Int = Int.MAX_VALUE,
    keep: (Turn) -> Boolean = { true },
  ): List<Turn> = withContext(Dispatchers.IO) {
    database.readableDatabase.rawQuery(
      "SELECT sequence, prompt, reply, started_at, session FROM turns WHERE status = 'COMPLETED' AND $where",
      arrayOf(*args),
    ).use { cursor ->
      buildList {
        while (size < limit && cursor.moveToNext()) {
          val turn = Turn(
            cursor.getString(0), cursor.getString(1), cursor.getString(2), TurnStatus.COMPLETED, null, emptyList(),
            startedAt = cursor.getLongOrNull(3), session = cursor.getString(4),
          )
          if (keep(turn)) add(turn)
        }
      }
    }
  }

  /** Returns the latest checkpoint. Earlier ones stay for reference. */
  suspend fun readCheckpoint(): Checkpoint? = withContext(Dispatchers.IO) {
    database.readableDatabase.rawQuery("SELECT summary, covers FROM checkpoints ORDER BY sequence DESC LIMIT 1", null)
      .use { cursor -> if (cursor.moveToFirst()) Checkpoint(cursor.getString(0), cursor.getString(1)) else null }
  }

  /** Stores a summary and its coverage together. Coverage must be a completed turn after the current checkpoint's. */
  suspend fun saveCheckpoint(summary: String, covers: String): Unit = write { db ->
    require(summary.isNotBlank() && summary.length <= MAX_TEXT) { "Invalid summary." }
    check(DatabaseUtils.queryNumEntries(db, "turns", "sequence = ? AND status = 'COMPLETED'", arrayOf(covers)) == 1L) {
      "The summary must end at a completed turn."
    }
    val covered = DatabaseUtils.longForQuery(db, "SELECT COALESCE(MAX(covers), 0) FROM checkpoints", null)
    check(covers.toLong() > covered) { "The summary is older than the current one." }
    val values = ContentValues().apply {
      put("summary", summary)
      put("covers", covers.toLong())
    }
    db.insertOrThrow("checkpoints", null, values)
  }

  // Repeating a finish that already landed succeeds, so a caller can retry after an unacknowledged write.
  private suspend fun finish(id: String, status: TurnStatus, column: String, text: String): Unit = write { db ->
    require(text.isNotBlank() && text.length <= MAX_TEXT) { "Invalid conversation text." }
    val values = ContentValues().apply {
      put("status", status.name)
      put(column, text)
    }
    if (db.update("turns", values, "sequence = ? AND status = 'RUNNING'", arrayOf(id)) == 1) return@write
    check(
      DatabaseUtils.queryNumEntries(db, "turns", "sequence = ? AND status = ? AND $column = ?", arrayOf(id, status.name, text)) == 1L,
    ) { "This prompt is no longer running." }
  }

  private fun Cursor.getLongOrNull(column: Int) = if (isNull(column)) null else getLong(column)

  private suspend fun <T> write(block: (SQLiteDatabase) -> T): T = withContext(Dispatchers.IO) {
    val db = database.writableDatabase
    db.beginTransaction()
    try {
      ensureActive()
      block(db).also {
        ensureActive()
        db.setTransactionSuccessful()
      }
    } finally {
      db.endTransaction()
    }
  }
}
