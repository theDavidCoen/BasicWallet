package app.basic.wallet

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder

class BitchatMeshForegroundService : Service() {
  companion object {
    const val CHANNEL_ID = "basic-mesh"
    const val NOTIFICATION_ID = 0x4d33
    const val EXTRA_CHANNEL_NAME = "channelName"
    const val EXTRA_TITLE = "title"
    const val EXTRA_BODY = "body"
    const val ACTION_STOP = "app.basic.wallet.MESH_STOP"

    @Volatile var pausedForPair: Boolean = false
    @Volatile var running: Boolean = false
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    if (intent?.action == ACTION_STOP) {
      stopForeground(STOP_FOREGROUND_REMOVE)
      stopSelf()
      running = false
      return START_NOT_STICKY
    }
    val channelName = intent?.getStringExtra(EXTRA_CHANNEL_NAME) ?: "Basic mesh"
    val title = intent?.getStringExtra(EXTRA_TITLE) ?: "Basic mesh"
    val body =
      if (pausedForPair) {
        intent?.getStringExtra("pausedBody") ?: "Mesh paused for pairing"
      } else {
        intent?.getStringExtra(EXTRA_BODY) ?: "Nearby mesh is active"
      }
    ensureChannel(channelName)
    val notification = buildNotification(title, body)
    if (Build.VERSION.SDK_INT >= 34) {
      startForeground(
        NOTIFICATION_ID,
        notification,
        ServiceInfo.FOREGROUND_SERVICE_TYPE_CONNECTED_DEVICE,
      )
    } else {
      startForeground(NOTIFICATION_ID, notification)
    }
    running = true
    // Do not resurrect the notification after a process kill without a post-unlock runtime start.
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    running = false
    super.onDestroy()
  }

  private fun ensureChannel(name: String) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val mgr = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
    val existing = mgr.getNotificationChannel(CHANNEL_ID)
    if (existing != null) return
    val channel =
      NotificationChannel(CHANNEL_ID, name, NotificationManager.IMPORTANCE_LOW).apply {
        setShowBadge(false)
        description = name
      }
    mgr.createNotificationChannel(channel)
  }

  private fun buildNotification(title: String, body: String): Notification {
    val builder =
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Notification.Builder(this, CHANNEL_ID)
      } else {
        @Suppress("DEPRECATION")
        Notification.Builder(this)
      }
    return builder
      .setContentTitle(title)
      .setContentText(body)
      .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .build()
  }
}
