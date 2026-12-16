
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
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.ProgressBar
import android.view.View
import android.view.Gravity
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.content.res.ColorStateList
import android.os.Handler
import android.os.Looper
import android.util.TypedValue
import android.os.Build
import android.content.pm.PackageManager
import com.google.firebase.messaging.FirebaseMessaging
import org.json.JSONObject

class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var appRoot: FrameLayout
    private lateinit var startupScreen: View
    private val startupHandler = Handler(Looper.getMainLooper())
    private var startupRetryScheduled = false
    private val startupRetry = object : Runnable {
        override fun run() {
            startupRetryScheduled = false
            if (!this@MainActivity::webView.isInitialized) return
            webView.loadUrl(appUrl)
        }
    }

    private fun dp(value: Int): Int =
        (value * resources.displayMetrics.density).toInt()

    private fun createStartupScreen(): View {
        val root = FrameLayout(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.rgb(5, 29, 51), Color.rgb(8, 66, 105), Color.rgb(5, 29, 51))
            )
            isClickable = true
            isFocusable = true
        }

        val glow = View(this).apply {
            background = GradientDrawable(
                GradientDrawable.Orientation.TL_BR,
                intArrayOf(Color.argb(55, 34, 160, 218), Color.TRANSPARENT)
            ).also { it.cornerRadius = dp(220).toFloat() }
        }
        val glowParams = FrameLayout.LayoutParams(dp(300), dp(300), Gravity.TOP or Gravity.END)
        glowParams.setMargins(0, dp(-130), dp(-110), 0)
        root.addView(glow, glowParams)

        val content = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setPadding(dp(28), dp(28), dp(28), dp(28))
        }
        val contentParams = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        )
        root.addView(content, contentParams)

        val emblem = TextView(this).apply {
            text = "🚕"
            gravity = Gravity.CENTER
            textSize = 43f
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(Color.argb(34, 255, 255, 255))
                setStroke(dp(1), Color.argb(85, 255, 255, 255))
            }
            elevation = dp(8).toFloat()
        }
        val emblemParams = LinearLayout.LayoutParams(dp(112), dp(112))
        emblemParams.bottomMargin = dp(18)
        content.addView(emblem, emblemParams)

        val brand = TextView(this).apply {
            text = "أوطو"
            setTextColor(Color.WHITE)
            textSize = 38f
            typeface = Typeface.create("sans-serif", Typeface.BOLD)
            gravity = Gravity.CENTER
            textDirection = View.TEXT_DIRECTION_RTL
        }
        content.addView(brand, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
        ))

        val location = TextView(this).apply {
            text = "AUTO OUARGLA"
            setTextColor(Color.rgb(255, 166, 82))
            textSize = 13f
            letterSpacing = 0.18f
            typeface = Typeface.create("sans-serif", Typeface.BOLD)
            gravity = Gravity.CENTER
        }
        val locationParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
        )
        locationParams.topMargin = dp(3)
        content.addView(location, locationParams)

        val tagline = TextView(this).apply {
            text = "تنقّل براحة وأمان"
            setTextColor(Color.rgb(218, 234, 245))
            textSize = 15f
            gravity = Gravity.CENTER
            textDirection = View.TEXT_DIRECTION_RTL
        }
        val taglineParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
        )
        taglineParams.topMargin = dp(12)
        content.addView(tagline, taglineParams)

        val progress = ProgressBar(this).apply {
            isIndeterminate = true
            indeterminateTintList = ColorStateList.valueOf(Color.rgb(255, 151, 62))
        }
        val progressParams = LinearLayout.LayoutParams(dp(42), dp(42))
        progressParams.topMargin = dp(38)
        content.addView(progress, progressParams)

        val waiting = TextView(this).apply {
            text = "جارٍ تجهيز أوطو..."
            setTextColor(Color.rgb(205, 224, 238))
            textSize = 13f
            gravity = Gravity.CENTER
            textDirection = View.TEXT_DIRECTION_RTL
        }
        val waitingParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT
        )
        waitingParams.topMargin = dp(13)
        content.addView(waiting, waitingParams)

        val footer = TextView(this).apply {
            text = "ورقلة • الجزائر"
            setTextColor(Color.argb(175, 220, 235, 246))
            textSize = 11f
            gravity = Gravity.CENTER
        }
        val footerParams = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
            Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
        )
        footerParams.bottomMargin = dp(28)
        root.addView(footer, footerParams)
        return root
    }

    private fun scheduleStartupRetry() {
        if (startupRetryScheduled || isFinishing) return
        startupRetryScheduled = true
        startupHandler.postDelayed(startupRetry, 2500)
    }

    private fun verifyAppPageLoaded() {
        if (!this::webView.isInitialized) return
        webView.evaluateJavascript(
            "(function(){return !!document.getElementById('welcome') && !!document.querySelector('.tawsila-home');})()"
        ) { result ->
            if (result == "true") {
                startupHandler.removeCallbacks(startupRetry)
                startupRetryScheduled = false
                if (this::startupScreen.isInitialized && startupScreen.parent != null) {
                    startupScreen.animate().alpha(0f).setDuration(350).withEndAction {
                        appRoot.removeView(startupScreen)
                    }.start()
                }
            } else {
                scheduleStartupRetry()
            }
        }
    }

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
                if (url?.startsWith(appUrl) == true) {
                    registerPushTokenWithWebApp()
                    verifyAppPageLoaded()
                }
            }

            override fun onReceivedError(
                view: WebView?,
                request: WebResourceRequest?,
                error: android.webkit.WebResourceError?
            ) {
                super.onReceivedError(view, request, error)
                if (request?.isForMainFrame == true) scheduleStartupRetry()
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

        appRoot = FrameLayout(this)
        appRoot.addView(webView, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ))
        startupScreen = createStartupScreen()
        appRoot.addView(startupScreen, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.MATCH_PARENT
        ))
        setContentView(appRoot)

        if (savedInstanceState == null) {
            webView.loadUrl(appUrl)
        } else {
            webView.restoreState(savedInstanceState)
            webView.post { verifyAppPageLoaded() }
        }
    }

    private fun createUrgentNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val manager = getSystemService(NotificationManager::class.java)

            // Remove the previous loud channel; Android locks sound settings after creation.
            manager.deleteNotificationChannel("tawsila_notifications_v5")

            val channelId = "tawsila_notifications_v7"
            if (manager.getNotificationChannel(channelId) == null) {
                val hornSound = Uri.parse("android.resource://" + packageName + "/" + R.raw.auto_notification)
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
                  try { localStorage.setItem('tawsila_fcm_token', fcmToken); } catch (_) {}
                  const driverToken = localStorage.getItem('driverSessionToken');
                  if (driverToken) {
                    await fetch('/api/driver/push-token', {
                      method: 'POST',
                      headers: {'Content-Type':'application/json','Authorization':'Bearer '+driverToken},
                      body: JSON.stringify({token:fcmToken})
                    });
                  }
                  const adminKey = sessionStorage.getItem('tawsilaAdminKey');
                  if (adminKey) {
                    await fetch('/api/admin/push-token', {
                      method: 'POST',
                      headers: {'Content-Type':'application/json','x-admin-key':adminKey},
                      body: JSON.stringify({token:fcmToken})
                    });
                    window.__tawsilaAdminPushRegistered = true;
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
        startupHandler.removeCallbacks(startupRetry)
        if (this::webView.isInitialized) {
            webView.destroy()
        }
        super.onDestroy()
    }
}

// Rebuild trigger after removing duplicate generated taxi horn resource.
