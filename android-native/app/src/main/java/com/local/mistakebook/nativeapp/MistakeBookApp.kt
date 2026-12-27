package com.local.mistakebook.nativeapp

import android.app.Application
import com.local.mistakebook.nativeapp.notify.CaptureNotificationHelper
import com.local.mistakebook.nativeapp.update.AndroidAppUpdater
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import ui.feice.mochi.icons.MochiLucide

class MistakeBookApp : Application() {

    private val appScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    override fun onCreate() {
        super.onCreate()
        CaptureNotificationHelper(this).ensureChannel()
        appScope.launch {
            runCatching { AndroidAppUpdater.cleanupStaleApks(this@MistakeBookApp) }
            runCatching { MochiLucide.preload(this@MistakeBookApp) }
        }
    }
}
