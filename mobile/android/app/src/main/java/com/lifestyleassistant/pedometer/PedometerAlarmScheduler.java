package com.lifestyleassistant.pedometer;

import android.app.AlarmManager;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import android.os.PowerManager;
import android.util.Log;

import androidx.core.content.ContextCompat;

import java.util.Calendar;

/**
 * Schedules and cancels Pedometer alarms (hourly rollover, Auto-Start/Auto-Stop,
 * progressive sensor sleep wake), creates the silent foreground notification channel,
 * and safely starts/stops {@link StepTrackingService} (SPEC §4.2, §6.2, §6.3).
 */
public final class PedometerAlarmScheduler {

    private static final String TAG = "PedometerAlarmScheduler";

    public static final String CHANNEL_TRACKING = "pedometer_tracking_channel";
    public static final String CHANNEL_WALK_SESSION = "pedometer_walk_session_channel";
    public static final int NOTIF_ID_TRACKING = 5101;
    public static final int NOTIF_ID_WALK = 5102;

    public static final String ACTION_ALARM_AUTO_START = "com.lifestyleassistant.pedometer.ALARM_AUTO_START";
    public static final String ACTION_ALARM_AUTO_STOP = "com.lifestyleassistant.pedometer.ALARM_AUTO_STOP";
    public static final String ACTION_ALARM_HOUR_TICK = "com.lifestyleassistant.pedometer.ALARM_HOUR_TICK";
    public static final String ACTION_ALARM_SLEEP_WAKE = "com.lifestyleassistant.pedometer.ALARM_SLEEP_WAKE";

    private static final int REQ_AUTO_START = 5201;
    private static final int REQ_AUTO_STOP = 5202;
    private static final int REQ_HOUR_TICK = 5203;
    private static final int REQ_SLEEP_WAKE = 5204;

    private PedometerAlarmScheduler() {
    }

