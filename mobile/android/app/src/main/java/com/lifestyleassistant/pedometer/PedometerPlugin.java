package com.lifestyleassistant.pedometer;

import android.Manifest;
import android.app.Activity;
import android.content.ClipData;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;

import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.util.ArrayList;
import java.util.List;
import java.util.TimeZone;

/**
 * Capacitor 7 native plugin bridging the web UI to Android's step-tracking engine,
 * SQLite {@code hourly_steps} store, runtime permissions, system settings intents,
 * FileProvider screenshot sharing, and live native->JS event dispatch
 * (SPEC §2.2–§2.3, §4.2, §5.1–§5.3, §7.1–§7.4).
 */
@CapacitorPlugin(
        name = "Pedometer",
        permissions = {
                @Permission(
                        alias = "activityRecognition",
                        strings = { Manifest.permission.ACTIVITY_RECOGNITION }
                ),
                @Permission(
                        alias = "notifications",
                        strings = { Manifest.permission.POST_NOTIFICATIONS }
                )
        }
)
public class PedometerPlugin extends Plugin {

    private static final String TAG = "PedometerPlugin";

    private static WeakReference<PedometerPlugin> activeInstance = new WeakReference<>(null);

    private static final StepTrackingService.ServiceEventListener SERVICE_EVENT_BRIDGE =
            new StepTrackingService.ServiceEventListener() {
                @Override
                public void onStepUpdate(
                        String dateKey,
                        int hour,
                        int todaySteps,
                        long todayDurationMs,
                        int[] hourlySteps,
                        long[] hourlyDurationMs
                ) {
                    dispatchStepUpdate(dateKey, hour, todaySteps, todayDurationMs, hourlySteps, hourlyDurationMs);
                }

                @Override
                public void onDateChanged(String newDateKey) {
                    dispatchDateChanged(newDateKey);
                }

                @Override
                public void onTrackingStateChanged(boolean isTracking, String mode) {
                    dispatchTrackingState(isTracking, mode);
                }

                @Override
                public void onSensorHealthWarning(String message) {
                    dispatchSensorWarning(message);
                }
            };

    @Override
    public void load() {
        super.load();
        activeInstance = new WeakReference<>(this);
        StepTrackingService.setEventListener(SERVICE_EVENT_BRIDGE);
        PedometerAlarmScheduler.ensureNotificationChannel(getContext());
    }

    @Override
    protected void handleOnDestroy() {
        PedometerPlugin current = activeInstance.get();
        if (current == this) {
            activeInstance = new WeakReference<>(null);
        }
        super.handleOnDestroy();
    }

    // -------------------------------------------------------------------------
    // Live Native -> JS Event Forwarding (called by StepTrackingService)
    // -------------------------------------------------------------------------

    public static void dispatchStepUpdate(
            String dateKey,
            int hour,
            int todaySteps,
            long todayDurationMs,
            int[] hourlySteps,
            long[] hourlyDurationMs
    ) {
        PedometerPlugin plugin = activeInstance.get();
        if (plugin == null) {
            return;
        }
        String mode = StepTrackingService.getActiveMode();
        JSObject payload = new JSObject();
        payload.put("dateKey", dateKey);
        payload.put("hour", hour);
        payload.put("todaySteps", todaySteps);
        payload.put("steps", todaySteps);
        payload.put("todayDurationMs", todayDurationMs);
        payload.put("activeDurationMs", todayDurationMs);
        payload.put("hourlySteps", toJsIntArray(hourlySteps));
        payload.put("hourlyDurationMs", toJsLongArray(hourlyDurationMs));
        payload.put("trackingMode", mode);
        payload.put("pedometerSource", mode);
        plugin.notifyListeners("stepUpdate", payload);
    }

    public static void dispatchDateChanged(String newDateKey) {
        PedometerPlugin plugin = activeInstance.get();
        if (plugin == null) {
            return;
        }
        JSObject payload = new JSObject();
        payload.put("dateKey", newDateKey);
        payload.put("newDateKey", newDateKey);
        payload.put("todayDateKey", newDateKey);
        plugin.notifyListeners("dateChanged", payload);
    }

