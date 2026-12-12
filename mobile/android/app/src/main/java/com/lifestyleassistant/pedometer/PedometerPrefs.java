package com.lifestyleassistant.pedometer;

import android.content.Context;
import android.content.SharedPreferences;

/**
 * Thread-safe SharedPreferences store for tracking settings and device-local
 * hardware step counter state (SPEC §5.2).
 */
public class PedometerPrefs {

    public static final String PREFS_NAME = "pedometer_prefs";

    public static final String MODE_HARDWARE = "hardware";
    public static final String MODE_SOFTWARE_NORMAL = "software_normal";
    public static final String MODE_SOFTWARE_SAVING = "software_saving";

    public static final String KEY_TRACKING_MODE = "tracking_mode";
    public static final String KEY_IS_TRACKING = "is_tracking";
    public static final String KEY_SENSITIVITY_NORMAL = "sensitivity_normal";
    public static final String KEY_SENSITIVITY_SAVING = "sensitivity_saving";
    public static final String KEY_SYNC_SENSITIVITY = "sync_sensitivity";
    public static final String KEY_SLEEP_ENABLED = "sleep_enabled";
    public static final String KEY_SLEEP_MAX_INTERVAL_SEC = "sleep_max_interval_sec";
    public static final String KEY_SLEEP_CORRECTION_ENABLED = "sleep_correction_enabled";
    public static final String KEY_PREFER_STEP_DETECTOR = "prefer_step_detector";
    public static final String KEY_AUTO_START_ENABLED = "auto_start_enabled";
    public static final String KEY_AUTO_START_TIME = "auto_start_time";
    public static final String KEY_AUTO_STOP_ENABLED = "auto_stop_enabled";
    public static final String KEY_AUTO_STOP_TIME = "auto_stop_time";
    public static final String KEY_HARDWARE_COUNT = "hardware_count";
    public static final String KEY_HARDWARE_TIME_MS = "hardware_time_ms";
    public static final String KEY_HARDWARE_INITIALIZED = "hardware_initialized";
    public static final String KEY_SENSOR_WARNING = "sensor_warning";

    public static final int DEFAULT_SENSITIVITY = 50;
    public static final int DEFAULT_SLEEP_MAX_INTERVAL_SEC = 20;
    public static final String DEFAULT_AUTO_START_TIME = "07:00";
    public static final String DEFAULT_AUTO_STOP_TIME = "22:00";

    private static volatile PedometerPrefs instance;
    private final SharedPreferences prefs;

    public static PedometerPrefs getInstance(Context context) {
        if (instance == null) {
            synchronized (PedometerPrefs.class) {
                if (instance == null) {
                    instance = new PedometerPrefs(context.getApplicationContext());
                }
            }
        }
        return instance;
    }

    public PedometerPrefs(Context context) {
        this.prefs = context.getApplicationContext().getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
    }

    public synchronized boolean hasTrackingMode() {
        return prefs.contains(KEY_TRACKING_MODE);
    }

    public synchronized String getTrackingMode() {
        String mode = prefs.getString(KEY_TRACKING_MODE, MODE_HARDWARE);
        return normalizeTrackingMode(mode);
    }

    public synchronized void setTrackingMode(String mode) {
        prefs.edit().putString(KEY_TRACKING_MODE, normalizeTrackingMode(mode)).apply();
    }

    public synchronized boolean isTracking() {
        return prefs.getBoolean(KEY_IS_TRACKING, false);
    }

    public synchronized void setTracking(boolean tracking) {
        prefs.edit().putBoolean(KEY_IS_TRACKING, tracking).apply();
    }

    public synchronized int getSensitivityNormal() {
        return SensitivityTable.normalizeSensitivity(prefs.getInt(KEY_SENSITIVITY_NORMAL, DEFAULT_SENSITIVITY));
    }

    public synchronized void setSensitivityNormal(int sensitivity) {
        prefs.edit().putInt(KEY_SENSITIVITY_NORMAL, SensitivityTable.normalizeSensitivity(sensitivity)).apply();
    }

    public synchronized int getSensitivitySaving() {
        return SensitivityTable.normalizeSensitivity(prefs.getInt(KEY_SENSITIVITY_SAVING, DEFAULT_SENSITIVITY));
    }

    public synchronized void setSensitivitySaving(int sensitivity) {
        prefs.edit().putInt(KEY_SENSITIVITY_SAVING, SensitivityTable.normalizeSensitivity(sensitivity)).apply();
    }

    public synchronized boolean isSyncSensitivity() {
        return prefs.getBoolean(KEY_SYNC_SENSITIVITY, true);
    }

    public synchronized void setSyncSensitivity(boolean sync) {
        prefs.edit().putBoolean(KEY_SYNC_SENSITIVITY, sync).apply();
    }

    public synchronized boolean isSleepEnabled() {
        return prefs.getBoolean(KEY_SLEEP_ENABLED, false);
    }

