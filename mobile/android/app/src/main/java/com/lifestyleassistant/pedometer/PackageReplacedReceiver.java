package com.lifestyleassistant.pedometer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;

/**
 * Restores pedometer alarms, WorkManager watchdog, and active tracking service after an
 * app update (SPEC §2.3, §4.2, §6.3).
 */
public class PackageReplacedReceiver extends BroadcastReceiver {

    private static final long WAKELOCK_TIMEOUT_MS = 3_000L;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || !Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) {
            return;
        }

        Context appCtx = context.getApplicationContext();
        PowerManager.WakeLock wakeLock = null;
        PowerManager pm = (PowerManager) appCtx.getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            try {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Pedometer:PackageReplacedLock");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(WAKELOCK_TIMEOUT_MS);
            } catch (Exception ignored) {
                wakeLock = null;
            }
        }

        try {
            PedometerPrefs prefs = PedometerPrefs.getInstance(appCtx);
            PedometerAlarmScheduler.ensureNotificationChannel(appCtx);
            PedometerAlarmScheduler.scheduleAutoAlarms(appCtx);
            ServiceWatchdogWorker.enqueue(appCtx);

            if (prefs.isTracking()) {
                PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_START);
            }
        } finally {
            if (wakeLock != null) {
                try {
                    if (wakeLock.isHeld()) {
                        wakeLock.release();
                    }
                } catch (Exception ignored) {
                }
            }
        }
    }
}
