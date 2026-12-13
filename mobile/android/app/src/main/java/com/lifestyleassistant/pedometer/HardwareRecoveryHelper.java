package com.lifestyleassistant.pedometer;

import android.content.Context;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Handler;
import android.os.HandlerThread;

import java.util.TimeZone;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Force-stop / process-kill missed-step recovery helper for Hardware mode (SPEC §4.2).
 *
 * When {@code is_tracking == true}, mode is {@code "hardware"}, and {@link StepTrackingService}
 * was dead, reads a single {@code TYPE_STEP_COUNTER} sample (2.5 s timeout). If
 * {@code currentCount > savedCount} (with {@code savedCount >= 0}), credits
 * {@code min(currentCount - savedCount, 20_000)} steps to the current local (date, hour)
 * using the monthly average ms/step (fallback 600 ms/step), and updates persisted hardware state.
 */
public final class HardwareRecoveryHelper {

    public static final long RECOVERY_TIMEOUT_MS = 2_500L;
    public static final long MAX_RECOVERED_STEPS = 20_000L;
    public static final long DEFAULT_MS_PER_STEP = 600L;
    public static final long MAX_MS_PER_STEP = 1_500L;

    private static final ExecutorService RECOVERY_EXECUTOR = Executors.newSingleThreadExecutor();

    public interface RecoveryCallback {
        void onComplete(long recoveredSteps);
    }

    private HardwareRecoveryHelper() {
    }

    /**
     * Runs hardware step recovery off the calling thread and notifies {@code callback} when done.
     */
    public static void recoverMissedStepsAsync(Context context, RecoveryCallback callback) {
        if (context == null) {
            if (callback != null) {
                callback.onComplete(0L);
            }
            return;
        }
        Context appCtx = context.getApplicationContext();
        RECOVERY_EXECUTOR.execute(() -> {
            long recovered = recoverMissedStepsSync(appCtx);
            if (callback != null) {
                callback.onComplete(recovered);
            }
        });
    }

    /**
     * Synchronously probes {@code TYPE_STEP_COUNTER} once (up to {@link #RECOVERY_TIMEOUT_MS})
     * and credits any missed hardware delta since the last persisted checkpoint.
     *
     * Must NOT be called on the Android main thread.
     *
     * @return number of missed steps recovered (0 if none or ineligible).
     */
    public static long recoverMissedStepsSync(Context context) {
        if (context == null) {
            return 0L;
        }
        Context appCtx = context.getApplicationContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(appCtx);

        if (!prefs.isTracking() || StepTrackingService.isRunning()) {
            return 0L;
        }
        if (!PedometerPrefs.MODE_HARDWARE.equals(CapabilityDetector.resolveEffectiveMode(appCtx, prefs))) {
            return 0L;
        }
        if (!prefs.isHardwareInitialized() || prefs.getHardwareCount() < 0L) {
            return 0L;
        }
        if (!CapabilityDetector.hasActivityRecognitionPermission(appCtx)
                || !CapabilityDetector.hasHardwareStepCounter(appCtx)) {
            return 0L;
        }

        SensorManager sm = CapabilityDetector.getAttributedSensorManager(appCtx);
        if (sm == null) {
            return 0L;
        }
        Sensor stepCounter = sm.getDefaultSensor(Sensor.TYPE_STEP_COUNTER);
        if (stepCounter == null) {
            return 0L;
        }

        HandlerThread thread = new HandlerThread("PedometerHwRecovery");
        thread.start();
        Handler handler = new Handler(thread.getLooper());

        CountDownLatch latch = new CountDownLatch(1);
        AtomicLong observedCount = new AtomicLong(-1L);

        SensorEventListener listener = new SensorEventListener() {
            @Override
            public void onSensorChanged(SensorEvent event) {
                if (event != null && event.values != null && event.values.length > 0) {
                    long raw = (long) event.values[0];
                    if (observedCount.compareAndSet(-1L, raw)) {
                        sm.unregisterListener(this);
                        latch.countDown();
                    }
                }
            }

            @Override
            public void onAccuracyChanged(Sensor sensor, int accuracy) {
            }
        };

        try {
            boolean registered = sm.registerListener(listener, stepCounter, SensorManager.SENSOR_DELAY_NORMAL, handler);
            if (!registered) {
                return 0L;
            }
            latch.await(RECOVERY_TIMEOUT_MS, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        } catch (SecurityException ignored) {
            return 0L;
        } finally {
            try {
                sm.unregisterListener(listener);
            } catch (Exception ignored) {
            }
            thread.quitSafely();
        }

        long currentCount = observedCount.get();
        if (currentCount < 0L) {
            return 0L;
        }

        return applyRecoveryReading(appCtx, prefs, currentCount, System.currentTimeMillis());
    }

    /**
     * Credits missed steps from a single {@code TYPE_STEP_COUNTER} reading against persisted state.
     */
    static long applyRecoveryReading(Context appCtx, PedometerPrefs prefs, long currentCount, long nowWallMs) {
        long savedCount = prefs.getHardwareCount();
        boolean initialized = prefs.isHardwareInitialized();
        if (!initialized || savedCount < 0L) {
            return 0L;
        }

        if (currentCount > savedCount) {
            long missed = Math.min(currentCount - savedCount, MAX_RECOVERED_STEPS);
            int[] dhm = StepAccumulator.wallMsToDateHourMinute(nowWallMs, TimeZone.getDefault());
            int dateInt = dhm[0];
            int hour = dhm[1];
            int minuteOfDay = dhm[2];

            PedometerDbHelper db = PedometerDbHelper.getInstance(appCtx);
            long avgMsPerStep = db.getMonthlyAverageMsPerStep(dateInt);
            if (avgMsPerStep <= 0L) {
                avgMsPerStep = DEFAULT_MS_PER_STEP;
            }
            avgMsPerStep = Math.min(avgMsPerStep, MAX_MS_PER_STEP);

            long creditedDurationMs = missed * avgMsPerStep;
            db.ensureDayRows(dateInt);
            db.addHourlyAndMinuteDelta(
                    dateInt,
                    hour,
                    missed,
                    creditedDurationMs,
                    minuteOfDay,
                    Math.min(missed, PedometerDbHelper.MAX_MINUTE_STEPS),
                    Math.min(creditedDurationMs, PedometerDbHelper.MAX_MINUTE_DURATION_MS)
            );
            prefs.saveHardwareStateSync(currentCount, nowWallMs, true);
            return missed;
        }

        if (currentCount < savedCount) {
            // Sensor hub counter reset (e.g. missed reboot broadcast); re-baseline cleanly
            prefs.saveHardwareStateSync(currentCount, nowWallMs, true);
        }
        return 0L;
    }
}
