package com.lifestyleassistant.pedometer;

import android.content.Context;

import androidx.annotation.NonNull;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;

import java.util.concurrent.TimeUnit;

/**
 * Unique 1-hour WorkManager watchdog (SPEC §6.3):
 * Ensures {@link StepTrackingService} is restarted (and missed hardware steps recovered via
 * {@link HardwareRecoveryHelper}) whenever {@code is_tracking == true} and the service was killed.
 */
public class ServiceWatchdogWorker extends Worker {

    public static final String UNIQUE_WORK_NAME = "pedometer_service_watchdog";

    public ServiceWatchdogWorker(@NonNull Context context, @NonNull WorkerParameters workerParams) {
        super(context, workerParams);
    }

    /** Enqueues the 1-hour periodic watchdog using {@link ExistingPeriodicWorkPolicy#KEEP}. */
    public static void enqueue(Context context) {
        if (context == null) {
            return;
        }
        PeriodicWorkRequest request = new PeriodicWorkRequest.Builder(
                ServiceWatchdogWorker.class,
                1,
                TimeUnit.HOURS
        ).build();

        WorkManager.getInstance(context.getApplicationContext()).enqueueUniquePeriodicWork(
                UNIQUE_WORK_NAME,
                ExistingPeriodicWorkPolicy.KEEP,
                request
        );
    }

    /** Cancels the periodic watchdog if ever explicitly needed. */
    public static void cancel(Context context) {
        if (context == null) {
            return;
        }
        WorkManager.getInstance(context.getApplicationContext()).cancelUniqueWork(UNIQUE_WORK_NAME);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context appCtx = getApplicationContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(appCtx);

        // Keep Auto-Start/Auto-Stop alarms healthy even when currently paused
        PedometerAlarmScheduler.scheduleAutoAlarms(appCtx);

        if (!prefs.isTracking()) {
            return Result.success();
        }

        if (!StepTrackingService.isRunning()) {
            String effectiveMode = CapabilityDetector.resolveEffectiveMode(appCtx, prefs);
            if (PedometerPrefs.MODE_HARDWARE.equals(effectiveMode)) {
                HardwareRecoveryHelper.recoverMissedStepsSync(appCtx);
            }
            PedometerAlarmScheduler.startTrackingService(appCtx, StepTrackingService.ACTION_START);
        }

        return Result.success();
    }
}
