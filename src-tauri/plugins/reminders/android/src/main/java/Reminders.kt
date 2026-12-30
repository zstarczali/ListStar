package hu.liststar.reminders

import android.Manifest
import android.annotation.SuppressLint
import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import org.json.JSONArray
import org.json.JSONObject

/**
 * Schedules the plan the UI handed over (kept in the app's preferences, so the
 * receivers find the texts while ListStar is not running).
 */
object Reminders {
  const val EXTRA_KEY = "liststar_key"
  const val EXTRA_REL = "liststar_rel"
  private const val TAG = "ListStar"
  private const val CHANNEL = "reminders"
  private const val MAX_ALARMS = 200
  private const val MAX_FENCES = 100
  /** Leaving and entering the same place again within this time does not notify again. */
  private const val QUIET_MS = 30 * 60 * 1000L

  /** The geofences are registered again once per run of the app: the system may have dropped them. */
  private var fencesChecked = false

  private fun prefs(c: Context): SharedPreferences = c.getSharedPreferences("liststar-reminders", Context.MODE_PRIVATE)

  private fun plan(c: Context): JSONObject =
    try { JSONObject(prefs(c).getString("plan", null) ?: "{}") } catch (e: Exception) { JSONObject() }

  private fun items(plan: JSONObject, name: String): List<JSONObject> {
    val a = plan.optJSONArray(name) ?: JSONArray()
    return (0 until a.length()).mapNotNull { a.optJSONObject(it) }
  }

  private fun fired(c: Context): Set<String> = prefs(c).getStringSet("fired", null)?.toSet() ?: emptySet()

  fun save(c: Context, json: String) {
    val keys = items(JSONObject(json), "dated").map { it.optString("key") }.toSet()
    prefs(c).edit().putString("plan", json).putStringSet("fired", fired(c).filter { it in keys }.toSet()).apply()
  }

  fun granted(c: Context, permission: String) =
    ContextCompat.checkSelfPermission(c, permission) == PackageManager.PERMISSION_GRANTED

  fun backgroundLocation(c: Context) = granted(c, Manifest.permission.ACCESS_FINE_LOCATION) &&
    (Build.VERSION.SDK_INT < 29 || granted(c, Manifest.permission.ACCESS_BACKGROUND_LOCATION))

  // ── at a time ──

  private fun alarmIntent(c: Context, index: Int, key: String): PendingIntent =
    PendingIntent.getBroadcast(
      c, index, Intent(c, AlarmReceiver::class.java).putExtra(EXTRA_KEY, key),
      PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
    )

