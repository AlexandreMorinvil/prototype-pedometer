package com.lifestyleassistant.pedometer;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.os.PowerManager;

/**
 * Receives scheduled pedometer alarms (SPEC §4.2, §6.3):
 * - Auto-Start / Auto-Stop daily schedule triggers (updates prefs, starts/stops service, reschedules next day)
 * - Hourly rollover tick (forces immediate hour/midnight boundary check in {@link StepTrackingService})
 * - Software progressive sensor sleep wake alarm (transitions service into Probing_1s)
 */
public class ScheduleAlarmReceiver extends BroadcastReceiver {

    private static final long BRIEF_WAKELOCK_MS = 3_000L;

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) {
            return;
        }
        Context appCtx = context.getApplicationContext();
        String action = intent.getAction();
        PedometerPrefs prefs = PedometerPrefs.getInstance(appCtx);

        if (PedometerAlarmScheduler.ACTION_ALARM_AUTO_START.equals(action)) {
            PowerManager.WakeLock wakeLock = acquireBriefWakeLock(appCtx, "Pedometer:AutoStartLock");
            try {
                PedometerAlarmScheduler.scheduleNextAutoStart(appCtx);
                if (!prefs.isAutoStartEnabled()) {
                    return;
                }
                prefs.setTracking(true);
                ServiceWatchdogWorker.enqueue(appCtx);
                PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_START);
            } finally {
                releaseQuietly(wakeLock);
            }
            return;
        }

        if (PedometerAlarmScheduler.ACTION_ALARM_AUTO_STOP.equals(action)) {
            PedometerAlarmScheduler.scheduleNextAutoStop(appCtx);
            if (!prefs.isAutoStopEnabled()) {
                return;
            }
            prefs.setTracking(false);
            PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_STOP);
            return;
        }

        if (PedometerAlarmScheduler.ACTION_ALARM_HOUR_TICK.equals(action)) {
            if (StepTrackingService.isRunning()) {
                PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_HOUR_TICK);
            } else if (prefs.isTracking()) {
                // Service was unexpectedly stopped; restart it so hourly rollover and tracking resume
                PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_START);
            }
            return;
        }

        if (PedometerAlarmScheduler.ACTION_ALARM_SLEEP_WAKE.equals(action)) {
            if (!StepTrackingService.isRunning()) {
                return;
            }
            PowerManager.WakeLock wakeLock = acquireBriefWakeLock(appCtx, "Pedometer:SleepWakeHandoff");
            try {
                PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_SLEEP_WAKE);
            } finally {
                releaseQuietly(wakeLock);
            }
        }
    }

    private static PowerManager.WakeLock acquireBriefWakeLock(Context context, String tag) {
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        if (pm == null) {
            return null;
        }
        try {
            PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag);
            wl.setReferenceCounted(false);
            wl.acquire(BRIEF_WAKELOCK_MS);
            return wl;
        } catch (Exception ignored) {
            return null;
        }
    }

    private static void releaseQuietly(PowerManager.WakeLock wl) {
        if (wl != null) {
            try {
                if (wl.isHeld()) {
                    wl.release();
                }
            } catch (Exception ignored) {
            }
        }
    }
}
