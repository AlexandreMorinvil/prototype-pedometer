package com.lifestyleassistant.pedometer;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.hardware.Sensor;
import android.hardware.SensorEvent;
import android.hardware.SensorEventListener;
import android.hardware.SensorManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;
import androidx.core.content.ContextCompat;

import java.text.NumberFormat;
import java.util.Locale;
import java.util.TimeZone;

/**
 * Foreground step-tracking service ({@code foregroundServiceType="health"}, {@code START_STICKY})
 * supporting Hardware Step Sensor mode (zero CPU WakeLock) and Software Accelerometer Standard
 * (50 Hz adaptive + progressive sleep) & Energy-Saving (5 Hz) modes (SPEC §2.2–§2.3, §3.2.5–§3.2.6,
 * §3.5, §4.2, §6.1–§6.2).
 */
public class StepTrackingService extends Service {

    private static final String TAG = "StepTrackingService";

    public static final String ACTION_START = "com.lifestyleassistant.pedometer.ACTION_START";
    public static final String ACTION_STOP = "com.lifestyleassistant.pedometer.ACTION_STOP";
    public static final String ACTION_RELOAD_CONFIG = "com.lifestyleassistant.pedometer.ACTION_RELOAD_CONFIG";
    public static final String ACTION_EDIT_TODAY_RELOAD = "com.lifestyleassistant.pedometer.ACTION_EDIT_TODAY_RELOAD";
    public static final String ACTION_HOUR_TICK = "com.lifestyleassistant.pedometer.ACTION_HOUR_TICK";
    public static final String ACTION_SLEEP_WAKE = "com.lifestyleassistant.pedometer.ACTION_SLEEP_WAKE";

    public static final String SENSOR_WARNING_MESSAGE =
            "The sensor is not working properly. Please restart the device.";

    private static final int HIGH_RATE_DELAY_US = 20_000;       // 50 Hz
    private static final int LOW_RATE_DELAY_US = 200_000;       // 5 Hz
    private static final long DOWNSHIFT_QUIET_MS = 7_500L;      // 50 Hz -> 5 Hz after > 7,500 ms quiet
    private static final long SLEEP_TRIGGER_QUIET_MS = 30_000L; // 5 Hz watch -> Sleeping after 30 s
    private static final long PROBE_DURATION_MS = 1_001L;       // 1,000 ms probe window
    private static final long STARTUP_WATCHDOG_MS = 5_000L;
    private static final int STARTUP_MIN_SAMPLES = 15;
    private static final long SCREEN_OFF_CHECK_DELAY_MS = 500L;
    private static final int SCREEN_OFF_MAX_RETRIES = 5;
    private static final long NOTIF_THROTTLE_MS = 60_000L;
    private static final int NOTIF_ACCENT_COLOR = 0xFF2FAAFF;

    private enum SoftwarePowerState {
        HIGH_RATE_50HZ,
        LOW_RATE_5HZ,
        SLEEPING,
        PROBING_1S
    }

    /** Listener hook consumed by Phase 5's {@code PedometerPlugin} for live JS event dispatch. */
    public interface ServiceEventListener {
        void onStepUpdate(
                String dateKey,
                int hour,
                int todaySteps,
                long todayDurationMs,
                int[] hourlySteps,
                long[] hourlyDurationMs
        );

        void onDateChanged(String newDateKey);

        void onTrackingStateChanged(boolean isTracking, String mode);

        void onSensorHealthWarning(String message);
    }

    private static volatile boolean running = false;
    private static volatile String activeModeStatic = PedometerPrefs.MODE_HARDWARE;
    private static volatile String activeSensorNameStatic = "";
    private static volatile StepAccumulator.Snapshot latestSnapshotStatic;
    private static volatile ServiceEventListener eventListener;
    private static volatile StepAccumulator.StepDeltaObserver stepDeltaObserverStatic;

    public static boolean isRunning() {
        return running;
    }

    public static String getActiveMode() {
        return activeModeStatic;
    }

    public static String getActiveSensorName() {
        return activeSensorNameStatic;
    }

    public static StepAccumulator.Snapshot getLatestSnapshot() {
        return latestSnapshotStatic;
    }

    public static void setEventListener(ServiceEventListener listener) {
        eventListener = listener;
    }

    public static void setStepDeltaObserver(StepAccumulator.StepDeltaObserver observer) {
        stepDeltaObserverStatic = observer;
    }

    /** Computes progressive sensor sleep interval per SPEC §3.2.5. */
    static long computeSleepIntervalMs(int sleepCount, int sleepMaxIntervalSec) {
        if (sleepCount < 11) {
            return 5_000L;
        }
        if (sleepCount <= 30) {
            return 10_000L;
        }
        return PedometerPrefs.normalizeSleepMaxIntervalSec(sleepMaxIntervalSec) * 1_000L;
    }