    public synchronized void setSleepEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_SLEEP_ENABLED, enabled).apply();
    }

    public synchronized int getSleepMaxIntervalSec() {
        int val = prefs.getInt(KEY_SLEEP_MAX_INTERVAL_SEC, DEFAULT_SLEEP_MAX_INTERVAL_SEC);
        return normalizeSleepMaxIntervalSec(val);
    }

    public synchronized void setSleepMaxIntervalSec(int sec) {
        prefs.edit().putInt(KEY_SLEEP_MAX_INTERVAL_SEC, normalizeSleepMaxIntervalSec(sec)).apply();
    }

    public synchronized boolean isSleepCorrectionEnabled() {
        return prefs.getBoolean(KEY_SLEEP_CORRECTION_ENABLED, true);
    }

    public synchronized void setSleepCorrectionEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_SLEEP_CORRECTION_ENABLED, enabled).apply();
    }

    public synchronized boolean isPreferStepDetector() {
        return prefs.getBoolean(KEY_PREFER_STEP_DETECTOR, false);
    }

    public synchronized void setPreferStepDetector(boolean prefer) {
        prefs.edit().putBoolean(KEY_PREFER_STEP_DETECTOR, prefer).apply();
    }

    public synchronized boolean isAutoStartEnabled() {
        return prefs.getBoolean(KEY_AUTO_START_ENABLED, false);
    }

    public synchronized void setAutoStartEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_AUTO_START_ENABLED, enabled).apply();
    }

    public synchronized String getAutoStartTime() {
        return normalizeTimeString(prefs.getString(KEY_AUTO_START_TIME, DEFAULT_AUTO_START_TIME), DEFAULT_AUTO_START_TIME);
    }

    public synchronized void setAutoStartTime(String hhmm) {
        prefs.edit().putString(KEY_AUTO_START_TIME, normalizeTimeString(hhmm, DEFAULT_AUTO_START_TIME)).apply();
    }

    public synchronized boolean isAutoStopEnabled() {
        return prefs.getBoolean(KEY_AUTO_STOP_ENABLED, false);
    }

    public synchronized void setAutoStopEnabled(boolean enabled) {
        prefs.edit().putBoolean(KEY_AUTO_STOP_ENABLED, enabled).apply();
    }

    public synchronized String getAutoStopTime() {
        return normalizeTimeString(prefs.getString(KEY_AUTO_STOP_TIME, DEFAULT_AUTO_STOP_TIME), DEFAULT_AUTO_STOP_TIME);
    }

    public synchronized void setAutoStopTime(String hhmm) {
        prefs.edit().putString(KEY_AUTO_STOP_TIME, normalizeTimeString(hhmm, DEFAULT_AUTO_STOP_TIME)).apply();
    }

    public synchronized long getHardwareCount() {
        return prefs.getLong(KEY_HARDWARE_COUNT, -1L);
    }

    public synchronized long getHardwareTimeMs() {
        return prefs.getLong(KEY_HARDWARE_TIME_MS, -1L);
    }

    public synchronized boolean isHardwareInitialized() {
        return prefs.getBoolean(KEY_HARDWARE_INITIALIZED, false);
    }

    public synchronized void saveHardwareState(long count, long timeMs, boolean initialized) {
        prefs.edit()
                .putLong(KEY_HARDWARE_COUNT, count)
                .putLong(KEY_HARDWARE_TIME_MS, timeMs)
                .putBoolean(KEY_HARDWARE_INITIALIZED, initialized)
                .apply();
    }

    public synchronized void saveHardwareStateSync(long count, long timeMs, boolean initialized) {
        prefs.edit()
                .putLong(KEY_HARDWARE_COUNT, count)
                .putLong(KEY_HARDWARE_TIME_MS, timeMs)
                .putBoolean(KEY_HARDWARE_INITIALIZED, initialized)
                .commit();
    }

    public synchronized void resetHardwareBaseline() {
        saveHardwareStateSync(-1L, -1L, false);
    }

    public synchronized String getSensorWarning() {
        String w = prefs.getString(KEY_SENSOR_WARNING, "");
        return w == null ? "" : w;
    }

    public synchronized void setSensorWarning(String warning) {
        prefs.edit().putString(KEY_SENSOR_WARNING, warning == null ? "" : warning).apply();
    }

    public static String normalizeTrackingMode(String mode) {
        if (MODE_SOFTWARE_NORMAL.equals(mode) || MODE_SOFTWARE_SAVING.equals(mode) || MODE_HARDWARE.equals(mode)) {
            return mode;
        }
        return MODE_HARDWARE;
    }

    public static int normalizeSleepMaxIntervalSec(int sec) {
        if (sec == 10 || sec == 20 || sec == 30) {
            return sec;
        }
        return DEFAULT_SLEEP_MAX_INTERVAL_SEC;
    }

    public static String normalizeTimeString(String value, String fallback) {
        if (value == null || value.length() != 5 || value.charAt(2) != ':') {
            return fallback;
        }
        try {
            int hh = Integer.parseInt(value.substring(0, 2));
            int mm = Integer.parseInt(value.substring(3, 5));
            if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
                return value;
            }
        } catch (NumberFormatException ignored) {
            // Fall through to default
        }
        return fallback;
    }
}
