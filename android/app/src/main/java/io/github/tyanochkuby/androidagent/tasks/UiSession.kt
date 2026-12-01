package io.github.tyanochkuby.androidagent.tasks

import android.accessibilityservice.AccessibilityService
import android.app.KeyguardManager
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.os.Build
import android.os.Bundle
import android.os.PowerManager
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import androidx.annotation.RequiresApi
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.UUID
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.Serializable

@Serializable
internal data class UiElement(
  val path: List<Int>,
  val label: String,
  val description: String?,
  val resourceId: String?,
  val className: String?,
  val editable: Boolean,
  val clickable: Boolean,
  val focusable: Boolean,
  val focused: Boolean,
  val canSubmit: Boolean,
  val longClickable: Boolean,
  val scrollForward: Boolean,
  val scrollBackward: Boolean,
  val checked: Boolean?,
  val hint: String?,
)

@Serializable
internal data class UiSnapshot(val id: String, val windowId: Int, val elements: List<UiElement>)

/** A screenshot of [app]'s window, JPEG encoded, with the snapshot read from the same window. */
internal class UiCapture(val app: String, val snapshot: UiSnapshot, val jpeg: ByteArray)

internal class UiSession(
  private val observer: WindowObserver,
  private var targetPackage: String,
  private val expiresAt: Long,
  private val authorized: () -> Boolean,
) {
  private val launchDeadline = SystemClock.elapsedRealtime() + 10_000
  private data class SelectionSnapshot(val ui: UiSnapshot, val identities: List<String>, val limits: List<Int>)

  private var snapshot: SelectionSnapshot? = null
  private var expectedHandoff: String? = null
  private var chooserClasses = emptySet<String>()
  private var chooserWindowId: Int? = null
  private var boundWindowId: Int? = null
  private var followedHandoff = false
  private var checkingLanding = false
  private var windowId: Int? = null
  @Volatile private var stopped = false

  fun hasAccess() = !stopped && authorized() && SystemClock.elapsedRealtime() < expiresAt &&
    !observer.getSystemService(KeyguardManager::class.java).isKeyguardLocked &&
    observer.getSystemService(PowerManager::class.java).isInteractive

  fun stop() {
    expectedHandoff = null
    chooserClasses = emptySet()
    chooserWindowId = null
    boundWindowId = null
    followedHandoff = false
    checkingLanding = false
    stopped = true
    snapshot = null
  }

  suspend fun observe(): UiSnapshot? {
    val activeWindow = withRoot { it.windowId } ?: return null
    if (followedHandoff) {
      check(Build.VERSION.SDK_INT >= 34)
      if (!verifyUnprotectedWindow(activeWindow)) return null
    }
    val observed = readSnapshot(activeWindow) ?: return null
    snapshot = observed
    return observed.ui
  }

  private fun readSnapshot(activeWindow: Int): SelectionSnapshot? =
    withRoot { root ->
      if (root.windowId != activeWindow) return@withRoot null
      val elements = mutableListOf<UiElement>()
      val identities = mutableListOf<String>()
      val limits = mutableListOf<Int>()
      collect(root, emptyList(), Collected(elements, identities, limits), intArrayOf(0))
      SelectionSnapshot(UiSnapshot(UUID.randomUUID().toString(), root.windowId, elements), identities, limits)
    }

  /**
   * Reads the target window and takes a screenshot of that window only, so overlays and other apps stay out of it.
   * Returns null when the window is not ready or changed while it was captured; nothing is kept then. Android refuses
   * secure windows, such as password or banking screens.
   */
  @RequiresApi(34)
  suspend fun capture(): UiCapture? {
    var window = withRoot { it.windowId } ?: return null
    var before = readSnapshot(window) ?: return null
    val previous = snapshot
    var result = screenshot(window)
    if (result == AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT) {
      delay(SCREENSHOT_INTERVAL_MS)
      window = withRoot { it.windowId } ?: return null
      before = readSnapshot(window) ?: return null
      result = screenshot(window)
    }
    val shot = when (result) {
      is AccessibilityService.ScreenshotResult -> result
      AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW -> {
        stop()
        error("This app does not allow screenshots of this screen.")
      }
      AccessibilityService.ERROR_TAKE_SCREENSHOT_INVALID_WINDOW -> return null
      else -> error("Android could not take the screenshot.")
    }
    try {
      // Discard a capture whose window changed or was acted on meanwhile, so the image matches the snapshot.
      if (snapshot !== previous) return null
      val after = readSnapshot(window) ?: return null
      if (after.ui.elements != before.ui.elements || after.identities != before.identities) return null
      val jpeg = withContext(Dispatchers.Default) { encode(shot) }
      if (!hasAccess() || snapshot !== previous || observer.activeWindowId(targetPackage) != window) return null
      snapshot = after
      return UiCapture(targetPackage, after.ui, jpeg)
    } finally {
      shot.hardwareBuffer.close()
    }
  }

  @RequiresApi(34)
  private suspend fun screenshot(windowId: Int): Any = suspendCancellableCoroutine { continuation ->
    observer.takeScreenshotOfWindow(
      windowId, observer.mainExecutor,
      object : AccessibilityService.TakeScreenshotCallback {
        override fun onSuccess(result: AccessibilityService.ScreenshotResult) {
          if (continuation.isActive) continuation.resume(result) else result.hardwareBuffer.close()
        }

        override fun onFailure(errorCode: Int) {
          continuation.resume(errorCode)
        }
      },
    )
  }

  @RequiresApi(34)
  private fun encode(shot: AccessibilityService.ScreenshotResult): ByteArray {
    val hardware = checkNotNull(Bitmap.wrapHardwareBuffer(shot.hardwareBuffer, shot.colorSpace)) {
      "Android could not read the screenshot."
    }
    val software = hardware.copy(Bitmap.Config.ARGB_8888, false)
    hardware.recycle()
    val scale = minOf(1f, MAX_IMAGE_SIDE.toFloat() / maxOf(software.width, software.height))
    val scaled = if (scale < 1f) {
      Bitmap.createScaledBitmap(software, (software.width * scale).toInt(), (software.height * scale).toInt(), true)
        .also { software.recycle() }
    } else software
    return ByteArrayOutputStream().use { out ->
      scaled.compress(Bitmap.CompressFormat.JPEG, 80, out)
      scaled.recycle()
      out.toByteArray()
    }
  }

  @RequiresApi(34)
  private suspend fun verifyUnprotectedWindow(windowId: Int, currentWindow: () -> Int? = { withRoot { it.windowId } }): Boolean =
    withTimeoutOrNull(2_000) {
      while (currentWindow() == windowId) {
        when (val result = screenshot(windowId)) {
          is AccessibilityService.ScreenshotResult -> {
            result.hardwareBuffer.close()
            return@withTimeoutOrNull currentWindow() == windowId
          }
          AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERNAL_ERROR,
          AccessibilityService.ERROR_TAKE_SCREENSHOT_INTERVAL_TIME_SHORT,
          AccessibilityService.ERROR_TAKE_SCREENSHOT_INVALID_WINDOW -> delay(SCREENSHOT_INTERVAL_MS)
          AccessibilityService.ERROR_TAKE_SCREENSHOT_SECURE_WINDOW -> {
            stop()
            error("This window contains protected content.")
          }
          else -> error("Android could not verify the window (screenshot error $result).")
        }
      }
      false
    } ?: false

  suspend fun act(snapshotId: String, elementIndex: Int, witnessIndex: Int, text: String?, action: String?, chooser: Set<String>): String {
    check(boundWindowId == null) { "Select the recipient yourself in the Android Sharesheet." }
    val previous = snapshot
    if (previous?.ui?.id != snapshotId) {
      snapshot = null
      return "stale"
    }
    val destination = action?.takeIf { it.startsWith("handoff:") }?.substringAfter(':')
    val landingPackage = action?.takeIf { it.startsWith("verify_landing:") }
      ?.substringAfter(':')?.ifEmpty { targetPackage }
    val landingLabel = landingPackage?.let {
      require(text != null && text.isNotBlank() && text.length <= 200)
      text
    }
    if (destination != null) {
      require(destination != targetPackage && destination != observer.packageName)
    }
    if (action != null || followedHandoff) {
      if (withRoot { it.windowId } != previous.ui.windowId) return "stale"
      check(Build.VERSION.SDK_INT >= 34) { "Checking this window for protected content needs Android 14." }
      if (!verifyUnprotectedWindow(previous.ui.windowId)) return "stale"
      if (snapshot !== previous) return "stale"
    }
    snapshot = null
    val expected = previous.ui.elements.getOrNull(elementIndex)
      ?: error("This element is not in the snapshot.")
    val witness = previous.ui.elements.getOrNull(witnessIndex)
      ?: error("This element is not in the snapshot.")
    check(witness.path.take(expected.path.size) == expected.path) { "The label must belong to the target element." }
    var windowWithHeading: Int? = null
    val accepted = withRoot { root ->
      if (root.windowId != previous.ui.windowId ||
        atPath(root, witness.path, 0) {
          describe(it, witness.path, previous.limits[witnessIndex]) == witness && identity(it) == previous.identities[witnessIndex]
        } != true
      ) return@withRoot null
      atPath(root, expected.path, 0) { node ->
        if (describe(node, expected.path, previous.limits[elementIndex]) != expected || identity(node) != previous.identities[elementIndex]) {
          return@atPath null
        }
        when (action) {
          "focus" -> {
            check(expected.focusable) { "This field does not support input focus." }
            if (expected.focused) return@atPath true
            return@atPath node.performAction(AccessibilityNodeInfo.ACTION_FOCUS)
          }
          "submit_text" -> {
            check(expected.canSubmit) { "This field does not support keyboard submit." }
            check(text != null && node.text?.toString() == text) { "The focused field does not contain the expected text." }
            return@atPath node.performAction(AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id)
          }
          "long_click" -> {
            check(expected.longClickable) { "This element does not support long press." }
            return@atPath node.performAction(AccessibilityNodeInfo.ACTION_LONG_CLICK)
          }
          "scroll_forward" -> {
            check(expected.scrollForward) { "This list cannot scroll forward." }
            return@atPath node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD)
          }
          "scroll_backward" -> {
            check(expected.scrollBackward) { "This list cannot scroll backward." }
            return@atPath node.performAction(AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD)
          }
          null -> Unit
          action.takeIf { destination != null || landingLabel != null } -> Unit
          else -> error("Unsupported UI action.")
        }
        if (text == null || landingLabel != null) {
          check(expected.clickable) { "This element does not support click." }
          if (landingLabel != null && containsHeading(root, targetPackage, landingLabel, intArrayOf(400), 0)) {
            windowWithHeading = root.windowId
          }
          expectedHandoff = destination
          chooserClasses = chooser
          chooserWindowId = null
          checkingLanding = landingLabel != null
          node.performAction(AccessibilityNodeInfo.ACTION_CLICK)
        } else {
          require(text.length <= 500) { "Text is too long." }
          check(expected.editable) { "This element does not support text entry." }
          val args = Bundle().apply {
            putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text)
          }
          node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
        }
      }
    }
    if (accepted == null) return "stale"
    if (!accepted) {
      expectedHandoff = null
      checkingLanding = false
    }
    check(accepted) { "Android did not accept the action." }
    if (destination != null) {
      try {
        val handedOff = withTimeoutOrNull(4_000) {
          while (hasAccess()) {
            val window = handoffWindow(destination)
            if (window != null) {
              check(Build.VERSION.SDK_INT >= 34)
              val verified = verifyUnprotectedWindow(window) {
                handoffWindow(destination).takeIf { hasAccess() }
              }
              if (verified && hasAccess() && handoffWindow(destination) == window) {
                targetPackage = destination
                windowId = window
                followedHandoff = true
                boundWindowId = window.takeIf { chooserClasses.isNotEmpty() }
                expectedHandoff = null
                return@withTimeoutOrNull true
              }
            }
            delay(100)
          }
          error("The UI session ended during the handoff.")
        }
        check(handedOff == true) { "Android did not show the expected destination." }
        if (chooser.isNotEmpty()) return "sharesheet_opened"
      } catch (error: Exception) {
        stop()
        throw error
      }
    }
    return if (landingLabel == null || landingPackage == null) "issued"
    else checkLanding(landingPackage, landingLabel, windowWithHeading)
  }

  private fun handoffWindow(destination: String): Int? =
    observer.activeWindowId(destination)?.takeIf { chooserClasses.isEmpty() || it == chooserWindowId }

  /** Checks one expected title after a click without granting access to the destination. */
  @RequiresApi(34)
  private suspend fun checkLanding(expectedPackage: String, label: String, windowWithHeading: Int?): String {
    var destination: String? = null
    try {
      return withTimeoutOrNull(2_500) {
        while (hasAccess()) {
          val active = observer.activePackage()
          if (active != null) {
            if (active != targetPackage && destination == null) destination = active
            if (destination != null && (active != expectedPackage || !isSystemApp(active)))
              return@withTimeoutOrNull "landing_unverified"
            val window = observer.activeWindowId(active).takeIf { active == expectedPackage }
            if (window != null && verifyUnprotectedWindow(window) {
                observer.activeWindowId(active).takeIf { hasAccess() }
              }) {
              val root = observer.rootInActiveWindow
              if (root != null) {
                val found = useNode(root) {
                  hasAccess() && root.windowId == window &&
                    (active != targetPackage || window != windowWithHeading) &&
                    containsHeading(root, active, label, intArrayOf(400), 0)
                }
                if (found && hasAccess() && observer.activeWindowId(active) == window)
                  return@withTimeoutOrNull "landing_verified"
              }
            }
          }
          delay(200)
        }
        "landing_unverified"
      } ?: if (hasAccess() && destination == null && observer.activePackage() == targetPackage) {
        "issued"
      } else "landing_unverified"
    } finally {
      checkingLanding = false
      if (destination != null || observer.activePackage() != targetPackage) stop()
    }
  }

  @RequiresApi(34)
  private fun containsHeading(node: AccessibilityNodeInfo, pkg: String, label: String, remaining: IntArray, depth: Int, inToolbar: Boolean = false): Boolean {
    if (remaining[0]-- <= 0 || depth > 20 || node.packageName?.toString() != pkg ||
      node.isPassword || node.isAccessibilityDataSensitive || node.isClickable
    ) return false
    val toolbar = inToolbar || node.className?.endsWith(".Toolbar") == true ||
      node.viewIdResourceName?.endsWith(":id/toolbar") == true
    if (node.isVisibleToUser && (node.isHeading || toolbar) && node.text?.toString() == label) return true
    for (index in 0 until node.childCount) {
      if (remaining[0] <= 0) break
      val child = childAt(node, index) ?: continue
      if (useNode(child) { containsHeading(child, pkg, label, remaining, depth + 1, toolbar) }) return true
    }
    return false
  }

  private fun isSystemApp(pkg: String): Boolean = try {
    observer.packageManager.getApplicationInfo(pkg, 0).flags and ApplicationInfo.FLAG_SYSTEM != 0
  } catch (_: PackageManager.NameNotFoundException) {
    false
  }

  fun foregroundChanged(activePackage: String?, event: AccessibilityEvent) {
    if (expectedHandoff != null && event.packageName?.toString() == expectedHandoff &&
      event.className?.toString() in chooserClasses
    ) chooserWindowId = event.windowId
    if (!checkingLanding && windowId != null && activePackage != null &&
      activePackage != targetPackage && activePackage != expectedHandoff
    ) stop()
  }

  private fun <T> withRoot(block: (AccessibilityNodeInfo) -> T): T? {
    val now = SystemClock.elapsedRealtime()
    if (!hasAccess()) stop()
    check(!stopped) { "The UI session ended. Return to Android Agent to start again." }
    if (Build.VERSION.SDK_INT >= 33) observer.clearCache()
    val root = observer.rootInActiveWindow
    if (root == null) {
      check(windowId == null && now < launchDeadline) { "The target window is unavailable." }
      return null
    }
    return useNode(root) {
      if (boundWindowId != null && root.windowId != boundWindowId) {
        stop()
        error("The Android Sharesheet window changed.")
      }
      if (root.packageName?.toString() != targetPackage) {
        if (windowId != null || now >= launchDeadline) {
          stop()
          error("The target app lost the foreground. Return to Android Agent to continue.")
        }
        null
      } else {
        windowId = root.windowId
        block(root)
      }
    }
  }

  private class Collected(val elements: MutableList<UiElement>, val identities: MutableList<String>, val limits: MutableList<Int>) {
    var textLeft = TEXT_BUDGET
  }

  private fun collect(node: AccessibilityNodeInfo, path: List<Int>, into: Collected, visited: IntArray) {
    if (visited[0]++ >= 400 || path.size > 20) return
    if (node.packageName?.toString() != targetPackage) return
    // Long text, such as an expanded description, stays whole until the snapshot's text budget runs out.
    val limit = into.textLeft.coerceIn(SHORT_TEXT, LONG_TEXT)
    describe(node, path, limit)?.let {
      into.elements.add(it)
      into.identities.add(identity(node))
      into.limits.add(limit)
      into.textLeft -= it.label.length + (it.description?.length ?: 0)
    }
    for (index in 0 until node.childCount) {
      if (visited[0] >= 400) break
      childAt(node, index)?.let { child -> useNode(child) { collect(child, path + index, into, visited) } }
    }
  }

  private fun describe(node: AccessibilityNodeInfo, path: List<Int>, limit: Int): UiElement? {
    if (!node.isVisibleToUser || node.isPassword ||
      (Build.VERSION.SDK_INT >= 34 && node.isAccessibilityDataSensitive)
    ) return null
    val label = (node.text ?: node.contentDescription)?.toString().orEmpty().take(limit)
    val actions = node.actionList.map { it.id }
    val editable = node.isEnabled && AccessibilityNodeInfo.ACTION_SET_TEXT in actions
    val clickable = node.isEnabled && AccessibilityNodeInfo.ACTION_CLICK in actions
    val longClickable = node.isEnabled && AccessibilityNodeInfo.ACTION_LONG_CLICK in actions
    val scrollForward = node.isEnabled && AccessibilityNodeInfo.ACTION_SCROLL_FORWARD in actions
    val scrollBackward = node.isEnabled && AccessibilityNodeInfo.ACTION_SCROLL_BACKWARD in actions
    if (label.isBlank() && !editable && !clickable && !longClickable && !scrollForward && !scrollBackward) return null
    val focused = editable && node.isFocused
    val focusable = editable && (focused || AccessibilityNodeInfo.ACTION_FOCUS in actions)
    val canSubmit = focused && Build.VERSION.SDK_INT >= 30 &&
      AccessibilityNodeInfo.AccessibilityAction.ACTION_IME_ENTER.id in actions
    return UiElement(
      path, label, node.contentDescription?.toString()?.take(limit), node.viewIdResourceName,
      node.className?.toString(), editable, clickable, focusable, focused, canSubmit, longClickable, scrollForward, scrollBackward,
      node.isChecked.takeIf { node.isCheckable },
      if (editable && Build.VERSION.SDK_INT >= 26) node.hintText?.toString()?.take(limit) else null,
    )
  }

  private fun identity(node: AccessibilityNodeInfo): String {
    val digest = MessageDigest.getInstance("SHA-256")
    for (value in listOf(node.text, node.contentDescription)) {
      val text = value?.toString().orEmpty()
      digest.update(text.length.toString().toByteArray())
      digest.update(0)
      digest.update(text.toByteArray())
    }
    return android.util.Base64.encodeToString(digest.digest(), android.util.Base64.NO_WRAP)
  }

  private fun childAt(node: AccessibilityNodeInfo, index: Int): AccessibilityNodeInfo? =
    try {
      node.getChild(index)
    } catch (_: IndexOutOfBoundsException) {
      // The provider can replace the children while a live tree is being read.
      null
    }

  private fun <T> atPath(root: AccessibilityNodeInfo, path: List<Int>, depth: Int, block: (AccessibilityNodeInfo) -> T): T? {
    if (root.packageName?.toString() != targetPackage) return null
    if (depth == path.size) return block(root)
    val child = childAt(root, path[depth]) ?: return null
    return useNode(child) { atPath(child, path, depth + 1, block) }
  }

  private companion object {
    // Long enough for legible text while keeping image input small.
    const val MAX_IMAGE_SIDE = 1_568
    const val SCREENSHOT_INTERVAL_MS = 500L
    const val SHORT_TEXT = 200
    const val LONG_TEXT = 4_000
    const val TEXT_BUDGET = 16_000
  }
}

@Suppress("DEPRECATION")
internal inline fun <T> useNode(node: AccessibilityNodeInfo, read: () -> T): T =
  try { read() } finally { if (Build.VERSION.SDK_INT < 33) node.recycle() }
