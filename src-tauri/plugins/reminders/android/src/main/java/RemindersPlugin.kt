package hu.liststar.reminders

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.location.LocationManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.webkit.WebView
import androidx.core.app.NotificationManagerCompat
import androidx.core.location.LocationManagerCompat
import app.tauri.PermissionState
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.Permission
import app.tauri.annotation.PermissionCallback
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource

@InvokeArg
class RequestArgs {
  var kind: String = ""
}

@TauriPlugin(
  permissions = [
    Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications"),
    Permission(strings = [Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION], alias = "location"),
    Permission(strings = [Manifest.permission.ACCESS_BACKGROUND_LOCATION], alias = "background")
  ]
)
class RemindersPlugin(private val activity: Activity) : Plugin(activity) {
  /** List of the tapped notification, until the UI asks for it. */
  private var opened = ""

  override fun load(webView: WebView) {
    super.load(webView)
    onNewIntent(activity.intent ?: return)
  }

  override fun onNewIntent(intent: Intent) {
    val rel = intent.getStringExtra(Reminders.EXTRA_REL) ?: return
    intent.removeExtra(Reminders.EXTRA_REL)
    opened = rel
  }

  @Command
  fun takeOpened(invoke: Invoke) {
    val r = JSObject()
    r.put("rel", opened)
    opened = ""
    invoke.resolve(r)
  }

  @Command
  fun apply(invoke: Invoke) {
    Reminders.save(activity, invoke.getRawArgs())
    Reminders.scheduleAlarms(activity)
    Reminders.registerFences(activity) { error ->
      val r = JSObject()
      r.put("error", error ?: "")
      invoke.resolve(r)
    }
  }

  private fun state(): JSObject {
    val r = JSObject()
    val notifications = when {
      NotificationManagerCompat.from(activity).areNotificationsEnabled() -> "granted"
      Build.VERSION.SDK_INT >= 33 -> name(getPermissionState("notifications"))
      else -> "denied" // switched off in the system settings
    }
    r.put("notifications", if (notifications == "granted" && !NotificationManagerCompat.from(activity).areNotificationsEnabled()) "denied" else notifications)
    r.put("location", name(getPermissionState("location")))
    r.put("background", if (Reminders.backgroundLocation(activity)) "granted" else if (Build.VERSION.SDK_INT < 29) name(getPermissionState("location")) else name(getPermissionState("background")))
    r.put("services", LocationManagerCompat.isLocationEnabled(activity.getSystemService(Context.LOCATION_SERVICE) as LocationManager))
    return r
  }

  private fun name(s: PermissionState?) = when (s) {
    PermissionState.GRANTED -> "granted"
    PermissionState.DENIED -> "denied"
    else -> "prompt"
  }

  @Command
  fun status(invoke: Invoke) {
    invoke.resolve(state())
  }

  @Command
  fun request(invoke: Invoke) {
    val kind = invoke.parseArgs(RequestArgs::class.java).kind
    val asked = when (kind) {
      "notifications" -> Build.VERSION.SDK_INT >= 33
      "location" -> true
      // Android lets the user give it only after the ordinary location permission
      "background" -> Build.VERSION.SDK_INT >= 29 && getPermissionState("location") == PermissionState.GRANTED
      else -> false
    }
    if (asked) requestPermissionForAlias(kind, invoke, "asked") else invoke.resolve(state())
  }

  @PermissionCallback
  fun asked(invoke: Invoke) {
    invoke.resolve(state())
  }

  @SuppressLint("MissingPermission")
  @Command
  fun position(invoke: Invoke) {
    if (!Reminders.granted(activity, Manifest.permission.ACCESS_FINE_LOCATION) && !Reminders.granted(activity, Manifest.permission.ACCESS_COARSE_LOCATION)) {
      invoke.reject("location: not allowed")
      return
    }
    val client = LocationServices.getFusedLocationProviderClient(activity)
    client.getCurrentLocation(Priority.PRIORITY_HIGH_ACCURACY, CancellationTokenSource().token)
      .addOnSuccessListener { l ->
        if (l == null) {
          invoke.reject("location: not available")
        } else {
          val r = JSObject()
          r.put("lat", l.latitude)
          r.put("lon", l.longitude)
          r.put("accuracy", l.accuracy.toDouble())
          invoke.resolve(r)
        }
      }
      .addOnFailureListener { e -> invoke.reject(e.message ?: e.toString()) }
  }

  @Command
  fun openSettings(invoke: Invoke) {
    activity.startActivity(
      Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    )
    invoke.resolve()
  }
}
