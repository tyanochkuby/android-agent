package io.github.tyanochkuby.androidagent.google

import android.app.Activity
import android.app.Dialog
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.ColorDrawable
import android.graphics.drawable.GradientDrawable
import android.graphics.drawable.RippleDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import io.github.tyanochkuby.androidagent.MainActivity
import kotlin.coroutines.resume
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

/**
 * Shows [service]'s question over Android Agent, styled like its Settings panels, and returns the chosen option's
 * value, or null when dismissed or left for a minute. The first option, Google's usual "Allow once", is the filled button.
 */
internal suspend fun askApproval(service: String, approval: Approval): String? = withContext(Dispatchers.Main) {
  val activity = MainActivity.foregroundSession?.activity
    ?: error("Google needs your approval for this. Ask again with Android Agent open.")
  // An unanswered question would hold the agent's turn, so it cancels after a minute.
  withTimeoutOrNull(APPROVAL_TIMEOUT_MS) { ask(activity, service, approval) }
}

private suspend fun ask(activity: MainActivity, service: String, approval: Approval): String? =
  suspendCancellableCoroutine { continuation ->
    val dialog = Dialog(activity)
    fun choose(value: String?) {
      if (continuation.isActive) continuation.resume(value)
      dialog.dismiss()
    }
    dialog.setContentView(ScrollView(activity).apply {
      addView(LinearLayout(activity).apply {
        orientation = LinearLayout.VERTICAL
        val padding = activity.dp(24)
        setPadding(padding, padding, padding, activity.dp(16))
        background = rounded(PANEL, activity.dp(28)).apply { setStroke(activity.dp(1), BORDER) }
        // Google's own title doesn't say which app asks.
        addView(activity.text(service, 14f, MUTED, bold = true).apply { setPadding(0, 0, 0, activity.dp(8)) })
        addView(activity.text(approval.title, 20f, TEXT, bold = true))
        addView(activity.text(approval.message, 16f, BODY).apply {
          setLineSpacing(0f, 1.25f)
          setPadding(0, activity.dp(12), 0, activity.dp(20))
        })
        approval.options.forEachIndexed { index, (value, label) ->
          addView(activity.pill(label, primary = index == 0) { choose(value) })
        }
      })
    })
    dialog.window?.apply {
      setBackgroundDrawable(ColorDrawable(Color.TRANSPARENT))
      setLayout(activity.resources.displayMetrics.widthPixels - activity.dp(32), WRAP_CONTENT)
    }
    // The dialog can't outlive its activity, and the call waiting on it would hang.
    val closeWithActivity = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_DESTROY) choose(null) }
    activity.lifecycle.addObserver(closeWithActivity)
    dialog.setOnDismissListener {
      activity.lifecycle.removeObserver(closeWithActivity)
      choose(null)
    }
    continuation.invokeOnCancellation { activity.runOnUiThread { dialog.dismiss() } }
    dialog.show()
  }

private fun Activity.pill(label: String, primary: Boolean, onClick: () -> Unit) =
  text(label, 16f, if (primary) ON_ACCENT else TEXT, bold = true).apply {
    gravity = Gravity.CENTER
    minHeight = dp(52)
    setPadding(dp(16), dp(12), dp(16), dp(12))
    val shape = rounded(if (primary) ACCENT else Color.TRANSPARENT, dp(26)).apply {
      if (!primary) setStroke(dp(1), CONTROL)
    }
    background = RippleDrawable(ColorStateList.valueOf(RIPPLE), shape, null)
    isClickable = true
    setOnClickListener { onClick() }
    layoutParams = LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply { topMargin = dp(8) }
  }

private fun Activity.text(value: String, size: Float, color: Int, bold: Boolean = false) = TextView(this).apply {
  text = value
  setTextSize(TypedValue.COMPLEX_UNIT_SP, size)
  setTextColor(color)
  if (bold) typeface = Typeface.DEFAULT_BOLD
}

private fun rounded(color: Int, radius: Int) = GradientDrawable().apply {
  setColor(color)
  cornerRadius = radius.toFloat()
}

private fun Activity.dp(value: Int) = (value * resources.displayMetrics.density).toInt()

private const val APPROVAL_TIMEOUT_MS = 60_000L

// Android Agent's colours, from `colors` in App.tsx.
private val PANEL = Color.parseColor("#22251E")
private val BORDER = Color.parseColor("#3B4133")
private val CONTROL = Color.parseColor("#67725E")
private val TEXT = Color.parseColor("#FBFAF4")
private val BODY = Color.parseColor("#C5C9BD")
private val MUTED = Color.parseColor("#A4AB9B")
private val ACCENT = Color.parseColor("#C9F37B")
private val ON_ACCENT = Color.parseColor("#19220F")
private val RIPPLE = Color.parseColor("#33FFFFFF")
