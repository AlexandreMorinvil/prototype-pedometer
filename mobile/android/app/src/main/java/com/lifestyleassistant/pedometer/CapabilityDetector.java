package com.lifestyleassistant.pedometer;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.hardware.Sensor;
import android.hardware.SensorManager;
import android.location.LocationManager;
import android.os.Build;

import androidx.core.content.ContextCompat;

import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Hardware sensor capability detection, OEM compatibility hints, and
 * Android 14+ foreground-service permission checks (SPEC §2.2, §2.3, §3.1).
 */
public final class CapabilityDetector {

    public static final String ATTRIBUTION_TAG = "com.lifestyleassistant.pedometer.step_counter_tag";

    private CapabilityDetector() {
    }

    /**
     * Obtains {@link SensorManager}, attaching the declared data-access attribution tag on API 30+
     * (SPEC §2.3).
     */
    public static SensorManager getAttributedSensorManager(Context context) {
        if (context == null) {
            return null;
        }
        Context sensorContext = context.getApplicationContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            try {
                sensorContext = sensorContext.createAttributionContext(ATTRIBUTION_TAG);
            } catch (Exception ignored) {
                // Fall back to base application context if attribution fails on an OEM ROM
            }
        }
        return (SensorManager) sensorContext.getSystemService(Context.SENSOR_SERVICE);
    }

    /**
     * SPEC §3.1: true iff both FEATURE_SENSOR_STEP_COUNTER and TYPE_STEP_COUNTER sensor exist.
     */
    public static boolean hasHardwareStepCounter(Context context) {
        if (context == null) {
            return false;
        }
        PackageManager pm = context.getPackageManager();
        if (pm == null || !pm.hasSystemFeature(PackageManager.FEATURE_SENSOR_STEP_COUNTER)) {
            return false;
        }
        SensorManager sm = getAttributedSensorManager(context);
        return sm != null && sm.getDefaultSensor(Sensor.TYPE_STEP_COUNTER) != null;
    }

    /**
     * SPEC §3.1: true iff both FEATURE_SENSOR_STEP_DETECTOR and TYPE_STEP_DETECTOR sensor exist.
     */
    public static boolean hasHardwareStepDetector(Context context) {
        if (context == null) {
            return false;
        }
        PackageManager pm = context.getPackageManager();
        if (pm == null || !pm.hasSystemFeature(PackageManager.FEATURE_SENSOR_STEP_DETECTOR)) {
            return false;
        }
        SensorManager sm = getAttributedSensorManager(context);
        return sm != null && sm.getDefaultSensor(Sensor.TYPE_STEP_DETECTOR) != null;
    }

    /** True if either hardware step counter or hardware step detector is available. */
    public static boolean hasAnyHardwareStepSensor(Context context) {
        return hasHardwareStepCounter(context) || hasHardwareStepDetector(context);
    }

    /** True if a 3-axis accelerometer is available for Software modes. */
    public static boolean hasAccelerometer(Context context) {
        if (context == null) {
            return false;
        }
        SensorManager sm = getAttributedSensorManager(context);
        return sm != null && sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER) != null;
    }

    /**
     * Checks runtime ACTIVITY_RECOGNITION permission (required on API 29+ for hardware step sensors).
     */
    public static boolean hasActivityRecognitionPermission(Context context) {
        if (context == null) {
            return false;
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return true;
        }
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACTIVITY_RECOGNITION)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** True if ACCESS_FINE_LOCATION is granted (required for high-precision GPS walk recording). */
    public static boolean hasFineLocationPermission(Context context) {
        if (context == null) {
            return false;
        }
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_FINE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** True if ACCESS_COARSE_LOCATION is granted. */
    public static boolean hasCoarseLocationPermission(Context context) {
        if (context == null) {
            return false;
        }
        return ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_COARSE_LOCATION)
                == PackageManager.PERMISSION_GRANTED;
    }

    /** True if either fine or coarse location permission is granted (minimum for location FGS). */
    public static boolean hasAnyLocationPermission(Context context) {
        return hasFineLocationPermission(context) || hasCoarseLocationPermission(context);
    }

    /** True if the device GPS location provider is currently enabled in Android settings. */
    public static boolean isGpsProviderEnabled(Context context) {
        if (context == null) {
            return false;
        }
        try {
            LocationManager lm = (LocationManager) context.getApplicationContext()
                    .getSystemService(Context.LOCATION_SERVICE);
            return lm != null && lm.isProviderEnabled(LocationManager.GPS_PROVIDER);
        } catch (Exception ignored) {
            return false;
        }
    }

    /**
     * Checks whether the app holds the prerequisites required to call
     * {@code startForeground(..., FOREGROUND_SERVICE_TYPE_HEALTH)} on Android 14+ without throwing
     * {@link SecurityException} (SPEC §2.2, §6.1).
     */
    public static boolean canStartHealthForegroundService(Context context, String effectiveMode) {
        if (context == null || effectiveMode == null) {
            return false;
        }
        if (PedometerPrefs.MODE_HARDWARE.equals(effectiveMode)) {
            return hasAnyHardwareStepSensor(context) && hasActivityRecognitionPermission(context);
        }
        if (PedometerPrefs.MODE_SOFTWARE_NORMAL.equals(effectiveMode)
                || PedometerPrefs.MODE_SOFTWARE_SAVING.equals(effectiveMode)) {
            if (!hasAccelerometer(context)) {
                return false;
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                boolean hasHighSampling = ContextCompat.checkSelfPermission(
                        context, Manifest.permission.HIGH_SAMPLING_RATE_SENSORS
                ) == PackageManager.PERMISSION_GRANTED;
                return hasHighSampling || hasActivityRecognitionPermission(context);
            }
            return true;
        }
        return false;
    }

    /**
     * SPEC §3.1 OEM hint: manufacturers known to stall TYPE_STEP_COUNTER batching under screen-off.
     */
    public static boolean shouldSuggestStepDetectorOverride() {
        return shouldSuggestStepDetectorOverride(Build.MANUFACTURER);
    }

    public static boolean shouldSuggestStepDetectorOverride(String manufacturer) {
        if (manufacturer == null || manufacturer.isEmpty()) {
            return false;
        }
        String normalized = manufacturer.toLowerCase(Locale.US);
        return normalized.contains("realme")
                || normalized.contains("huawei")
                || normalized.contains("xiaomi")
                || normalized.contains("motorola");
    }

    /** Returns the list of tracking modes supported by the current device hardware. */
    public static List<String> getAvailableModes(Context context) {
        List<String> modes = new ArrayList<>();
        if (hasAnyHardwareStepSensor(context)) {
            modes.add(PedometerPrefs.MODE_HARDWARE);
        }
        if (hasAccelerometer(context)) {
            modes.add(PedometerPrefs.MODE_SOFTWARE_NORMAL);
            modes.add(PedometerPrefs.MODE_SOFTWARE_SAVING);
        }
        return modes;
    }

    /** Returns the recommended default tracking mode for this device. */
    public static String getRecommendedMode(Context context) {
        if (hasAnyHardwareStepSensor(context)) {
            return PedometerPrefs.MODE_HARDWARE;
        }
        return PedometerPrefs.MODE_SOFTWARE_NORMAL;
    }

    /**
     * Resolves the effective tracking mode to run right now (SPEC §3.1, §2.2):
     * - Picks {@code "hardware"} iff hardware sensor exists + ACTIVITY_RECOGNITION granted (API 29+)
     *   + user has not explicitly chosen a software mode.
     * - Automatically degrades {@code "hardware"} to {@code "software_normal"} if hardware sensor
     *   is absent or ACTIVITY_RECOGNITION was revoked, provided an accelerometer is available.
     * - Returns {@code null} only if neither usable hardware nor accelerometer sensors are available.
     */
    public static String resolveEffectiveMode(Context context, PedometerPrefs prefs) {
        if (context == null) {
            return null;
        }
        boolean hasHw = hasAnyHardwareStepSensor(context);
        boolean hasArPerm = hasActivityRecognitionPermission(context);
        boolean hasAccel = hasAccelerometer(context);

        String requested;
        if (prefs != null && prefs.hasTrackingMode()) {
            requested = prefs.getTrackingMode();
        } else {
            requested = hasHw ? PedometerPrefs.MODE_HARDWARE : PedometerPrefs.MODE_SOFTWARE_NORMAL;
        }

        if (PedometerPrefs.MODE_HARDWARE.equals(requested)) {
            if (hasHw && hasArPerm) {
                return PedometerPrefs.MODE_HARDWARE;
            }
            return hasAccel ? PedometerPrefs.MODE_SOFTWARE_NORMAL : null;
        }

        if (PedometerPrefs.MODE_SOFTWARE_SAVING.equals(requested)) {
            if (hasAccel) {
                return PedometerPrefs.MODE_SOFTWARE_SAVING;
            }
            return (hasHw && hasArPerm) ? PedometerPrefs.MODE_HARDWARE : null;
        }

        // Default: software_normal
        if (hasAccel) {
            return PedometerPrefs.MODE_SOFTWARE_NORMAL;
        }
        return (hasHw && hasArPerm) ? PedometerPrefs.MODE_HARDWARE : null;
    }
}