    private PedometerPrefs prefs;
    private PedometerDbHelper db;
    private SensorManager sensorManager;
    private StepAccumulator accumulator;

    private HandlerThread sensorThread;
    private Handler sensorHandler;

    private boolean foregroundStarted = false;
    private boolean receiversRegistered = false;
    private boolean sensorRegistered = false;

    private String activeMode;
    private Sensor activeSensor;
    private int activeSensorType = -1;

    // Hardware engine (ZERO CPU WakeLock)
    private final HardwareStepProcessor hardwareProcessor = new HardwareStepProcessor();

    // Software engines + adaptive sleep state
    private AccelerometerDspFrontEnd dspFrontEnd;
    private StandardStepEngine standardEngine;
    private EnergySavingStepEngine energySavingEngine;
    private PowerManager.WakeLock softwareWakeLock;

    private SoftwarePowerState softwarePowerState = SoftwarePowerState.HIGH_RATE_50HZ;
    private long lowRateQuietStartMs = 0L;
    private int sleepCount = 0;
    private long sleepStartWallTimeMs = 0L;
    private long sleepEndWallTimeMs = 0L;
    private long lastSleepDurationMs = 0L;

    // Software sensor health watchdog state (SPEC §3.2.6)
    private int startupSampleCount = 0;
    private long totalSoftwareSamples = 0L;
    private int screenOffRetries = 0;
    private long screenOffSnapshotSamples = 0L;

    // Notification throttle
    private long lastNotificationUpdateMs = 0L;

    private final Runnable startupWatchdogRunnable = new Runnable() {
        @Override
        public void run() {
            if (!isSoftwareListeningActive()) {
                return;
            }
            if (startupSampleCount < STARTUP_MIN_SAMPLES) {
                prefs.setSensorWarning(SENSOR_WARNING_MESSAGE);
                ServiceEventListener listener = eventListener;
                if (listener != null) {
                    listener.onSensorHealthWarning(SENSOR_WARNING_MESSAGE);
                }
            } else if (!prefs.getSensorWarning().isEmpty()) {
                prefs.setSensorWarning("");
                ServiceEventListener listener = eventListener;
                if (listener != null) {
                    listener.onSensorHealthWarning("");
                }
            }
        }
    };

    private final Runnable screenOffWatchdogRunnable = new Runnable() {
        @Override
        public void run() {
            if (!isSoftwareListeningActive()) {
                return;
            }
            if (totalSoftwareSamples > screenOffSnapshotSamples) {
                // Samples are flowing normally after screen-off
                screenOffRetries = 0;
                return;
            }
            if (screenOffRetries < SCREEN_OFF_MAX_RETRIES) {
                screenOffRetries++;
                reRegisterAccelerometerForCurrentState();
                screenOffSnapshotSamples = totalSoftwareSamples;
                sensorHandler.postDelayed(this, SCREEN_OFF_CHECK_DELAY_MS);
            }
        }
    };

