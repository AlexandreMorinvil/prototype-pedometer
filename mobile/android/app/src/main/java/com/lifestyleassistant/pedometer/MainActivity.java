package com.lifestyleassistant.pedometer;

import android.os.Bundle;

import com.getcapacitor.BridgeActivity;

import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Main Capacitor host activity.
 * Registers {@link PedometerPlugin} prior to {@code super.onCreate}, ensures notification
 * channel & WorkManager watchdog exist, and triggers hardware missed-step recovery +
 * service restart if tracking was active while the process was killed (SPEC §4.2, §6.3).
 */
public class MainActivity extends BridgeActivity {

    private final AtomicBoolean recoveryInProgress = new AtomicBoolean(false);

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PedometerPlugin.class);
        super.onCreate(savedInstanceState);
        ensureTrackingInfrastructureAndRecover();
    }

    @Override
    public void onResume() {
        super.onResume();
        ensureTrackingInfrastructureAndRecover();
    }

    private void ensureTrackingInfrastructureAndRecover() {
        PedometerAlarmScheduler.ensureNotificationChannel(this);
        ServiceWatchdogWorker.enqueue(this);
        PedometerAlarmScheduler.scheduleAutoAlarms(this);

        // Crash / process-death recovery for interrupted GPS walks:
        // transition any dangling 'recording' row to 'paused' so UI offers Resume / Finish & Save.
        if (!WalkSessionService.isRunning()) {
            PedometerDbHelper db = PedometerDbHelper.getInstance(this);
            PedometerDbHelper.WalkSessionRecord dangling = db.getActiveWalkSession();
            if (dangling != null && PedometerDbHelper.WALK_STATUS_RECORDING.equals(dangling.status)) {
                db.updateWalkSessionStatus(
                        dangling.id,
                        PedometerDbHelper.WALK_STATUS_PAUSED,
                        System.currentTimeMillis()
                );
            }
        }

        PedometerPrefs prefs = PedometerPrefs.getInstance(this);
        if (!prefs.isTracking() || StepTrackingService.isRunning()) {
            return;
        }

        String effectiveMode = CapabilityDetector.resolveEffectiveMode(this, prefs);
        if (effectiveMode == null || !CapabilityDetector.canStartHealthForegroundService(this, effectiveMode)) {
            return;
        }

        if (!recoveryInProgress.compareAndSet(false, true)) {
            return;
        }

        boolean needsHardwareRecovery = PedometerPrefs.MODE_HARDWARE.equals(effectiveMode)
                && prefs.isHardwareInitialized()
                && prefs.getHardwareCount() >= 0L;

        if (needsHardwareRecovery) {
            HardwareRecoveryHelper.recoverMissedStepsAsync(this, recoveredSteps -> {
                try {
                    if (prefs.isTracking() && !StepTrackingService.isRunning()) {
                        PedometerAlarmScheduler.startTrackingService(this, StepTrackingService.ACTION_START);
                    }
                } finally {
                    recoveryInProgress.set(false);
                }
            });
        } else {
            try {
                PedometerAlarmScheduler.startTrackingService(this, StepTrackingService.ACTION_START);
            } finally {
                recoveryInProgress.set(false);
            }
        }
    }
}
