package com.lifestyleassistant.pedometer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;

/**
 * Restores pedometer tracking state on device boot (SPEC §2.3, §4.2, §6.3).
 *
 * - Acquires a brief 3,000 ms timeout PARTIAL_WAKE_LOCK.
 * - Resets hardware counter baseline (TYPE_STEP_COUNTER resets to 0 on reboot).
 * - Reschedules Auto-Start/Auto-Stop alarms and ensures {@link ServiceWatchdogWorker} is enqueued.
 * - Starts {@link StepTrackingService} if {@code is_tracking == true}.
 */
public class BootReceiver extends BroadcastReceiver {

    private static final long BOOT_WAKELOCK_TIMEOUT_MS = 3_000L;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || !Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) {
            return;
        }

        Context appCtx = context.getApplicationContext();
        PowerManager.WakeLock wakeLock = null;
        PowerManager pm = (PowerManager) appCtx.getSystemService(Context.POWER_SERVICE);
        if (pm != null) {
            try {
                wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Pedometer:BootReceiverLock");
                wakeLock.setReferenceCounted(false);
                wakeLock.acquire(BOOT_WAKELOCK_TIMEOUT_MS);
            } catch (Exception ignored) {
                wakeLock = null;
            }
        }

        try {
            PedometerPrefs prefs = PedometerPrefs.getInstance(appCtx);
            // TYPE_STEP_COUNTER resets to 0 on reboot; clear persisted baseline immediately.
            prefs.resetHardwareBaseline();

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
