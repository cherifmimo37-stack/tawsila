package com.tabibk.tawsila

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.media.AudioAttributes
import android.net.Uri
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.drawable.Drawable
import android.os.Build
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class TawsilaMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        getSharedPreferences("tawsila_push", MODE_PRIVATE)
            .edit().putString("fcm_token", token).apply()

        // Refresh the server registration while the WebView is open.
        sendBroadcast(
            Intent("com.tabibk.tawsila.FCM_TOKEN_REFRESHED").setPackage(packageName)
        )
    }

    // Notification messages are shown automatically by Android while the app
    // is in the background. This displays the same notification when the app
    // is open, so foreground and background behavior stay consistent.
    override fun onMessageReceived(message: RemoteMessage) {
        super.onMessageReceived(message)

        val title = message.notification?.title
            ?: message.data["title"]
            ?: "أوطو — تحديث رحلة"
        val body = message.notification?.body
            ?: message.data["body"]
            ?: "لديك تحديث جديد بخصوص طلب الرحلة."

        showRideNotification(title, body, message.data["rideId"] ?: message.data["driverId"], message.data["event"])
    }

    private fun showRideNotification(
        title: String,
        body: String,
        rideId: String?,
        event: String?
    ) {
        val isDocumentExpiry = event?.startsWith("document_expiry_") == true
        // A dedicated, user-controllable channel gives document reminders their own
        // notification-volume sound settings without changing existing ride alerts.
        val channelId = if (isDocumentExpiry) {
            "tawsila_document_expiry_v1"
        } else {
            "tawsila_notifications_v7"
        }
        val manager = getSystemService(NotificationManager::class.java)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            manager.getNotificationChannel(channelId) == null) {
            val sound = Uri.parse("android.resource://$packageName/${R.raw.auto_notification}")
            val attributes = AudioAttributes.Builder()
                .setUsage(if (isDocumentExpiry) AudioAttributes.USAGE_NOTIFICATION else AudioAttributes.USAGE_ALARM)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            val channel = NotificationChannel(
                channelId,
                if (isDocumentExpiry) "تنبيهات صلاحية الوثائق" else "إشعارات أوطو",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = if (isDocumentExpiry) {
                    "تنبيه صوتي قبل ثلاثة أيام من انتهاء صلاحية وثائق السائق"
                } else {
                    "بيب بيب قصير لتحديثات الطلبات والرحلات"
                }
                enableVibration(true)
                vibrationPattern = longArrayOf(0, 420, 120, 420, 120, 650)
                enableLights(false)
                setSound(sound, attributes)
            }
            manager.createNotificationChannel(channel)
        }

        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
            ?: Intent(this, MainActivity::class.java)
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val pendingIntent = PendingIntent.getActivity(
            this,
            (rideId.orEmpty() + event.orEmpty()).hashCode(),
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            Notification.Builder(this, channelId)
        } else {
            Notification.Builder(this)
                .setSound(Uri.parse("android.resource://$packageName/${R.raw.auto_notification}"))
                .setVibrate(longArrayOf(0, 120, 80, 120))
                .setPriority(Notification.PRIORITY_HIGH)
        }

        val notification = builder
            .setSmallIcon(R.drawable.auto_notification)
            .setLargeIcon(createAppNotificationLogo())
            .setColor(Color.rgb(22, 136, 213))
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setCategory(Notification.CATEGORY_EVENT)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setAutoCancel(true)
            .setContentIntent(pendingIntent)
            .setOnlyAlertOnce(true)
            .build()

        val notificationId = (rideId.orEmpty() + ":" + event.orEmpty()).hashCode()
        manager.notify(notificationId, notification)
    }

    private fun createAppNotificationLogo(): Bitmap? {
        val drawable: Drawable = getDrawable(R.drawable.auto_logo) ?: return null
        val width = drawable.intrinsicWidth.coerceAtLeast(128)
        val height = drawable.intrinsicHeight.coerceAtLeast(128)
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        drawable.setBounds(0, 0, width, height)
        drawable.draw(canvas)
        return bitmap
    }
}