    public static void dispatchTrackingState(boolean isTracking, String mode) {
        PedometerPlugin plugin = activeInstance.get();
        if (plugin == null) {
            return;
        }
        JSObject payload = new JSObject();
        payload.put("isTracking", isTracking);
        payload.put("serviceRunning", StepTrackingService.isRunning());
        payload.put("trackingMode", mode);
        payload.put("mode", mode);
        payload.put("activeSensorName", StepTrackingService.getActiveSensorName());
        plugin.notifyListeners("trackingStateChanged", payload);
    }

    public static void dispatchSensorWarning(String message) {
        PedometerPlugin plugin = activeInstance.get();
        if (plugin == null) {
            return;
        }
        JSObject payload = new JSObject();
        payload.put("message", (message == null || message.isEmpty()) ? JSONObject.NULL : message);
        plugin.notifyListeners("sensorHealthWarning", payload);
    }

    // -------------------------------------------------------------------------
    // Capabilities & Status
    // -------------------------------------------------------------------------

    @PluginMethod
    public void getCapabilities(PluginCall call) {
        Context ctx = getContext();
        JSObject obj = new JSObject();
        obj.put("hasHardwareStepCounter", CapabilityDetector.hasHardwareStepCounter(ctx));
        obj.put("hasStepDetector", CapabilityDetector.hasHardwareStepDetector(ctx));
        obj.put("hasAccelerometer", CapabilityDetector.hasAccelerometer(ctx));
        obj.put("recommendedMode", CapabilityDetector.getRecommendedMode(ctx));

        JSArray modes = new JSArray();
        for (String mode : CapabilityDetector.getAvailableModes(ctx)) {
            modes.put(mode);
        }
        obj.put("availableModes", modes);
        obj.put("suggestStepDetectorOverride", CapabilityDetector.shouldSuggestStepDetectorOverride());
        obj.put("apiLevel", Build.VERSION.SDK_INT);
        call.resolve(obj);
    }

    @PluginMethod
    public void getStatus(PluginCall call) {
        call.resolve(buildStatusObject(getContext()));
    }

    // -------------------------------------------------------------------------
    // Start / Stop Tracking
    // -------------------------------------------------------------------------

    @PluginMethod
    public void startTracking(PluginCall call) {
        Context ctx = getContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(ctx);

        String requestedMode = prefs.hasTrackingMode()
                ? prefs.getTrackingMode()
                : CapabilityDetector.getRecommendedMode(ctx);

        // Enforce ACTIVITY_RECOGNITION check when hardware mode is selected (SPEC §2.2)
        if (PedometerPrefs.MODE_HARDWARE.equals(requestedMode)
                && CapabilityDetector.hasAnyHardwareStepSensor(ctx)
                && !CapabilityDetector.hasActivityRecognitionPermission(ctx)) {
            JSObject res = buildStatusObject(ctx);
            res.put("started", false);
            res.put("needsPermission", "activityRecognition");
            call.resolve(res);
            return;
        }

        String effectiveMode = CapabilityDetector.resolveEffectiveMode(ctx, prefs);
        if (effectiveMode == null || !CapabilityDetector.canStartHealthForegroundService(ctx, effectiveMode)) {
            JSObject res = buildStatusObject(ctx);
            res.put("started", false);
            res.put("error", "No compatible step sensor or required foreground-service permission.");
            call.resolve(res);
            return;
        }

        prefs.setTracking(true);
        PedometerAlarmScheduler.ensureNotificationChannel(ctx);
        PedometerAlarmScheduler.scheduleAutoAlarms(ctx);
        ServiceWatchdogWorker.enqueue(ctx);

        boolean shouldRecoverHardware = !StepTrackingService.isRunning()
                && PedometerPrefs.MODE_HARDWARE.equals(effectiveMode)
                && prefs.isHardwareInitialized()
                && prefs.getHardwareCount() >= 0L;

        if (shouldRecoverHardware) {
            HardwareRecoveryHelper.recoverMissedStepsAsync(ctx, recoveredSteps -> {
                boolean started = PedometerAlarmScheduler.startTrackingService(ctx, StepTrackingService.ACTION_START);
                if (!started) {
                    prefs.setTracking(false);
                }
                JSObject res = buildStatusObject(ctx);
                res.put("started", started);
                res.put("recoveredSteps", recoveredSteps);
                call.resolve(res);
            });
            return;
        }

        boolean started = PedometerAlarmScheduler.startTrackingService(ctx, StepTrackingService.ACTION_START);
        if (!started) {
            prefs.setTracking(false);
        }
        JSObject res = buildStatusObject(ctx);
        res.put("started", started);
        call.resolve(res);
    }