  /** Replaces every alarm; one whose time has passed unnoticed (phone switched off) is shown now. */
  fun scheduleAlarms(c: Context) {
    val am = c.getSystemService(Context.ALARM_SERVICE) as AlarmManager
    for (i in 0 until prefs(c).getInt("alarms", 0)) am.cancel(alarmIntent(c, i, ""))
    val done = fired(c)
    val now = System.currentTimeMillis()
    var n = 0
    for (r in items(plan(c), "dated").sortedBy { it.optLong("at") }) {
      val key = r.optString("key")
      if (key in done) continue
      val at = r.optLong("at")
      if (at <= now) { fire(c, key); continue }
      if (n >= MAX_ALARMS) break
      val pi = alarmIntent(c, n++, key)
      // without the "Alarms & reminders" permission the system may be some minutes late
      if (Build.VERSION.SDK_INT < 31 || am.canScheduleExactAlarms()) am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
      else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, pi)
    }
    prefs(c).edit().putInt("alarms", n).apply()
  }

  fun fire(c: Context, key: String) {
    val r = items(plan(c), "dated").find { it.optString("key") == key } ?: return
    if (key in fired(c)) return
    prefs(c).edit().putStringSet("fired", fired(c) + key).apply()
    notify(c, r)
  }

  // ── at a place ──

  private fun fenceIntent(c: Context): PendingIntent =
    PendingIntent.getBroadcast(
      c, 0, Intent(c, PlaceReceiver::class.java),
      // the system adds the place to the intent
      PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
    )

  /** Registers the places of the plan; `done(error)` with null when it worked. */
  @SuppressLint("MissingPermission")
  fun registerFences(c: Context, force: Boolean = false, done: (String?) -> Unit = {}) {
    val places = items(plan(c), "places").take(MAX_FENCES)
    val sign = places.map { "${it.optString("key")}|${it.optDouble("lat")}|${it.optDouble("lon")}|${it.optInt("radius")}" }.sorted().joinToString(";")
    if (!force && fencesChecked && sign == prefs(c).getString("fences", null)) return done(null)
    val client = LocationServices.getGeofencingClient(c)
    client.removeGeofences(fenceIntent(c)).addOnCompleteListener {
      prefs(c).edit().remove("fences").apply()
      if (places.isEmpty() || !backgroundLocation(c)) {
        fencesChecked = places.isEmpty()
        done(null) // the UI shows the missing permission from `status`
        return@addOnCompleteListener
      }
      val fences = places.map {
        Geofence.Builder()
          .setRequestId(it.optString("key"))
          .setCircularRegion(it.optDouble("lat"), it.optDouble("lon"), it.optInt("radius", 200).toFloat())
          .setExpirationDuration(Geofence.NEVER_EXPIRE)
          .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER)
          .setNotificationResponsiveness(30_000)
          .build()
      }
      // no initial trigger: editing a list in the shop must not notify again and again
      val req = GeofencingRequest.Builder().setInitialTrigger(0).addGeofences(fences).build()
      try {
        client.addGeofences(req, fenceIntent(c))
          .addOnSuccessListener {
            fencesChecked = true
            prefs(c).edit().putString("fences", sign).apply()
            done(null)
          }
          .addOnFailureListener { e -> Log.w(TAG, "geofences", e); done(e.message ?: e.toString()) }
      } catch (e: SecurityException) { done(e.message ?: e.toString()) }
    }
  }

  fun arrived(c: Context, key: String) {
    val r = items(plan(c), "places").find { it.optString("key") == key } ?: return
    val now = System.currentTimeMillis()
    if (now - prefs(c).getLong("at:$key", 0) < QUIET_MS) return
    prefs(c).edit().putLong("at:$key", now).apply()
    notify(c, r)
  }

  // ── the notification ──

  @SuppressLint("MissingPermission")
  private fun notify(c: Context, r: JSONObject) {
    val nm = NotificationManagerCompat.from(c)
    if (!nm.areNotificationsEnabled()) return
    if (Build.VERSION.SDK_INT >= 26) {
      val name = plan(c).optString("channel").ifEmpty { "ListStar" }
      (c.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager)
        .createNotificationChannel(NotificationChannel(CHANNEL, name, NotificationManager.IMPORTANCE_HIGH))
    }
    val id = r.optString("key").hashCode()
    val n = NotificationCompat.Builder(c, CHANNEL)
      .setSmallIcon(R.drawable.ic_liststar_reminder)
      .setContentTitle(r.optString("title"))
      .setContentText(r.optString("body").lines().joinToString(", "))
      .setStyle(NotificationCompat.BigTextStyle().bigText(r.optString("body")))
      .setPriority(NotificationCompat.PRIORITY_HIGH)
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setAutoCancel(true)
    c.packageManager.getLaunchIntentForPackage(c.packageName)?.component?.let { main ->
      val open = Intent("hu.liststar.OPEN").setComponent(main).putExtra(EXTRA_REL, r.optString("rel"))
        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
      n.setContentIntent(PendingIntent.getActivity(c, id, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
    }
    try { nm.notify(id, n.build()) } catch (e: SecurityException) { Log.w(TAG, "notification", e) }
  }
}

class AlarmReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    intent.getStringExtra(Reminders.EXTRA_KEY)?.let { Reminders.fire(context, it) }
  }
}

class PlaceReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val event = GeofencingEvent.fromIntent(intent) ?: return
    if (event.hasError() || event.geofenceTransition != Geofence.GEOFENCE_TRANSITION_ENTER) return
    for (f in event.triggeringGeofences.orEmpty()) Reminders.arrived(context, f.requestId)
  }
}

class BootReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action != Intent.ACTION_BOOT_COMPLETED && intent.action != Intent.ACTION_MY_PACKAGE_REPLACED) return
    Reminders.scheduleAlarms(context)
    val pending = goAsync()
    Reminders.registerFences(context, force = true) { pending.finish() }
  }
}
