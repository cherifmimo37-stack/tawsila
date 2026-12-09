package com.tabibk.tawsila

import android.content.Intent
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage

class TawsilaMessagingService : FirebaseMessagingService() {

    override fun onNewToken(token: String) {
        super.onNewToken(token)
        getSharedPreferences("tawsila_push", MODE_PRIVATE)
            .edit().putString("fcm_token", token).apply()

        // Notify an open WebView so it can register the refreshed token immediately.
        sendBroadcast(
            Intent("com.tabibk.tawsila.FCM_TOKEN_REFRESHED").setPackage(packageName)
        )
    }

}