    @PluginMethod
    public void stopTracking(PluginCall call) {
        Context ctx = getContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(ctx);
        prefs.setTracking(false);
        PedometerAlarmScheduler.startTrackingService(ctx, StepTrackingService.ACTION_STOP);

        JSObject res = buildStatusObject(ctx);
        res.put("isTracking", false);
        res.put("stopped", true);
        call.resolve(res);
    }

    // -------------------------------------------------------------------------
    // Configuration
    // -------------------------------------------------------------------------

    @PluginMethod
    public void getConfig(PluginCall call) {
        PedometerPrefs prefs = PedometerPrefs.getInstance(getContext());
        call.resolve(buildConfigObject(getContext(), prefs));
    }

    @PluginMethod
    public void updateConfig(PluginCall call) {
        Context ctx = getContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(ctx);

        boolean scheduleChanged = false;

        if (call.hasOption("trackingMode")) {
            String mode = call.getString("trackingMode");
            if (mode != null && !mode.isEmpty()) {
                prefs.setTrackingMode(mode);
            }
        }
        if (call.hasOption("sensitivityNormal")) {
            Integer val = call.getInt("sensitivityNormal");
            if (val != null) {
                prefs.setSensitivityNormal(val);
            }
        }
        if (call.hasOption("sensitivitySaving")) {
            Integer val = call.getInt("sensitivitySaving");
            if (val != null) {
                prefs.setSensitivitySaving(val);
            }
        }
        if (call.hasOption("syncSensitivity")) {
            Boolean val = call.getBoolean("syncSensitivity");
            if (val != null) {
                prefs.setSyncSensitivity(val);
            }
        }
        if (call.hasOption("sleepEnabled")) {
            Boolean val = call.getBoolean("sleepEnabled");
            if (val != null) {
                prefs.setSleepEnabled(val);
            }
        }
        if (call.hasOption("sleepMaxIntervalSec")) {
            Integer val = call.getInt("sleepMaxIntervalSec");
            if (val != null) {
                prefs.setSleepMaxIntervalSec(val);
            }
        }
        if (call.hasOption("sleepCorrectionEnabled")) {
            Boolean val = call.getBoolean("sleepCorrectionEnabled");
            if (val != null) {
                prefs.setSleepCorrectionEnabled(val);
            }
        }
        if (call.hasOption("preferStepDetector")) {
            Boolean val = call.getBoolean("preferStepDetector");
            if (val != null) {
                prefs.setPreferStepDetector(val);
            }
        }
        if (call.hasOption("autoStartEnabled")) {
            Boolean val = call.getBoolean("autoStartEnabled");
            if (val != null) {
                prefs.setAutoStartEnabled(val);
                scheduleChanged = true;
            }
        }
        if (call.hasOption("autoStartTime")) {
            String val = call.getString("autoStartTime");
            if (val != null) {
                prefs.setAutoStartTime(val);
                scheduleChanged = true;
            }
        }
        if (call.hasOption("autoStopEnabled")) {
            Boolean val = call.getBoolean("autoStopEnabled");
            if (val != null) {
                prefs.setAutoStopEnabled(val);
                scheduleChanged = true;
            }
        }
        if (call.hasOption("autoStopTime")) {
            String val = call.getString("autoStopTime");
            if (val != null) {
                prefs.setAutoStopTime(val);
                scheduleChanged = true;
            }
        }

        if (scheduleChanged) {
            PedometerAlarmScheduler.scheduleAutoAlarms(ctx);
        }

        if (StepTrackingService.isRunning()) {
            PedometerAlarmScheduler.startTrackingService(ctx, StepTrackingService.ACTION_RELOAD_CONFIG);
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("config", buildConfigObject(ctx, prefs));
        res.put("status", buildStatusObject(ctx));
        call.resolve(res);
    }

    // -------------------------------------------------------------------------
    // Data Access & Edit Methods (Native SQLite hourly_steps)
    // -------------------------------------------------------------------------

    @PluginMethod
    public void getDayData(PluginCall call) {
        String dateKey = call.getString("dateKey");
        if (dateKey == null || dateKey.isEmpty()) {
            call.reject("Missing dateKey");
            return;
        }
        int dateInt;
        try {
            dateInt = PedometerDbHelper.dateKeyToInt(dateKey);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid dateKey: " + dateKey);
            return;
        }

        Context ctx = getContext();
        PedometerPrefs prefs = PedometerPrefs.getInstance(ctx);
        String source = StepTrackingService.isRunning()
                ? StepTrackingService.getActiveMode()
                : prefs.getTrackingMode();

        StepAccumulator.Snapshot liveSnap = StepTrackingService.isRunning()
                ? StepTrackingService.getLatestSnapshot()
                : null;
        if (liveSnap != null && liveSnap.todayDateInt == dateInt) {
            call.resolve(buildDayObject(dateKey, liveSnap.hourlySteps, liveSnap.hourlyDurationMs, source));
            return;
        }

        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        PedometerDbHelper.DayData day = db.getDayHourly(dateInt);
        call.resolve(buildDayObject(dateKey, day.steps, day.durationMs, source));
    }

    @PluginMethod
    public void getAllHistory(PluginCall call) {
        Context ctx = getContext();
        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        PedometerPrefs prefs = PedometerPrefs.getInstance(ctx);

        // Run sanity sweep on demand before returning history (SPEC §4.2)
        db.runSanitySweep();

        int todayInt = getTodayDateInt();
        StepAccumulator.Snapshot liveSnap = StepTrackingService.isRunning()
                ? StepTrackingService.getLatestSnapshot()
                : null;
        String source = StepTrackingService.isRunning()
                ? StepTrackingService.getActiveMode()
                : prefs.getTrackingMode();

        List<PedometerDbHelper.DayData> allDays = db.getAllDays();
        JSArray daysArr = new JSArray();
        boolean includedToday = false;

        for (PedometerDbHelper.DayData day : allDays) {
            String dk = PedometerDbHelper.dateIntToKey(day.dateInt);
            if (liveSnap != null && day.dateInt == liveSnap.todayDateInt) {
                daysArr.put(buildDayObject(dk, liveSnap.hourlySteps, liveSnap.hourlyDurationMs, source));
                includedToday = true;
            } else {
                daysArr.put(buildDayObject(dk, day.steps, day.durationMs, source));
                if (day.dateInt == todayInt) {
                    includedToday = true;
                }
            }
        }

        if (!includedToday && liveSnap != null && liveSnap.todayDateInt == todayInt) {
            String dk = PedometerDbHelper.dateIntToKey(todayInt);
            daysArr.put(buildDayObject(dk, liveSnap.hourlySteps, liveSnap.hourlyDurationMs, source));
        }

        JSObject res = new JSObject();
        res.put("days", daysArr);
        call.resolve(res);
    }

    @PluginMethod
    public void replaceDayHourly(PluginCall call) {
        String dateKey = call.getString("dateKey");
        if (dateKey == null || dateKey.isEmpty()) {
            call.reject("Missing dateKey");
            return;
        }
        int dateInt;
        try {
            dateInt = PedometerDbHelper.dateKeyToInt(dateKey);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid dateKey: " + dateKey);
            return;
        }

        int[] steps24 = parseIntArray24(call.getArray("hourlySteps"));
        long[] dur24 = parseLongArray24(call.getArray("hourlyDurationMs"));

        Context ctx = getContext();
        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        int todayInt = getTodayDateInt();

        db.replaceDayHourly(dateInt, steps24, dur24, true, todayInt);

        if (dateInt == todayInt && StepTrackingService.isRunning()) {
            PedometerAlarmScheduler.startTrackingService(ctx, StepTrackingService.ACTION_EDIT_TODAY_RELOAD);
        }

        JSObject res = buildDayObject(dateKey, steps24, dur24, "manual");
        res.put("ok", true);
        call.resolve(res);
    }

    @PluginMethod
    public void importAdditiveHistory(PluginCall call) {
        JSArray daysArray = call.getArray("days");
        if (daysArray == null) {
            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("added", 0);
            call.resolve(res);
            return;
        }

        List<PedometerDbHelper.DayData> parsed = new ArrayList<>();
        int todayInt = getTodayDateInt();
        boolean touchedToday = false;

        for (int i = 0; i < daysArray.length(); i++) {
            JSONObject item = daysArray.optJSONObject(i);
            if (item == null) {
                continue;
            }
            String dk = item.optString("dateKey", "");
            if (dk.isEmpty()) {
                continue;
            }
            try {
                int dateInt = PedometerDbHelper.dateKeyToInt(dk);
                int[] steps24 = parseIntArray24(item.optJSONArray("hourlySteps"));
                long[] dur24 = parseLongArray24(item.optJSONArray("hourlyDurationMs"));
                parsed.add(new PedometerDbHelper.DayData(dateInt, steps24, dur24));
                if (dateInt == todayInt) {
                    touchedToday = true;
                }
            } catch (IllegalArgumentException ignored) {
                // Skip invalid date entries
            }
        }

        Context ctx = getContext();
        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        int added = db.importAdditiveDays(parsed);

        if (touchedToday && added > 0 && StepTrackingService.isRunning()) {
            PedometerAlarmScheduler.startTrackingService(ctx, StepTrackingService.ACTION_EDIT_TODAY_RELOAD);
        }

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("added", added);
        call.resolve(res);
    }

    // -------------------------------------------------------------------------
    // FileProvider Screenshot Share (SPEC §2.3, §7.3)
    // -------------------------------------------------------------------------

    @PluginMethod
    public void shareScreenshot(PluginCall call) {
        String rawBase64 = call.getString("imageBase64");
        if (rawBase64 == null || rawBase64.trim().isEmpty()) {
            call.reject("Missing imageBase64");
            return;
        }
        String text = call.getString("text", "");
        if (text == null) {
            text = "";
        }

        String cleanBase64 = rawBase64.trim();
        int commaIdx = cleanBase64.indexOf(',');
        if (cleanBase64.startsWith("data:") && commaIdx >= 0) {
            cleanBase64 = cleanBase64.substring(commaIdx + 1);
        }

        byte[] imageBytes;
        try {
            imageBytes = Base64.decode(cleanBase64, Base64.DEFAULT);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid base64 image data: " + e.getMessage());
            return;
        }

        if (imageBytes == null || imageBytes.length == 0) {
            call.reject("Decoded image is empty");
            return;
        }

        Context ctx = getContext();
        File imageDir = new File(ctx.getCacheDir(), "image");
        if (!imageDir.exists() && !imageDir.mkdirs()) {
            call.reject("Failed to create share cache directory");
            return;
        }

        File shareFile = new File(imageDir, "share.jpg");
        try (FileOutputStream fos = new FileOutputStream(shareFile)) {
            fos.write(imageBytes);
            fos.flush();
        } catch (IOException e) {
            call.reject("Failed to write share image: " + e.getMessage());
            return;
        }

        try {
            Uri contentUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    shareFile
            );

            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType("image/jpeg");
            sendIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
            if (!text.isEmpty()) {
                sendIntent.putExtra(Intent.EXTRA_TEXT, text);
            }
            sendIntent.setClipData(ClipData.newRawUri("Pedometer Summary", contentUri));
            sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(sendIntent, "Share Pedometer Summary");
            Activity activity = getActivity();
            if (activity != null) {
                activity.startActivity(chooser);
            } else {
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(chooser);
            }

            JSObject res = new JSObject();
            res.put("ok", true);
            call.resolve(res);
        } catch (Exception e) {
            Log.e(TAG, "shareScreenshot failed: " + e.getMessage(), e);
            call.reject("Failed to launch share sheet: " + e.getMessage());
        }
    }