    /**
     * Ensures the silent {@code IMPORTANCE_LOW} notification channel exists (SPEC §6.2).
     */
    public static void ensureNotificationChannel(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            return;
        }
        NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm == null) {
            return;
        }
        NotificationChannel channel = new NotificationChannel(
                CHANNEL_TRACKING,
                "Step tracking",
                NotificationManager.IMPORTANCE_LOW
        );
        channel.setDescription("Silent ongoing notification shown while step tracking is active.");
        channel.setSound(null, null);
        channel.enableVibration(false);
        channel.setShowBadge(false);
        nm.createNotificationChannel(channel);

        NotificationChannel walkChannel = new NotificationChannel(
                CHANNEL_WALK_SESSION,
                "Walk GPS recording",
                NotificationManager.IMPORTANCE_LOW
        );
        walkChannel.setDescription("Silent ongoing notification shown while recording a GPS walk.");
        walkChannel.setSound(null, null);
        walkChannel.enableVibration(false);
        walkChannel.setShowBadge(false);
        nm.createNotificationChannel(walkChannel);
    }

    /** Returns true if exact alarms can be scheduled (always true below API 31). */
    public static boolean canScheduleExactAlarms(Context context) {
        if (context == null) {
            return false;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            return true;
        }
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        return am != null && am.canScheduleExactAlarms();
    }

    /** Returns true if the app is exempted from Doze / battery optimization. */
    public static boolean isBatteryOptimizationIgnored(Context context) {
        if (context == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.M) {
            return true;
        }
        PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
        return pm != null && pm.isIgnoringBatteryOptimizations(context.getPackageName());
    }

    /** Reconciles both daily Auto-Start and Auto-Stop alarms against current preferences. */
    public static void scheduleAutoAlarms(Context context) {
        if (context == null) {
            return;
        }
        PedometerPrefs prefs = PedometerPrefs.getInstance(context);
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            return;
        }

        long nowMs = System.currentTimeMillis();

        if (prefs.isAutoStartEnabled()) {
            long triggerMs = computeNextDailyTriggerMs(prefs.getAutoStartTime(), nowMs);
            scheduleAlarm(am, triggerMs, buildReceiverPendingIntent(context, ACTION_ALARM_AUTO_START, REQ_AUTO_START));
        } else {
            cancelAlarm(context, am, ACTION_ALARM_AUTO_START, REQ_AUTO_START);
        }

        if (prefs.isAutoStopEnabled()) {
            long triggerMs = computeNextDailyTriggerMs(prefs.getAutoStopTime(), nowMs);
            scheduleAlarm(am, triggerMs, buildReceiverPendingIntent(context, ACTION_ALARM_AUTO_STOP, REQ_AUTO_STOP));
        } else {
            cancelAlarm(context, am, ACTION_ALARM_AUTO_STOP, REQ_AUTO_STOP);
        }
    }

    /** Immediately schedules tomorrow's Auto-Start alarm after today's fires. */
    public static void scheduleNextAutoStart(Context context) {
        if (context == null) {
            return;
        }
        PedometerPrefs prefs = PedometerPrefs.getInstance(context);
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            return;
        }
        if (!prefs.isAutoStartEnabled()) {
            cancelAlarm(context, am, ACTION_ALARM_AUTO_START, REQ_AUTO_START);
            return;
        }
        long baseMs = System.currentTimeMillis() + 65_000L;
        long triggerMs = computeNextDailyTriggerMs(prefs.getAutoStartTime(), baseMs);
        scheduleAlarm(am, triggerMs, buildReceiverPendingIntent(context, ACTION_ALARM_AUTO_START, REQ_AUTO_START));
    }

    /** Immediately schedules tomorrow's Auto-Stop alarm after today's fires. */
    public static void scheduleNextAutoStop(Context context) {
        if (context == null) {
            return;
        }
        PedometerPrefs prefs = PedometerPrefs.getInstance(context);
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            return;
        }
        if (!prefs.isAutoStopEnabled()) {
            cancelAlarm(context, am, ACTION_ALARM_AUTO_STOP, REQ_AUTO_STOP);
            return;
        }
        long baseMs = System.currentTimeMillis() + 65_000L;
        long triggerMs = computeNextDailyTriggerMs(prefs.getAutoStopTime(), baseMs);
        scheduleAlarm(am, triggerMs, buildReceiverPendingIntent(context, ACTION_ALARM_AUTO_STOP, REQ_AUTO_STOP));
    }

    /** Schedules an alarm at the top of the next local hour (:00:00) for hourly/midnight rollover. */
    public static void scheduleHourlyRollover(Context context) {
        if (context == null) {
            return;
        }
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            return;
        }
        long triggerMs = computeNextTopOfHourMs(System.currentTimeMillis());
        scheduleAlarm(am, triggerMs, buildReceiverPendingIntent(context, ACTION_ALARM_HOUR_TICK, REQ_HOUR_TICK));
    }

    public static void cancelHourlyRollover(Context context) {
        if (context == null) {
            return;
        }
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am != null) {
            cancelAlarm(context, am, ACTION_ALARM_HOUR_TICK, REQ_HOUR_TICK);
        }
    }

    /** Schedules the software-mode progressive sleep wake alarm after {@code delayMs}. */
    public static void scheduleSleepWake(Context context, long delayMs) {
        if (context == null) {
            return;
        }
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am == null) {
            return;
        }
        long triggerMs = System.currentTimeMillis() + Math.max(1_000L, delayMs);
        scheduleAlarm(am, triggerMs, buildReceiverPendingIntent(context, ACTION_ALARM_SLEEP_WAKE, REQ_SLEEP_WAKE));
    }

    public static void cancelSleepWake(Context context) {
        if (context == null) {
            return;
        }
        AlarmManager am = (AlarmManager) context.getSystemService(Context.ALARM_SERVICE);
        if (am != null) {
            cancelAlarm(context, am, ACTION_ALARM_SLEEP_WAKE, REQ_SLEEP_WAKE);
        }
    }

    /**
     * Safely starts or delivers a command intent to {@link StepTrackingService},
     * guarding against Android 12+/14+ FGS start exceptions.
     */
    public static boolean startTrackingService(Context context, String action) {
        if (context == null) {
            return false;
        }
        Context appCtx = context.getApplicationContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(appCtx);

        if (StepTrackingService.ACTION_STOP.equals(action)) {
            if (!StepTrackingService.isRunning()) {
                return true;
            }
            Intent stopIntent = new Intent(appCtx, StepTrackingService.class);
            stopIntent.setAction(StepTrackingService.ACTION_STOP);
            try {
                appCtx.startService(stopIntent);
                return true;
            } catch (Exception e) {
                try {
                    appCtx.stopService(stopIntent);
                    return true;
                } catch (Exception ignored) {
                    return false;
                }
            }
        }

        // Verify Android 14+ health FGS prerequisites before launching foreground service
        String effectiveMode = CapabilityDetector.resolveEffectiveMode(appCtx, prefs);
        if (!CapabilityDetector.canStartHealthForegroundService(appCtx, effectiveMode)) {
            Log.w(TAG, "Cannot start health FGS; missing sensor or permission for mode=" + effectiveMode);
            return false;
        }

        Intent svcIntent = new Intent(appCtx, StepTrackingService.class);
        svcIntent.setAction(action != null ? action : StepTrackingService.ACTION_START);
        try {
            if (StepTrackingService.isRunning()) {
                appCtx.startService(svcIntent);
            } else {
                ContextCompat.startForegroundService(appCtx, svcIntent);
            }
            return true;
        } catch (SecurityException | IllegalStateException e) {
            Log.w(TAG, "Failed to start StepTrackingService (" + action + "): " + e.getMessage());
            return false;
        }
    }

    /**
     * Safely starts or delivers a command intent to {@link WalkSessionService}.
     */
    public static boolean startWalkSessionService(Context context, Intent intent) {
        if (context == null || intent == null) {
            return false;
        }
        Context appCtx = context.getApplicationContext();
        String action = intent.getAction();
        if (WalkSessionService.ACTION_STOP_WALK.equals(action) && !WalkSessionService.isRunning()) {
            return false;
        }
        if (!WalkSessionService.ACTION_STOP_WALK.equals(action)
                && !CapabilityDetector.hasAnyLocationPermission(appCtx)) {
            Log.w(TAG, "Cannot start location FGS; missing location permission");
            return false;
        }
        try {
            if (WalkSessionService.isRunning()) {
                appCtx.startService(intent);
            } else {
                ContextCompat.startForegroundService(appCtx, intent);
            }
            return true;
        } catch (SecurityException | IllegalStateException e) {
            Log.w(TAG, "Failed to start WalkSessionService (" + action + "): " + e.getMessage());
            return false;
        }
    }

    /**
     * Computes the next future epoch timestamp matching local {@code "HH:mm"} strictly after
     * {@code baseNowMs + 5_000 ms} (today if still ahead, otherwise tomorrow).
     */
    public static long computeNextDailyTriggerMs(String hhmm, long baseNowMs) {
        String normalized = PedometerPrefs.normalizeTimeString(hhmm, "07:00");
        int hour = Integer.parseInt(normalized.substring(0, 2));
        int minute = Integer.parseInt(normalized.substring(3, 5));

        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(baseNowMs);
        cal.set(Calendar.HOUR_OF_DAY, hour);
        cal.set(Calendar.MINUTE, minute);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);

        if (cal.getTimeInMillis() <= baseNowMs + 5_000L) {
            cal.add(Calendar.DAY_OF_MONTH, 1);
        }
        return cal.getTimeInMillis();
    }

    /** Computes the next local top-of-hour (:00:00) timestamp strictly after {@code nowMs}. */
    public static long computeNextTopOfHourMs(long nowMs) {
        Calendar cal = Calendar.getInstance();
        cal.setTimeInMillis(nowMs);
        cal.set(Calendar.MINUTE, 0);
        cal.set(Calendar.SECOND, 0);
        cal.set(Calendar.MILLISECOND, 0);
        cal.add(Calendar.HOUR_OF_DAY, 1);
        return cal.getTimeInMillis();
    }

    private static PendingIntent buildReceiverPendingIntent(Context context, String action, int requestCode) {
        Intent intent = new Intent(context, ScheduleAlarmReceiver.class);
        intent.setAction(action);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        return PendingIntent.getBroadcast(context, requestCode, intent, flags);
    }

    private static void scheduleAlarm(AlarmManager am, long triggerAtMillis, PendingIntent pi) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                if (am.canScheduleExactAlarms()) {
                    am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
                } else {
                    am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
                }
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
            } else {
                am.setExact(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
            }
        } catch (SecurityException e) {
            // Fallback gracefully if exact alarm permission was revoked between check and schedule
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
            } else {
                am.set(AlarmManager.RTC_WAKEUP, triggerAtMillis, pi);
            }
        }
    }

    private static void cancelAlarm(Context context, AlarmManager am, String action, int requestCode) {
        Intent intent = new Intent(context, ScheduleAlarmReceiver.class);
        intent.setAction(action);
        int flags = PendingIntent.FLAG_NO_CREATE;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            flags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent existing = PendingIntent.getBroadcast(context, requestCode, intent, flags);
        if (existing != null) {
            am.cancel(existing);
            existing.cancel();
        }
    }
}
