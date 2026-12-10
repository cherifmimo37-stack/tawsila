
package com.tabibk.tawsila

import android.app.Activity
import android.app.NotificationChannel
import android.app.NotificationManager
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.IntentFilter
import android.os.Bundle
import android.graphics.Color
import android.content.Intent
import android.net.Uri
import android.webkit.WebView
import android.webkit.JavascriptInterface
import android.webkit.WebViewClient
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.widget.Toast
import android.os.Build
import android.content.pm.PackageManager
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject

class MainActivity : Activity() {

    private lateinit var webView: WebView

    private inner class TawsilaPushBridge {
        @JavascriptInterface
        fun refreshRegistration() {
            runOnUiThread {
                val host = Uri.parse(webView.url ?: "").host
                if (host == "tawsila-rdxk.onrender.com") {
                    registerPushTokenWithWebApp()
                }
            }
        }
    }

    private val fcmTokenReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (this@MainActivity::webView.isInitialized) {
                registerPushTokenWithWebApp()
            }
        }
    }
private var pendingGeoCallback:
    android.webkit.GeolocationPermissions.Callback? = null

private var pendingGeoOrigin: String? = null


    private val appUrl = "https://tawsila-rdxk.onrender.com/"
override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray
) {
    super.onRequestPermissionsResult(
        requestCode,
        permissions,
        grantResults
    )

    if (requestCode == 1001) {

        val granted = grantResults.any {
            it == android.content.pm.PackageManager.PERMISSION_GRANTED
        }

        val callback = pendingGeoCallback
        val origin = pendingGeoOrigin

        if (callback != null && origin != null) {
            callback.invoke(origin, granted, false)
        }

        pendingGeoCallback = null
        pendingGeoOrigin = null
    }
}
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        createUrgentNotificationChannel()

        val tokenRefreshFilter = IntentFilter("com.tabibk.tawsila.FCM_TOKEN_REFRESHED")
        if (Build.VERSION.SDK_INT >= 33) {
            registerReceiver(fcmTokenReceiver, tokenRefreshFilter, Context.RECEIVER_NOT_EXPORTED)
        } else {
            registerReceiver(fcmTokenReceiver, tokenRefreshFilter)
        }

        window.statusBarColor = Color.rgb(7, 17, 30)
        requestNotificationPermission()
        FirebaseMessaging.getInstance().token.addOnSuccessListener { token ->
            getSharedPreferences("tawsila_push", MODE_PRIVATE).edit().putString("fcm_token", token).apply()
            if (this::webView.isInitialized) registerPushTokenWithWebApp()
        }

        webView = WebView(this)
        webView.addJavascriptInterface(TawsilaPushBridge(), "TawsilaPush")

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            cacheMode = WebSettings.LOAD_DEFAULT
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
        }

        webView.webViewClient = object : WebViewClient() {

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                if (url?.startsWith(appUrl) == true) registerPushTokenWithWebApp()
            }

            override fun shouldOverrideUrlLoading(
                view: WebView?,
                request: WebResourceRequest?
            ): Boolean {

                val uri = request?.url ?: return false
                val scheme = uri.scheme ?: return false
                val host = uri.host ?: ""

                if (scheme == "http" || scheme == "https") {
                    if (host == "tawsila-rdxk.onrender.com") {
                        return false
                    }
                }

                try {
                    startActivity(Intent(Intent.ACTION_VIEW, uri))
                } catch (e: Exception) {
                    Toast.makeText(
                        this@MainActivity,
                        "تعذر فتح الرابط",
                        Toast.LENGTH_SHORT
                    ).show()
                }

                return true
            }
        }


webView.settings.setGeolocationEnabled(true)