    private final BroadcastReceiver systemReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (intent == null || intent.getAction() == null || sensorHandler == null) {
                return;
            }
            String action = intent.getAction();
            if (Intent.ACTION_TIME_CHANGED.equals(action) || Intent.ACTION_TIMEZONE_CHANGED.equals(action)) {
                sensorHandler.post(() -> {
                    if (accumulator != null) {
                        accumulator.addSteps(0, 0L, System.currentTimeMillis());
                    }
                    PedometerAlarmScheduler.scheduleHourlyRollover(StepTrackingService.this);
                    PedometerAlarmScheduler.scheduleAutoAlarms(StepTrackingService.this);
                    updateNotification(true);
                });
            } else if (Intent.ACTION_SCREEN_ON.equals(action)) {
                sensorHandler.post(() -> {
                    if (isSoftwareMode(activeMode) && softwarePowerState == SoftwarePowerState.SLEEPING) {
                        wakeFromSleepProbe();
                    }
                });
            } else if (Intent.ACTION_SCREEN_OFF.equals(action)) {
                sensorHandler.post(() -> {
                    if (isSoftwareListeningActive()) {
                        sensorHandler.removeCallbacks(screenOffWatchdogRunnable);
                        screenOffRetries = 0;
                        screenOffSnapshotSamples = totalSoftwareSamples;
                        sensorHandler.postDelayed(screenOffWatchdogRunnable, SCREEN_OFF_CHECK_DELAY_MS);
                    }
                });
            }
        }
    };

    private final SensorEventListener sensorEventListener = new SensorEventListener() {
        @Override
        public void onSensorChanged(SensorEvent event) {
            if (event == null || event.values == null || event.values.length == 0) {
                return;
            }
            int type = event.sensor != null ? event.sensor.getType() : activeSensorType;
            if (type == Sensor.TYPE_STEP_COUNTER) {
                handleHardwareStepCounterEvent(event);
            } else if (type == Sensor.TYPE_STEP_DETECTOR) {
                handleHardwareStepDetectorEvent();
            } else if (type == Sensor.TYPE_ACCELEROMETER) {
                handleSoftwareAccelerometerEvent(event);
            }
        }

        @Override
        public void onAccuracyChanged(Sensor sensor, int accuracy) {
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        prefs = PedometerPrefs.getInstance(this);
        db = PedometerDbHelper.getInstance(this);
        sensorManager = CapabilityDetector.getAttributedSensorManager(this);
        PedometerAlarmScheduler.ensureNotificationChannel(this);

        activeMode = CapabilityDetector.resolveEffectiveMode(this, prefs);
        if (activeMode != null) {
            activeModeStatic = activeMode;
        }

        accumulator = new StepAccumulator(
                createDbStorage(),
                createAccumulatorListener(),
                System.currentTimeMillis()
        );
        accumulator.setStepDeltaObserver((deltaSteps, deltaDurationMs, nowWallMs) -> {
            StepAccumulator.StepDeltaObserver obs = stepDeltaObserverStatic;
            if (obs != null) {
                obs.onRawStepDelta(deltaSteps, deltaDurationMs, nowWallMs);
            }
        });
        latestSnapshotStatic = accumulator.getSnapshot();

        // Android 14+ foregroundServiceType="health" guard inside onCreate() (SPEC §2.2, §6.1)
        if (!startForegroundSafe(buildNotification(latestSnapshotStatic))) {
            stopSelf();
            return;
        }

        sensorThread = new HandlerThread("PedometerSensorThread");
        sensorThread.start();
        sensorHandler = new Handler(sensorThread.getLooper());

        registerSystemReceivers();
        PedometerAlarmScheduler.scheduleHourlyRollover(this);
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = (intent != null && intent.getAction() != null) ? intent.getAction() : ACTION_START;

        if (ACTION_STOP.equals(action)) {
            stopSelf();
            return START_NOT_STICKY;
        }

        if (!foregroundStarted) {
            if (!startForegroundSafe(buildNotification(accumulator != null ? accumulator.getSnapshot() : null))) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }

        // If restarted by START_STICKY with null intent, respect persisted tracking state
        if (intent == null && !prefs.isTracking()) {
            stopSelf();
            return START_NOT_STICKY;
        }

        if (sensorHandler == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_START.equals(action)) {
            running = true;
            sensorHandler.post(() -> {
                configureAndStartActiveSensor(false);
                updateNotification(true);
                notifyTrackingState(true);
            });
        } else if (ACTION_RELOAD_CONFIG.equals(action)) {
            running = true;
            sensorHandler.post(() -> {
                configureAndStartActiveSensor(true);
                updateNotification(true);
                notifyTrackingState(true);
            });
        } else if (ACTION_EDIT_TODAY_RELOAD.equals(action)) {
            sensorHandler.post(() -> {
                if (accumulator != null) {
                    int[] dhm = StepAccumulator.wallMsToDateHourMinute(
                            System.currentTimeMillis(), TimeZone.getDefault()
                    );
                    StepAccumulator.Snapshot snap = accumulator.reloadFromDb(dhm[0], dhm[1], dhm[2]);
                    latestSnapshotStatic = snap;
                    updateNotification(true);
                }
            });
        } else if (ACTION_HOUR_TICK.equals(action)) {
            sensorHandler.post(() -> {
                if (accumulator != null) {
                    accumulator.addSteps(0, 0L, System.currentTimeMillis());
                }
                PedometerAlarmScheduler.scheduleHourlyRollover(StepTrackingService.this);
                updateNotification(true);
            });
        } else if (ACTION_SLEEP_WAKE.equals(action)) {
            sensorHandler.post(() -> {
                if (isSoftwareMode(activeMode) && softwarePowerState == SoftwarePowerState.SLEEPING) {
                    wakeFromSleepProbe();
                }
            });
        }

        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        String endedMode = activeMode != null ? activeMode : activeModeStatic;

        // Flush accumulator and hardware baseline synchronously before teardown
        if (accumulator != null) {
            accumulator.flush();
            latestSnapshotStatic = accumulator.getSnapshot();
        }
        if (PedometerPrefs.MODE_HARDWARE.equals(activeMode) && hardwareProcessor.isInitialized()) {
            prefs.saveHardwareStateSync(
                    hardwareProcessor.getLastRawCount(),
                    hardwareProcessor.getLastEventTimeMs(),
                    true
            );
        }

        if (sensorHandler != null) {
            sensorHandler.removeCallbacksAndMessages(null);
        }

        unregisterActiveSensor();
        unregisterSystemReceivers();

        PedometerAlarmScheduler.cancelHourlyRollover(this);
        PedometerAlarmScheduler.cancelSleepWake(this);

        releaseSoftwareWakeLock();

        if (sensorThread != null) {
            sensorThread.quitSafely();
            sensorThread = null;
            sensorHandler = null;
        }

        activeSensorNameStatic = "";
        if (foregroundStarted) {
            try {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            } catch (Exception ignored) {
            }
            foregroundStarted = false;
        }

        ServiceEventListener listener = eventListener;
        if (listener != null) {
            listener.onTrackingStateChanged(false, endedMode);
        }

        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // -------------------------------------------------------------------------
    // Android 14+ Foreground Service & Notification Management
    // -------------------------------------------------------------------------

    private boolean startForegroundSafe(Notification notification) {
        String effectiveMode = CapabilityDetector.resolveEffectiveMode(this, prefs);
        if (effectiveMode == null || !CapabilityDetector.canStartHealthForegroundService(this, effectiveMode)) {
            Log.w(TAG, "Refusing startForeground: missing health FGS prerequisites for mode=" + effectiveMode);
            foregroundStarted = false;
            running = false;
            return false;
        }
        activeMode = effectiveMode;
        activeModeStatic = effectiveMode;

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                        PedometerAlarmScheduler.NOTIF_ID_TRACKING,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_HEALTH
                );
            } else {
                startForeground(PedometerAlarmScheduler.NOTIF_ID_TRACKING, notification);
            }
            foregroundStarted = true;
            return true;
        } catch (SecurityException | IllegalStateException e) {
            Log.e(TAG, "startForeground failed safely without crash: " + e.getMessage());
            foregroundStarted = false;
            running = false;
            return false;
        }
    }

    private Notification buildNotification(@Nullable StepAccumulator.Snapshot snapshot) {
        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP
        );
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }
        PendingIntent contentIntent = PendingIntent.getActivity(this, 5102, openIntent, piFlags);

        int steps = snapshot != null ? snapshot.todaySteps : 0;
        long durationMs = snapshot != null ? snapshot.todayDurationMs : 0L;
        String summary = formatNotificationSummary(steps, durationMs);

        return new NotificationCompat.Builder(this, PedometerAlarmScheduler.CHANNEL_TRACKING)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setColor(NOTIF_ACCENT_COLOR)
                .setContentTitle("Step tracking active")
                .setContentText(summary)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setContentIntent(contentIntent)
                .build();
    }

    private void updateNotification(boolean force) {
        if (!foregroundStarted) {
            return;
        }
        long now = System.currentTimeMillis();
        if (!force && (now - lastNotificationUpdateMs) < NOTIF_THROTTLE_MS) {
            return;
        }
        lastNotificationUpdateMs = now;
        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            try {
                StepAccumulator.Snapshot snap = accumulator != null ? accumulator.getSnapshot() : latestSnapshotStatic;
                nm.notify(PedometerAlarmScheduler.NOTIF_ID_TRACKING, buildNotification(snap));
            } catch (Exception ignored) {
            }
        }
    }

    static String formatNotificationSummary(int steps, long durationMs) {
        String stepStr = NumberFormat.getIntegerInstance(Locale.getDefault()).format(Math.max(0, steps));
        long totalSec = Math.max(0L, durationMs) / 1_000L;
        long hh = totalSec / 3_600L;
        long mm = (totalSec % 3_600L) / 60L;
        long ss = totalSec % 60L;
        String durStr = String.format(Locale.US, "%02d:%02d:%02d", hh, mm, ss);
        return stepStr + " steps \u2022 " + durStr;
    }

    // -------------------------------------------------------------------------
    // Sensor Mode Configuration & Teardown (runs on sensorHandler)
    // -------------------------------------------------------------------------

    private void configureAndStartActiveSensor(boolean forceReload) {
        String resolvedMode = CapabilityDetector.resolveEffectiveMode(this, prefs);
        if (resolvedMode == null || !CapabilityDetector.canStartHealthForegroundService(this, resolvedMode)) {
            Log.w(TAG, "No usable sensor or missing permission during configuration; stopping service.");
            stopSelf();
            return;
        }

        if (!forceReload && sensorRegistered && resolvedMode.equals(activeMode)) {
            return;
        }

        // Persist hardware state cleanly before switching away from hardware mode
        if (PedometerPrefs.MODE_HARDWARE.equals(activeMode) && hardwareProcessor.isInitialized()) {
            prefs.saveHardwareStateSync(
                    hardwareProcessor.getLastRawCount(),
                    hardwareProcessor.getLastEventTimeMs(),
                    true
            );
        }

        // Flush accumulator before reconfiguring so no buffered steps are lost
        if (accumulator != null) {
            accumulator.flush();
        }

        // Clear any pending software watchdogs and sleep alarms
        sensorHandler.removeCallbacks(startupWatchdogRunnable);
        sensorHandler.removeCallbacks(screenOffWatchdogRunnable);
        PedometerAlarmScheduler.cancelSleepWake(this);
        unregisterActiveSensor();

        activeMode = resolvedMode;
        activeModeStatic = resolvedMode;

        if (PedometerPrefs.MODE_HARDWARE.equals(activeMode)) {
            startHardwareSensorMode();
        } else {
            startSoftwareSensorMode(activeMode);
        }
    }

    /**
     * Hardware Step Sensor mode (SPEC §3.5): ZERO CPU WakeLock held.
     */
    private void startHardwareSensorMode() {
        // Guarantee zero CPU WakeLock in Hardware mode
        releaseSoftwareWakeLock();

        if (sensorManager == null) {
            sensorManager = CapabilityDetector.getAttributedSensorManager(this);
        }
        if (sensorManager == null) {
            stopSelf();
            return;
        }

        boolean preferDetector = prefs.isPreferStepDetector();
        Sensor selected;
        if (preferDetector) {
            selected = sensorManager.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR);
            if (selected == null) {
                selected = sensorManager.getDefaultSensor(Sensor.TYPE_STEP_COUNTER);
            }
        } else {
            selected = sensorManager.getDefaultSensor(Sensor.TYPE_STEP_COUNTER);
            if (selected == null) {
                selected = sensorManager.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR);
            }
        }

        if (selected == null) {
            // Fallback to software accelerometer if available
            if (CapabilityDetector.hasAccelerometer(this)) {
                activeMode = PedometerPrefs.MODE_SOFTWARE_NORMAL;
                activeModeStatic = activeMode;
                startSoftwareSensorMode(activeMode);
            } else {
                stopSelf();
            }
            return;
        }

        activeSensor = selected;
        activeSensorType = selected.getType();
        activeSensorNameStatic = selected.getName() != null ? selected.getName() : "Hardware Step Sensor";

        if (activeSensorType == Sensor.TYPE_STEP_COUNTER) {
            hardwareProcessor.restoreState(
                    prefs.getHardwareCount(),
                    prefs.getHardwareTimeMs(),
                    prefs.isHardwareInitialized()
            );
        } else {
            hardwareProcessor.resetBaseline();
        }

        try {
            sensorRegistered = sensorManager.registerListener(
                    sensorEventListener,
                    selected,
                    SensorManager.SENSOR_DELAY_NORMAL,
                    sensorHandler
            );
        } catch (SecurityException e) {
            Log.w(TAG, "Hardware sensor SecurityException; degrading to software mode: " + e.getMessage());
            sensorRegistered = false;
            if (CapabilityDetector.hasAccelerometer(this)) {
                activeMode = PedometerPrefs.MODE_SOFTWARE_NORMAL;
                activeModeStatic = activeMode;
                startSoftwareSensorMode(activeMode);
            } else {
                stopSelf();
            }
        }
    }

    private void startSoftwareSensorMode(String mode) {
        if (sensorManager == null) {
            sensorManager = CapabilityDetector.getAttributedSensorManager(this);
        }
        Sensor accel = sensorManager != null ? sensorManager.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) : null;
        if (accel == null) {
            stopSelf();
            return;
        }

        activeSensor = accel;
        activeSensorType = Sensor.TYPE_ACCELEROMETER;
        activeSensorNameStatic = accel.getName() != null ? accel.getName() : "Accelerometer";

        boolean isStandard = PedometerPrefs.MODE_SOFTWARE_NORMAL.equals(mode);
        int sensitivity = isStandard ? prefs.getSensitivityNormal() : prefs.getSensitivitySaving();
        boolean sleepCorrection = prefs.isSleepCorrectionEnabled();

        dspFrontEnd = new AccelerometerDspFrontEnd(sensitivity, isStandard);
        sleepCount = 0;
        lowRateQuietStartMs = 0L;
        sleepStartWallTimeMs = 0L;
        sleepEndWallTimeMs = 0L;
        lastSleepDurationMs = 0L;

        if (isStandard) {
            energySavingEngine = null;
            standardEngine = new StandardStepEngine((steps, durationMs) -> {
                if (accumulator != null && (steps > 0 || durationMs > 0L)) {
                    accumulator.addSteps(steps, durationMs, System.currentTimeMillis());
                }
            });
            standardEngine.setSleepCorrectionEnabled(sleepCorrection);
            dspFrontEnd.setLobeListener(standardEngine);
            dspFrontEnd.setResampledTickListener(null);
            softwarePowerState = SoftwarePowerState.HIGH_RATE_50HZ;
        } else {
            standardEngine = null;
            energySavingEngine = new EnergySavingStepEngine(sensitivity, (steps, durationMs) -> {
                if (accumulator != null && (steps > 0 || durationMs > 0L)) {
                    accumulator.addSteps(steps, durationMs, System.currentTimeMillis());
                }
            });
            energySavingEngine.setSleepCorrectionEnabled(sleepCorrection);
            dspFrontEnd.setLobeListener(null);
            dspFrontEnd.setResampledTickListener(energySavingEngine);
            softwarePowerState = SoftwarePowerState.LOW_RATE_5HZ;
        }

        acquireSoftwareWakeLock();
        registerAccelerometerAt(isStandard ? HIGH_RATE_DELAY_US : LOW_RATE_DELAY_US);

        // Start 5-second startup sample health watchdog (SPEC §3.2.6)
        startupSampleCount = 0;
        sensorHandler.removeCallbacks(startupWatchdogRunnable);
        sensorHandler.postDelayed(startupWatchdogRunnable, STARTUP_WATCHDOG_MS);
    }

    private void registerAccelerometerAt(int delayUs) {
        if (sensorManager == null || activeSensor == null) {
            return;
        }
        unregisterActiveSensor();
        try {
            sensorRegistered = sensorManager.registerListener(
                    sensorEventListener,
                    activeSensor,
                    delayUs,
                    sensorHandler
            );
        } catch (SecurityException e) {
            Log.e(TAG, "Accelerometer registration failed: " + e.getMessage());
            sensorRegistered = false;
        }
    }

    private void reRegisterAccelerometerForCurrentState() {
        if (!isSoftwareListeningActive()) {
            return;
        }
        int delayUs = (softwarePowerState == SoftwarePowerState.HIGH_RATE_50HZ
                || (softwarePowerState == SoftwarePowerState.PROBING_1S
                && PedometerPrefs.MODE_SOFTWARE_NORMAL.equals(activeMode)))
                ? HIGH_RATE_DELAY_US
                : LOW_RATE_DELAY_US;
        registerAccelerometerAt(delayUs);
    }

    private void unregisterActiveSensor() {
        if (sensorRegistered && sensorManager != null) {
            try {
                sensorManager.unregisterListener(sensorEventListener);
            } catch (Exception ignored) {
            }
        }
        sensorRegistered = false;
    }

    // -------------------------------------------------------------------------
    // Sensor Event Handling (runs on sensorHandler)
    // -------------------------------------------------------------------------

    private void handleHardwareStepCounterEvent(SensorEvent event) {
        long rawCount = (long) event.values[0];
        long nowMs = System.currentTimeMillis();
        int[] dateAndHour = StepAccumulator.wallMsToDateAndHour(nowMs, TimeZone.getDefault());
        long avgMsPerStep = db.getMonthlyAverageMsPerStep(dateAndHour[0]);

        HardwareStepProcessor.StepResult result =
                hardwareProcessor.onStepCounterEvent(rawCount, nowMs, avgMsPerStep);

        if (result.deltaSteps > 0 || result.durationMs > 0L) {
            accumulator.addSteps(result.deltaSteps, result.durationMs, nowMs);
        }
        if (result.needsPersist || result.shouldCheckpoint) {
            prefs.saveHardwareState(
                    hardwareProcessor.getLastRawCount(),
                    hardwareProcessor.getLastEventTimeMs(),
                    hardwareProcessor.isInitialized()
            );
        }
    }

    private void handleHardwareStepDetectorEvent() {
        long nowMs = System.currentTimeMillis();
        HardwareStepProcessor.StepResult result = hardwareProcessor.onStepDetectorEvent(nowMs);
        if (result.deltaSteps > 0 || result.durationMs > 0L) {
            accumulator.addSteps(result.deltaSteps, result.durationMs, nowMs);
        }
    }

    private void handleSoftwareAccelerometerEvent(SensorEvent event) {
        if (dspFrontEnd == null || softwarePowerState == SoftwarePowerState.SLEEPING) {
            return;
        }

        startupSampleCount++;
        totalSoftwareSamples++;

        double x = event.values[0];
        double y = event.values.length > 1 ? event.values[1] : 0.0;
        double z = event.values.length > 2 ? event.values[2] : 0.0;

        dspFrontEnd.onRawSample(x, y, z, event.timestamp);

        boolean isStandard = PedometerPrefs.MODE_SOFTWARE_NORMAL.equals(activeMode);

        if (softwarePowerState == SoftwarePowerState.PROBING_1S) {
            handleProbingState(isStandard);
            return;
        }

        if (isStandard) {
            if (softwarePowerState == SoftwarePowerState.HIGH_RATE_50HZ) {
                // Downshift 50 Hz -> 5 Hz after > 7,500 ms without shake (SPEC §3.2.5)
                if (dspFrontEnd.isQuietSince(DOWNSHIFT_QUIET_MS)) {
                    softwarePowerState = SoftwarePowerState.LOW_RATE_5HZ;
                    dspFrontEnd.setHighRate(false, true);
                    lowRateQuietStartMs = dspFrontEnd.getCrtTimeMs();
                    registerAccelerometerAt(LOW_RATE_DELAY_US);
                }
            } else if (softwarePowerState == SoftwarePowerState.LOW_RATE_5HZ) {
                if (dspFrontEnd.hasDetectedShakeSinceReset()) {
                    // Shake detected in 5 Hz watch -> upshift immediately to 50 Hz
                    sleepCount = 0;
                    softwarePowerState = SoftwarePowerState.HIGH_RATE_50HZ;
                    dspFrontEnd.setHighRate(true, true);
                    registerAccelerometerAt(HIGH_RATE_DELAY_US);
                } else if (canUseProgressiveSleep()
                        && (dspFrontEnd.getCrtTimeMs() - lowRateQuietStartMs) >= SLEEP_TRIGGER_QUIET_MS) {
                    enterProgressiveSleep();
                }
            }
        } else {
            // Software Energy-Saving (5 Hz) mode
            if (softwarePowerState == SoftwarePowerState.LOW_RATE_5HZ
                    && canUseProgressiveSleep()
                    && energySavingEngine != null
                    && energySavingEngine.isIdle()) {
                enterProgressiveSleep();
            }
        }
    }

    private void handleProbingState(boolean isStandard) {
        if (isStandard) {
            if (dspFrontEnd.hasDetectedShakeSinceReset()) {
                sleepCount = 0;
                softwarePowerState = SoftwarePowerState.HIGH_RATE_50HZ;
                if (standardEngine != null) {
                    standardEngine.notifyWakeFromSleep(0L, lastSleepDurationMs);
                }
                return;
            }
        } else {
            boolean motionDetected = dspFrontEnd.hasDetectedShakeSinceReset()
                    || (energySavingEngine != null
                    && !energySavingEngine.isIdle()
                    && energySavingEngine.getStage() == EnergySavingStepEngine.Stage.CADENCE);
            if (motionDetected) {
                sleepCount = 0;
                softwarePowerState = SoftwarePowerState.LOW_RATE_5HZ;
                if (energySavingEngine != null) {
                    energySavingEngine.notifyWakeFromSleep(0L, lastSleepDurationMs);
                }
                return;
            }
        }

        if (dspFrontEnd.getCrtTimeMs() >= PROBE_DURATION_MS) {
            sleepCount++;
            enterProgressiveSleep();
        }
    }

    private boolean canUseProgressiveSleep() {
        return prefs.isSleepEnabled() && PedometerAlarmScheduler.canScheduleExactAlarms(this);
    }

    private void enterProgressiveSleep() {
        sensorHandler.removeCallbacks(startupWatchdogRunnable);
        sensorHandler.removeCallbacks(screenOffWatchdogRunnable);

        unregisterActiveSensor();
        softwarePowerState = SoftwarePowerState.SLEEPING;
        sleepStartWallTimeMs = System.currentTimeMillis();

        long sleepIntervalMs = computeSleepIntervalMs(sleepCount, prefs.getSleepMaxIntervalSec());
        PedometerAlarmScheduler.scheduleSleepWake(this, sleepIntervalMs);

        // Release CPU WakeLock while sensor is sleeping (SPEC §3.2.5)
        releaseSoftwareWakeLock();
    }

    private void wakeFromSleepProbe() {
        PedometerAlarmScheduler.cancelSleepWake(this);

        sleepEndWallTimeMs = System.currentTimeMillis();
        lastSleepDurationMs = sleepStartWallTimeMs > 0L
                ? Math.max(0L, sleepEndWallTimeMs - sleepStartWallTimeMs)
                : 0L;

        boolean isStandard = PedometerPrefs.MODE_SOFTWARE_NORMAL.equals(activeMode);
        softwarePowerState = SoftwarePowerState.PROBING_1S;

        if (dspFrontEnd != null) {
            dspFrontEnd.resetAll();
            dspFrontEnd.setHighRate(isStandard, true);
        }
        if (standardEngine != null) {
            standardEngine.reset();
        }
        if (energySavingEngine != null) {
            energySavingEngine.reset();
        }

        acquireSoftwareWakeLock();
        registerAccelerometerAt(isStandard ? HIGH_RATE_DELAY_US : LOW_RATE_DELAY_US);
    }

    private boolean isSoftwareMode(String mode) {
        return PedometerPrefs.MODE_SOFTWARE_NORMAL.equals(mode)
                || PedometerPrefs.MODE_SOFTWARE_SAVING.equals(mode);
    }

    private boolean isSoftwareListeningActive() {
        return isSoftwareMode(activeMode) && softwarePowerState != SoftwarePowerState.SLEEPING && sensorRegistered;
    }

    // -------------------------------------------------------------------------
    // WakeLock Management (Software Modes ONLY — NEVER called in Hardware Mode)
    // -------------------------------------------------------------------------

    private void acquireSoftwareWakeLock() {
        if (!isSoftwareMode(activeMode)) {
            return;
        }
        if (softwareWakeLock == null) {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                softwareWakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "Pedometer:SoftwareSensorLock");
                softwareWakeLock.setReferenceCounted(false);
            }
        }
        if (softwareWakeLock != null && !softwareWakeLock.isHeld()) {
            try {
                softwareWakeLock.acquire();
            } catch (Exception ignored) {
            }
        }
    }

    private void releaseSoftwareWakeLock() {
        if (softwareWakeLock != null) {
            try {
                if (softwareWakeLock.isHeld()) {
                    softwareWakeLock.release();
                }
            } catch (Exception ignored) {
            }
        }
    }

    // -------------------------------------------------------------------------
    // Broadcast Receivers & Accumulator Bridges
    // -------------------------------------------------------------------------

    private void registerSystemReceivers() {
        if (receiversRegistered) {
            return;
        }
        IntentFilter filter = new IntentFilter();
        filter.addAction(Intent.ACTION_TIME_CHANGED);
        filter.addAction(Intent.ACTION_TIMEZONE_CHANGED);
        filter.addAction(Intent.ACTION_SCREEN_ON);
        filter.addAction(Intent.ACTION_SCREEN_OFF);
        ContextCompat.registerReceiver(this, systemReceiver, filter, ContextCompat.RECEIVER_NOT_EXPORTED);
        receiversRegistered = true;
    }

    private void unregisterSystemReceivers() {
        if (!receiversRegistered) {
            return;
        }
        try {
            unregisterReceiver(systemReceiver);
        } catch (Exception ignored) {
        }
        receiversRegistered = false;
    }

    private StepAccumulator.Storage createDbStorage() {
        return new StepAccumulator.Storage() {
            @Override
            public void addHourlyDelta(int dateInt, int hour, long deltaSteps, long deltaDurationMs) {
                db.addHourlyDelta(dateInt, hour, deltaSteps, deltaDurationMs);
            }

            @Override
            public void addMinuteDelta(int dateInt, int minuteOfDay, long deltaSteps, long deltaDurationMs) {
                db.addMinuteDelta(dateInt, minuteOfDay, deltaSteps, deltaDurationMs);
            }

            @Override
            public void addHourlyAndMinuteDelta(
                    int dateInt,
                    int hour,
                    long hourlySteps,
                    long hourlyDurationMs,
                    int minuteOfDay,
                    long minuteSteps,
                    long minuteDurationMs
            ) {
                db.addHourlyAndMinuteDelta(
                        dateInt,
                        hour,
                        hourlySteps,
                        hourlyDurationMs,
                        minuteOfDay,
                        minuteSteps,
                        minuteDurationMs
                );
            }

            @Override
            public void ensureDayRows(int dateInt) {
                db.ensureDayRows(dateInt);
            }

            @Override
            public void pruneZeroStepPastDays(int todayDateInt) {
                db.pruneZeroStepPastDays(todayDateInt);
            }

            @Override
            public StepAccumulator.DaySnapshot loadDay(int dateInt) {
                PedometerDbHelper.DayData data = db.getDayHourly(dateInt);
                return new StepAccumulator.DaySnapshot(data.dateInt, data.steps, data.durationMs);
            }
        };
    }

    private StepAccumulator.Listener createAccumulatorListener() {
        return new StepAccumulator.Listener() {
            @Override
            public void onStepUpdate(StepAccumulator.Snapshot snapshot) {
                latestSnapshotStatic = snapshot;
                updateNotification(false);

                ServiceEventListener listener = eventListener;
                if (listener != null) {
                    listener.onStepUpdate(
                            PedometerDbHelper.dateIntToKey(snapshot.todayDateInt),
                            snapshot.activeHour,
                            snapshot.todaySteps,
                            snapshot.todayDurationMs,
                            snapshot.hourlySteps,
                            snapshot.hourlyDurationMs
                    );
                }
            }

            @Override
            public void onDateChanged(int newDateInt) {
                updateNotification(true);
                ServiceEventListener listener = eventListener;
                if (listener != null) {
                    listener.onDateChanged(PedometerDbHelper.dateIntToKey(newDateInt));
                }
            }

            @Override
            public void onCheckpointFlushed(StepAccumulator.Snapshot snapshot) {
                latestSnapshotStatic = snapshot;
                updateNotification(true);
            }
        };
    }

    private void notifyTrackingState(boolean isTracking) {
        ServiceEventListener listener = eventListener;
        if (listener != null) {
            listener.onTrackingStateChanged(isTracking, activeMode != null ? activeMode : activeModeStatic);
        }
    }

    /** Exposed for diagnostic inspection (wall-clock time of last progressive sleep wake). */
    long getSleepEndWallTimeMs() {
        return sleepEndWallTimeMs;
    }
}