    // -------------------------------------------------------------------------
    // Permissions & System Settings Intents
    // -------------------------------------------------------------------------

    @PluginMethod
    public void getPermissionsStatus(PluginCall call) {
        call.resolve(buildPermissionsStatusObject(getContext()));
    }

    @PluginMethod
    public void requestActivityRecognition(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q
                || CapabilityDetector.hasActivityRecognitionPermission(ctx)) {
            JSObject res = buildPermissionsStatusObject(ctx);
            res.put("status", "granted");
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("activityRecognition", call, "activityRecognitionPermissionCallback");
    }

    @PermissionCallback
    private void activityRecognitionPermissionCallback(PluginCall call) {
        Context ctx = getContext();
        JSObject res = buildPermissionsStatusObject(ctx);
        res.put("status", res.getString("activityRecognition"));
        call.resolve(res);
    }

    @PluginMethod
    public void requestNotifications(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) {
                openAppNotificationSettings(ctx);
            }
            JSObject res = buildPermissionsStatusObject(ctx);
            res.put("status", res.getString("notifications"));
            call.resolve(res);
            return;
        }

        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            JSObject res = buildPermissionsStatusObject(ctx);
            res.put("status", "granted");
            call.resolve(res);
            return;
        }

        requestPermissionForAlias("notifications", call, "notificationsPermissionCallback");
    }

    @PermissionCallback
    private void notificationsPermissionCallback(PluginCall call) {
        Context ctx = getContext();
        JSObject res = buildPermissionsStatusObject(ctx);
        res.put("status", res.getString("notifications"));
        call.resolve(res);
    }

    @PluginMethod
    public void openExactAlarmSettings(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            Intent intent = new Intent(
                    Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM,
                    Uri.parse("package:" + ctx.getPackageName())
            );
            startSettingsIntent(ctx, intent, new Intent(
                    Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                    Uri.parse("package:" + ctx.getPackageName())
            ));
        }
        boolean allowed = PedometerAlarmScheduler.canScheduleExactAlarms(ctx);
        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("exactAlarmsGranted", allowed);
        res.put("canScheduleExactAlarms", allowed);
        call.resolve(res);
    }

    @PluginMethod
    public void openBatteryOptimizationSettings(PluginCall call) {
        Context ctx = getContext();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            Intent primary = new Intent(
                    Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                    Uri.parse("package:" + ctx.getPackageName())
            );
            Intent fallback = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
            startSettingsIntent(ctx, primary, fallback);
        }
        boolean ignored = PedometerAlarmScheduler.isBatteryOptimizationIgnored(ctx);
        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("batteryOptimizationIgnored", ignored);
        res.put("ignoringBatteryOptimizations", ignored);
        call.resolve(res);
    }

    @PluginMethod
    public void openAppSettings(PluginCall call) {
        Context ctx = getContext();
        Intent intent = new Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + ctx.getPackageName())
        );
        startSettingsIntent(ctx, intent, null);
        JSObject res = new JSObject();
        res.put("ok", true);
        call.resolve(res);
    }

    // -------------------------------------------------------------------------
    // Builders & Helpers
    // -------------------------------------------------------------------------

    private JSObject buildStatusObject(Context ctx) {
        PedometerPrefs prefs = PedometerPrefs.getInstance(ctx);
        boolean serviceRunning = StepTrackingService.isRunning();
        boolean isTracking = prefs.isTracking();

        String trackingMode = serviceRunning
                ? StepTrackingService.getActiveMode()
                : (prefs.hasTrackingMode() ? prefs.getTrackingMode() : CapabilityDetector.getRecommendedMode(ctx));

        String activeSensorName = serviceRunning ? StepTrackingService.getActiveSensorName() : "";
        if (activeSensorName == null || activeSensorName.isEmpty()) {
            activeSensorName = standbySensorName(trackingMode, prefs.isPreferStepDetector());
        }

        int todayInt = getTodayDateInt();
        String todayDateKey = PedometerDbHelper.dateIntToKey(todayInt);
        long todaySteps;
        long todayDurationMs;

        StepAccumulator.Snapshot liveSnap = serviceRunning ? StepTrackingService.getLatestSnapshot() : null;
        if (liveSnap != null && liveSnap.todayDateInt == todayInt) {
            todaySteps = liveSnap.todaySteps;
            todayDurationMs = liveSnap.todayDurationMs;
        } else {
            PedometerDbHelper.DayData todayData = PedometerDbHelper.getInstance(ctx).getDayHourly(todayInt);
            todaySteps = todayData.getTotalSteps();
            todayDurationMs = todayData.getTotalDurationMs();
        }

        String warning = prefs.getSensorWarning();

        JSObject obj = new JSObject();
        obj.put("isTracking", isTracking);
        obj.put("serviceRunning", serviceRunning);
        obj.put("trackingMode", trackingMode);
        obj.put("activeSensorName", activeSensorName);
        obj.put("todayDateKey", todayDateKey);
        obj.put("todaySteps", todaySteps);
        obj.put("todayDurationMs", todayDurationMs);
        obj.put("sensorWarning", (warning == null || warning.isEmpty()) ? JSONObject.NULL : warning);
        return obj;
    }

    private JSObject buildConfigObject(Context ctx, PedometerPrefs prefs) {
        String mode = prefs.hasTrackingMode()
                ? prefs.getTrackingMode()
                : CapabilityDetector.getRecommendedMode(ctx);
        JSObject obj = new JSObject();
        obj.put("trackingMode", mode);
        obj.put("isTracking", prefs.isTracking());
        obj.put("sensitivityNormal", prefs.getSensitivityNormal());
        obj.put("sensitivitySaving", prefs.getSensitivitySaving());
        obj.put("syncSensitivity", prefs.isSyncSensitivity());
        obj.put("sleepEnabled", prefs.isSleepEnabled());
        obj.put("sleepMaxIntervalSec", prefs.getSleepMaxIntervalSec());
        obj.put("sleepCorrectionEnabled", prefs.isSleepCorrectionEnabled());
        obj.put("preferStepDetector", prefs.isPreferStepDetector());
        obj.put("autoStartEnabled", prefs.isAutoStartEnabled());
        obj.put("autoStartTime", prefs.getAutoStartTime());
        obj.put("autoStopEnabled", prefs.isAutoStopEnabled());
        obj.put("autoStopTime", prefs.getAutoStopTime());
        return obj;
    }

    private JSObject buildPermissionsStatusObject(Context ctx) {
        boolean arGranted = CapabilityDetector.hasActivityRecognitionPermission(ctx);
        String arState;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || arGranted) {
            arState = "granted";
        } else {
            PermissionState ps = getPermissionState("activityRecognition");
            arState = mapPermissionState(ps, false);
        }

        boolean notifGranted;
        String notifState;
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) {
            notifGranted = NotificationManagerCompat.from(ctx).areNotificationsEnabled();
            notifState = notifGranted ? "granted" : "denied";
        } else {
            PermissionState ps = getPermissionState("notifications");
            notifGranted = (ps == PermissionState.GRANTED)
                    && NotificationManagerCompat.from(ctx).areNotificationsEnabled();
            notifState = mapPermissionState(ps, notifGranted);
        }

        boolean exactAlarmsGranted = PedometerAlarmScheduler.canScheduleExactAlarms(ctx);
        boolean batteryIgnored = PedometerAlarmScheduler.isBatteryOptimizationIgnored(ctx);

        JSObject obj = new JSObject();
        obj.put("activityRecognitionGranted", arGranted);
        obj.put("notificationsGranted", notifGranted);
        obj.put("exactAlarmsGranted", exactAlarmsGranted);
        obj.put("batteryOptimizationIgnored", batteryIgnored);
        obj.put("apiLevel", Build.VERSION.SDK_INT);

        // Aliases consumed by web UI state
        obj.put("activityRecognition", arState);
        obj.put("notifications", notifState);
        obj.put("canScheduleExactAlarms", exactAlarmsGranted);
        obj.put("ignoringBatteryOptimizations", batteryIgnored);
        return obj;
    }

    private static String mapPermissionState(PermissionState ps, boolean granted) {
        if (granted || ps == PermissionState.GRANTED) {
            return "granted";
        }
        if (ps == PermissionState.DENIED) {
            return "denied";
        }
        return "prompt";
    }

    private static JSObject buildDayObject(String dateKey, int[] steps24, long[] dur24, String source) {
        long totalSteps = 0L;
        long totalDur = 0L;
        for (int i = 0; i < 24; i++) {
            int s = (steps24 != null && i < steps24.length) ? Math.max(0, steps24[i]) : 0;
            long d = (dur24 != null && i < dur24.length) ? Math.max(0L, dur24[i]) : 0L;
            totalSteps += s;
            totalDur += d;
        }
        JSObject obj = new JSObject();
        obj.put("dateKey", dateKey);
        obj.put("steps", totalSteps);
        obj.put("activeDurationMs", totalDur);
        obj.put("hourlySteps", toJsIntArray(steps24));
        obj.put("hourlyDurationMs", toJsLongArray(dur24));
        obj.put("pedometerSource", source != null ? source : PedometerPrefs.MODE_HARDWARE);
        return obj;
    }

    private static JSArray toJsIntArray(int[] arr) {
        JSArray out = new JSArray();
        for (int i = 0; i < 24; i++) {
            int v = (arr != null && i < arr.length) ? Math.max(0, arr[i]) : 0;
            out.put(v);
        }
        return out;
    }

    private static JSArray toJsLongArray(long[] arr) {
        JSArray out = new JSArray();
        for (int i = 0; i < 24; i++) {
            long v = (arr != null && i < arr.length) ? Math.max(0L, arr[i]) : 0L;
            out.put(v);
        }
        return out;
    }

    private static int[] parseIntArray24(JSONArray arr) {
        int[] out = new int[24];
        if (arr == null) {
            return out;
        }
        int len = Math.min(24, arr.length());
        for (int i = 0; i < len; i++) {
            try {
                long raw = arr.getLong(i);
                out[i] = raw <= 0L ? 0 : (raw > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) raw);
            } catch (JSONException ignored) {
                out[i] = 0;
            }
        }
        return out;
    }

    private static long[] parseLongArray24(JSONArray arr) {
        long[] out = new long[24];
        if (arr == null) {
            return out;
        }
        int len = Math.min(24, arr.length());
        for (int i = 0; i < len; i++) {
            try {
                out[i] = Math.max(0L, arr.getLong(i));
            } catch (JSONException ignored) {
                out[i] = 0L;
            }
        }
        return out;
    }

    private static int getTodayDateInt() {
        return StepAccumulator.wallMsToDateAndHour(System.currentTimeMillis(), TimeZone.getDefault())[0];
    }

    private static String standbySensorName(String mode, boolean preferStepDetector) {
        if (PedometerPrefs.MODE_HARDWARE.equals(mode)) {
            return preferStepDetector ? "TYPE_STEP_DETECTOR (Standby)" : "TYPE_STEP_COUNTER (Standby)";
        }
        if (PedometerPrefs.MODE_SOFTWARE_SAVING.equals(mode)) {
            return "TYPE_ACCELEROMETER 5 Hz (Standby)";
        }
        return "TYPE_ACCELEROMETER 50 Hz (Standby)";
    }

    private void openAppNotificationSettings(Context ctx) {
        Intent intent = new Intent();
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent.setAction(Settings.ACTION_APP_NOTIFICATION_SETTINGS);
            intent.putExtra(Settings.EXTRA_APP_PACKAGE, ctx.getPackageName());
        } else {
            intent.setAction(Settings.ACTION_APPLICATION_DETAILS_SETTINGS);
            intent.setData(Uri.parse("package:" + ctx.getPackageName()));
        }
        startSettingsIntent(ctx, intent, null);
    }

    private void startSettingsIntent(Context ctx, Intent primary, Intent fallback) {
        Activity activity = getActivity();
        try {
            if (activity != null) {
                activity.startActivity(primary);
            } else {
                primary.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(primary);
            }
        } catch (Exception e) {
            if (fallback != null) {
                try {
                    if (activity != null) {
                        activity.startActivity(fallback);
                    } else {
                        fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                        ctx.startActivity(fallback);
                    }
                } catch (Exception ignored) {
                    Log.w(TAG, "Fallback settings intent failed: " + ignored.getMessage());
                }
            }
        }
    }
}