webView.webChromeClient = object : WebChromeClient() {

    override fun onGeolocationPermissionsShowPrompt(
        origin: String?,
        callback: android.webkit.GeolocationPermissions.Callback?
    ) {

        val host = android.net.Uri.parse(origin ?: "").host

if (host != "tawsila-rdxk.onrender.com") {
    callback?.invoke(origin, false, false)
    return
}
        val fine = checkSelfPermission(
            android.Manifest.permission.ACCESS_FINE_LOCATION
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED

        val coarse = checkSelfPermission(
            android.Manifest.permission.ACCESS_COARSE_LOCATION
        ) == android.content.pm.PackageManager.PERMISSION_GRANTED

        if (fine || coarse) {
            callback?.invoke(origin, true, false)
        } else {
            pendingGeoCallback = callback
            pendingGeoOrigin = origin

            requestPermissions(
                arrayOf(
                    android.Manifest.permission.ACCESS_FINE_LOCATION,
                    android.Manifest.permission.ACCESS_COARSE_LOCATION
                ),
                1001
            )
        }
    }
}

        setContentView(webView)

        if (savedInstanceState == null) {
            webView.loadUrl(appUrl)
        } else {
            webView.restoreState(savedInstanceState)
        }
    }

    private fun createUrgentNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)

            // Remove the previous loud channel; Android locks sound settings after creation.
            manager.deleteNotificationChannel("tawsila_notifications_v5")

            val channelId = "tawsila_notifications_v6"
            if (manager.getNotificationChannel(channelId) == null) {
                val hornSound = Uri.parse("android.resource://" + packageName + "/" + R.raw.auto_taxi_horn)
                val audioAttributes = AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
                val channel = NotificationChannel(
                    channelId,
                    "إشعارات أوطو",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "تنبيه قصير بصوت بيب بيب الكلاسيكي للطلبات وتحديثات الرحلات"
                    enableVibration(true)
                    vibrationPattern = longArrayOf(0, 420, 120, 420, 120, 650)
                    enableLights(false)
                    setSound(hornSound, audioAttributes)
                    setShowBadge(true)
                }
                manager.createNotificationChannel(channel)
            }
        }
    }
    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(android.Manifest.permission.POST_NOTIFICATIONS), 2002)
        }
    }

    private fun registerPushTokenWithWebApp() {
        val token = getSharedPreferences("tawsila_push", MODE_PRIVATE).getString("fcm_token", null) ?: return
        val quotedToken = JSONObject.quote(token)
        val script = """
            (function() {
              if (window.__tawsilaPushTimer) clearInterval(window.__tawsilaPushTimer);
              async function registerTawsilaPush() {
                try {
                  const fcmToken = $quotedToken;
                  const driverToken = localStorage.getItem('driverSessionToken');
                  if (driverToken) {
                    await fetch('/api/driver/push-token', {
                      method: 'POST',
                      headers: {'Content-Type':'application/json','Authorization':'Bearer '+driverToken},
                      body: JSON.stringify({token:fcmToken})
                    });
                  }
                  const rideId = localStorage.getItem('currentRideId');
                  const trackingToken = localStorage.getItem('currentRideTrackingToken');
                  if (rideId && trackingToken) {
                    await fetch('/api/rides/'+encodeURIComponent(rideId)+'/push-token', {
                      method: 'POST',
                      headers: {'Content-Type':'application/json','Authorization':'Bearer '+trackingToken},
                      body: JSON.stringify({token:fcmToken})
                    });
                  }
                } catch (e) { console.log('Tawsila push registration:', e); }
              }
              registerTawsilaPush();
              window.__tawsilaPushTimer = setInterval(registerTawsilaPush, 5000);
            })();
        """.trimIndent()
        webView.evaluateJavascript(script, null)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        webView.saveState(outState)
        super.onSaveInstanceState(outState)
    }

    @Deprecated("Deprecated in Android")
    override fun onBackPressed() {
        if (this::webView.isInitialized && webView.canGoBack()) {
            webView.goBack()
        } else {
            super.onBackPressed()
        }
    }

    override fun onDestroy() {
        try {
            unregisterReceiver(fcmTokenReceiver)
        } catch (_: IllegalArgumentException) {
        }
        if (this::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }
}

// Rebuild trigger after removing duplicate generated taxi horn resource.
