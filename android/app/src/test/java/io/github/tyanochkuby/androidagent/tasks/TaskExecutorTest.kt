package io.github.tyanochkuby.androidagent.tasks

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class TaskExecutorTest {
  private val launch = Step("launch", Action.Open(Target.App(AppTarget.CALCULATOR)))
  private val open = Step("open", Action.Open(Target.App(AppTarget.MAPS)))
  private val observe = Step("observe", Action.Observe(Target.App(AppTarget.MAPS)))

  @Test
  fun `the running state must be durable before dispatch`() = runTest {
    val journal = MemoryJournal().apply { rejectRunningWrite = true }
    val actions = FakeActions()
    val executor = TaskExecutor(journal, actions, backgroundScope)

    executor.submit(TaskRequest("task", listOf(launch)))
    runCurrent()

    assertEquals(Phase.QUEUED, journal.task?.states?.get(launch.id)?.phase)
    assertTrue(actions.dispatched.isEmpty())
  }

  @Test
  fun `reopening a journal with an interrupted launch does not replay it`() = runTest {
    val request = TaskRequest("task", listOf(launch, open.copy(after = setOf(launch.id))))
    val journal = MemoryJournal(Task(request).transition(launch.id, StepState(Phase.RUNNING)))
    val actions = FakeActions()
    val executor = TaskExecutor(journal, actions, backgroundScope)

    val recovered = executor.submit(request)
    runCurrent()

    assertEquals(Phase.UNKNOWN, recovered.states.getValue(launch.id).phase)
    assertEquals(Phase.UNKNOWN, journal.task?.states?.get(launch.id)?.phase)
    assertEquals(Phase.SKIPPED, journal.task?.states?.get(open.id)?.phase)
    assertTrue(actions.dispatched.isEmpty())
  }

  @Test
  fun `listing after a restart pages through recorded calls newest first without dispatching`() = runTest {
    fun call(id: String, app: AppTarget, vararg phases: Phase) =
      phases.fold(Task(TaskRequest(id, listOf(Step("launch", Action.Open(Target.App(app))))))) { task, phase ->
        task.transition("launch", StepState(phase))
      }
    val journal = MemoryJournal(
      call("first", AppTarget.MAPS, Phase.RUNNING, Phase.ISSUED),
      call("second", AppTarget.CALCULATOR, Phase.RUNNING, Phase.FAILED),
      call("third", AppTarget.MAPS, Phase.RUNNING),
    )
    val actions = FakeActions()
    val context = backgroundScope.coroutineContext
    val restarted = TaskExecutor(journal, actions, CoroutineScope(context + SupervisorJob(context[Job])))

    val page = restarted.list(null, 2)
    val rest = restarted.list(page.last().request.id, 2)
    runCurrent()

    assertEquals(listOf("third", "second"), page.map { it.request.id })
    assertEquals(listOf("first"), rest.map { it.request.id })
    assertEquals(Phase.UNKNOWN, page.first().states.getValue("launch").phase)
    assertEquals(call("first", AppTarget.MAPS, Phase.RUNNING, Phase.ISSUED), rest.single())
    assertTrue(restarted.list("first", 2).isEmpty())
    assertTrue(runCatching { restarted.list("missing", 2) }.exceptionOrNull() is IllegalArgumentException)
    runCurrent()
    assertTrue(actions.dispatched.isEmpty())
  }

  @Test
  fun `a completed request keeps its result and rejects a changed payload after restart`() = runTest {
    val journal = MemoryJournal()
    val originalActions = FakeActions()
    val request = TaskRequest("task", listOf(launch))
    TaskExecutor(journal, originalActions, backgroundScope).submit(request)
    runCurrent()
    val saved = checkNotNull(journal.task)
    assertEquals(Phase.ISSUED, saved.states.getValue(launch.id).phase)
    assertEquals(listOf(launch.id), originalActions.dispatched)

    val restartedActions = FakeActions()
    val context = backgroundScope.coroutineContext
    val restartScope = CoroutineScope(context + SupervisorJob(context[Job]))
    val restarted = TaskExecutor(journal, restartedActions, restartScope)
    assertEquals(saved, restarted.submit(request))
    val modified = request.copy(steps = listOf(launch.copy(action = Action.Open(Target.App(AppTarget.MAPS)))))
    val rejection = runCatching { restarted.submit(modified) }.exceptionOrNull()
    assertTrue(rejection is IllegalArgumentException)
    runCurrent()
    assertEquals(saved, journal.task)
    assertTrue(restartedActions.dispatched.isEmpty())
  }

  @Test
  fun `cancelling during verification retains the issued action result`() = runTest {
    val verification = CompletableDeferred<StepState>()
    val journal = MemoryJournal()
    val actions = FakeActions { verification.await() }
    val executor = TaskExecutor(journal, actions, backgroundScope)

    executor.submit(TaskRequest("task", listOf(open, launch)))
    runCurrent()
    assertEquals(listOf(open.id), actions.dispatched)

    val cancelled = executor.cancel("task")
    assertEquals(Phase.RUNNING, cancelled.states.getValue(open.id).phase)
    assertEquals(Phase.SKIPPED, cancelled.states.getValue(launch.id).phase)
    assertFalse(cancelled.finished)
    val evidence = Result.Window(AppTarget.MAPS, active = true, observedAt = 1)
    verification.complete(StepState(Phase.SUCCEEDED, evidence))
    runCurrent()

    assertEquals(evidence, journal.task?.states?.get(open.id)?.result)
    assertEquals(listOf(open.id), actions.dispatched)
  }

  @Test
  fun `an immediate failure is recorded before the next independent side effect`() = runTest {
    val journal = MemoryJournal()
    val actions = FakeActions { StepState(Phase.FAILED) }
    val executor = TaskExecutor(journal, actions, backgroundScope)

    executor.submit(TaskRequest("task", listOf(observe, launch)))
    runCurrent()

    assertEquals(Phase.FAILED, journal.task?.states?.get(observe.id)?.phase)
    assertEquals(Phase.SKIPPED, journal.task?.states?.get(launch.id)?.phase)
    assertEquals(listOf(observe.id), actions.dispatched)
  }

  @Test
  fun `a different foreground session requires explicit continuation`() = runTest {
    val observation = CompletableDeferred<StepState>()
    val journal = MemoryJournal()
    val actions = FakeActions { step ->
      if (step == observe) observation.await() else StepState(Phase.ISSUED)
    }
    val executor = TaskExecutor(journal, actions, backgroundScope)

    executor.submit(TaskRequest("task", listOf(observe, launch.copy(after = setOf(observe.id)))))
    runCurrent()
    actions.foregroundSessionId = 2
    observation.complete(StepState(Phase.SUCCEEDED))
    runCurrent()
    assertEquals(Phase.PAUSED, journal.task?.states?.get(launch.id)?.phase)

    executor.resume("task")
    runCurrent()
    assertEquals(Phase.ISSUED, journal.task?.states?.get(launch.id)?.phase)
    assertEquals(listOf(observe.id, launch.id), actions.dispatched)
  }

  @Test
  fun `recovery keeps evidence whether the read or verifier arrives first`() = runTest {
    val evidence = Result.Window(AppTarget.MAPS, active = true, observedAt = 1)
    for (readFirst in listOf(true, false)) {
      val connected = CompletableDeferred<Unit>()
      val request = TaskRequest("task", listOf(open, launch.copy(after = setOf(open.id))))
      val journal = MemoryJournal(Task(request).transition(open.id, StepState(Phase.RUNNING)))
      val actions = FakeActions().apply {
        recoverOutcome = {
          connected.await()
          interruptedAction.copy(result = evidence)
        }
      }
      val executor = TaskExecutor(journal, actions, backgroundScope)
      if (!readFirst) {
        connected.complete(Unit)
        executor.reconcile()
      }
      val read = async { executor.read(null) }
      runCurrent()
      if (readFirst) {
        assertFalse(read.isCompleted)
        connected.complete(Unit)
        executor.reconcile()
      }

      val recovered = checkNotNull(read.await())
      assertEquals(Phase.UNKNOWN, recovered.states.getValue(open.id).phase)
      assertEquals(evidence, recovered.states.getValue(open.id).result)
      runCurrent()
      assertEquals(Phase.SKIPPED, journal.task?.states?.get(launch.id)?.phase)
      assertTrue(actions.dispatched.isEmpty())
    }
  }

  private class MemoryJournal(vararg saved: Task) : TaskStore {
    private val tasks = saved.toMutableList()
    val task get() = tasks.lastOrNull()
    var rejectRunningWrite = false

    override suspend fun read(id: String?) = if (id == null) task else tasks.find { it.request.id == id }

    override suspend fun save(task: Task, turn: String?) {
      check(!rejectRunningWrite || task.states.values.none { it.phase == Phase.RUNNING })
      val index = tasks.indexOfFirst { it.request.id == task.request.id }
      if (index < 0) tasks += task else tasks[index] = task
    }

    override suspend fun list(before: String?, limit: Int) =
      tasks.takeWhile { it.request.id != before }.reversed().take(limit)
  }

  private class FakeActions(
    private val outcome: suspend (Step) -> StepState = { StepState(Phase.ISSUED) },
  ) : TaskActions {
    override var foregroundSessionId: Long? = 1
    val dispatched = mutableListOf<String>()
    var recoverOutcome: suspend () -> StepState = { interruptedAction }

    override suspend fun execute(task: Task, step: Step, session: Long?): StepState {
      dispatched += step.id
      return outcome(step)
    }

    override suspend fun recover(task: Task, step: Step) = recoverOutcome()
  }
}
