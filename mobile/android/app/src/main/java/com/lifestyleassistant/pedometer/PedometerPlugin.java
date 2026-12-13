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
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TimeZone;
import java.util.TreeMap;
import java.util.UUID;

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
                ),
                @Permission(
                        alias = "location",
                        strings = {
                                Manifest.permission.ACCESS_COARSE_LOCATION,
                                Manifest.permission.ACCESS_FINE_LOCATION
                        }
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

    private static final WalkSessionService.WalkEventListener WALK_EVENT_BRIDGE =
            new WalkSessionService.WalkEventListener() {
                @Override
                public void onWalkUpdate(WalkSessionService.LiveState state) {
                    dispatchWalkUpdate(state);
                }

                @Override
                public void onWalkFinished(
                        PedometerDbHelper.WalkSessionRecord session,
                        List<WalkSessionMath.Point> points,
                        boolean discarded
                ) {
                    dispatchWalkFinished(session, points, discarded);
                }
            };

    @Override
    public void load() {
        super.load();
        activeInstance = new WeakReference<>(this);
        StepTrackingService.setEventListener(SERVICE_EVENT_BRIDGE);
        WalkSessionService.setEventListener(WALK_EVENT_BRIDGE);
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

    public static void dispatchWalkUpdate(WalkSessionService.LiveState state) {
        PedometerPlugin plugin = activeInstance.get();
        if (plugin == null || state == null) {
            return;
        }
        plugin.notifyListeners("walkUpdate", buildLiveWalkObject(state));
    }

    public static void dispatchWalkFinished(
            PedometerDbHelper.WalkSessionRecord session,
            List<WalkSessionMath.Point> points,
            boolean discarded
    ) {
        PedometerPlugin plugin = activeInstance.get();
        if (plugin == null) {
            return;
        }
        JSObject payload = new JSObject();
        payload.put("discarded", discarded);
        payload.put("session", session != null ? buildWalkSessionObject(session) : JSONObject.NULL);
        if (!discarded && session != null && points != null) {
            payload.put("compactTrack", parseCompactTrackJsArray(session.startedAtMs, points));
        } else {
            payload.put("compactTrack", new JSArray());
        }
        plugin.notifyListeners("walkFinished", payload);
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

    @PluginMethod
    public void requestLocationPermission(PluginCall call) {
        Context ctx = getContext();
        if (CapabilityDetector.hasFineLocationPermission(ctx)) {
            JSObject res = buildPermissionsStatusObject(ctx);
            res.put("status", "granted");
            call.resolve(res);
            return;
        }
        requestPermissionForAlias("location", call, "locationPermissionCallback");
    }

    @PermissionCallback
    private void locationPermissionCallback(PluginCall call) {
        Context ctx = getContext();
        JSObject res = buildPermissionsStatusObject(ctx);
        res.put("status", res.getString("locationFine"));
        call.resolve(res);
    }

    @PluginMethod
    public void openLocationSettings(PluginCall call) {
        Context ctx = getContext();
        Intent primary = new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
        Intent fallback = new Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.parse("package:" + ctx.getPackageName())
        );
        startSettingsIntent(ctx, primary, fallback);
        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("gpsProviderEnabled", CapabilityDetector.isGpsProviderEnabled(ctx));
        call.resolve(res);
    }

    // -------------------------------------------------------------------------
    // Precision 1-Minute Steps (v2 SQLite minute_steps)
    // -------------------------------------------------------------------------

    @PluginMethod
    public void getDayMinuteBuckets(PluginCall call) {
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
        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        List<PedometerDbHelper.MinuteBucket> stored = db.getDayMinuteBuckets(dateInt);

        Map<Integer, long[]> merged = new TreeMap<>();
        for (PedometerDbHelper.MinuteBucket b : stored) {
            merged.put(b.minute, new long[]{b.steps, b.durationMs});
        }

        // Merge any live un-flushed pending minute delta if querying today while service is running
        StepAccumulator.Snapshot liveSnap = StepTrackingService.isRunning()
                ? StepTrackingService.getLatestSnapshot()
                : null;
        if (liveSnap != null && liveSnap.todayDateInt == dateInt && liveSnap.pendingMinuteSteps > 0) {
            int min = liveSnap.activeMinute;
            if (min >= 0 && min <= 1439) {
                long[] acc = merged.get(min);
                if (acc == null) {
                    acc = new long[]{0L, 0L};
                    merged.put(min, acc);
                }
                acc[0] = Math.min(PedometerDbHelper.MAX_MINUTE_STEPS, acc[0] + liveSnap.pendingMinuteSteps);
                acc[1] = Math.min(PedometerDbHelper.MAX_MINUTE_DURATION_MS, acc[1] + liveSnap.pendingMinuteDurationMs);
            }
        }

        JSArray arr = new JSArray();
        for (Map.Entry<Integer, long[]> entry : merged.entrySet()) {
            JSArray tuple = new JSArray();
            tuple.put(entry.getKey());
            tuple.put(entry.getValue()[0]);
            tuple.put(entry.getValue()[1]);
            arr.put(tuple);
        }

        JSObject res = new JSObject();
        res.put("dateKey", dateKey);
        res.put("buckets", arr);
        call.resolve(res);
    }

    @PluginMethod
    public void replaceDayMinuteBuckets(PluginCall call) {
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

        JSArray rawBuckets = call.getArray("buckets");
        List<PedometerDbHelper.MinuteBucket> parsed = new ArrayList<>();
        if (rawBuckets != null) {
            for (int i = 0; i < rawBuckets.length(); i++) {
                JSONArray tuple = rawBuckets.optJSONArray(i);
                if (tuple != null && tuple.length() >= 2) {
                    int min = tuple.optInt(0, -1);
                    int steps = tuple.optInt(1, 0);
                    long durMs = tuple.length() >= 3 ? tuple.optLong(2, 0L) : 0L;
                    if (min >= 0 && min <= 1439 && steps > 0) {
                        parsed.add(new PedometerDbHelper.MinuteBucket(min, steps, Math.max(0L, durMs)));
                    }
                    continue;
                }
                JSONObject obj = rawBuckets.optJSONObject(i);
                if (obj != null) {
                    int min = obj.optInt("minute", obj.optInt("minuteOfDay", -1));
                    int steps = obj.optInt("steps", obj.optInt("stepCount", 0));
                    long durMs = obj.optLong("activeDurationMs", obj.optLong("durationMs", 0L));
                    if (min >= 0 && min <= 1439 && steps > 0) {
                        parsed.add(new PedometerDbHelper.MinuteBucket(min, steps, Math.max(0L, durMs)));
                    }
                }
            }
        }

        PedometerDbHelper db = PedometerDbHelper.getInstance(getContext());
        int count = db.replaceDayMinuteBuckets(dateInt, parsed);

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("dateKey", dateKey);
        res.put("count", count);
        call.resolve(res);
    }

    // -------------------------------------------------------------------------
    // Explicit GPS Walk Sessions (WalkSessionService + SQLite v2)
    // -------------------------------------------------------------------------

    @PluginMethod
    public void startWalkSession(PluginCall call) {
        Context ctx = getContext();
        if (!CapabilityDetector.hasAnyLocationPermission(ctx)) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("started", false);
            res.put("needsPermission", "location");
            res.put("gpsProviderEnabled", CapabilityDetector.isGpsProviderEnabled(ctx));
            call.resolve(res);
            return;
        }

        if (WalkSessionService.isRunning() && WalkSessionService.getLatestState() != null) {
            WalkSessionService.LiveState live = WalkSessionService.getLatestState();
            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("started", true);
            res.put("alreadyRunning", true);
            res.put("sessionId", live.sessionId);
            res.put("startedAtMs", live.startedAtMs);
            res.put("dateKey", PedometerDbHelper.dateIntToKey(live.dateInt));
            res.put("status", live.status);
            call.resolve(res);
            return;
        }

        String title = call.getString("title", "");
        String sessionId = UUID.randomUUID().toString();
        long nowMs = System.currentTimeMillis();
        int dateInt = StepAccumulator.wallMsToDateAndHour(nowMs, TimeZone.getDefault())[0];

        PedometerAlarmScheduler.ensureNotificationChannel(ctx);
        Intent intent = new Intent(ctx, WalkSessionService.class);
        intent.setAction(WalkSessionService.ACTION_START_WALK);
        intent.putExtra(WalkSessionService.EXTRA_SESSION_ID, sessionId);
        if (title != null && !title.trim().isEmpty()) {
            intent.putExtra(WalkSessionService.EXTRA_TITLE, title.trim());
        }

        boolean started = PedometerAlarmScheduler.startWalkSessionService(ctx, intent);
        JSObject res = new JSObject();
        res.put("ok", started);
        res.put("started", started);
        res.put("sessionId", sessionId);
        res.put("startedAtMs", nowMs);
        res.put("dateKey", PedometerDbHelper.dateIntToKey(dateInt));
        res.put("status", started ? PedometerDbHelper.WALK_STATUS_RECORDING : "error");
        res.put("gpsProviderEnabled", CapabilityDetector.isGpsProviderEnabled(ctx));
        call.resolve(res);
    }

    @PluginMethod
    public void pauseWalkSession(PluginCall call) {
        Context ctx = getContext();
        if (!WalkSessionService.isRunning()) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("error", "No active walk session");
            call.resolve(res);
            return;
        }
        Intent intent = new Intent(ctx, WalkSessionService.class);
        intent.setAction(WalkSessionService.ACTION_PAUSE_WALK);
        boolean sent = PedometerAlarmScheduler.startWalkSessionService(ctx, intent);
        JSObject res = new JSObject();
        res.put("ok", sent);
        res.put("status", PedometerDbHelper.WALK_STATUS_PAUSED);
        call.resolve(res);
    }

    @PluginMethod
    public void resumeWalkSession(PluginCall call) {
        Context ctx = getContext();
        if (!CapabilityDetector.hasAnyLocationPermission(ctx)) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("started", false);
            res.put("needsPermission", "location");
            call.resolve(res);
            return;
        }

        String requestedId = call.getString("sessionId");
        PedometerAlarmScheduler.ensureNotificationChannel(ctx);
        Intent intent = new Intent(ctx, WalkSessionService.class);
        intent.setAction(WalkSessionService.ACTION_RESUME_WALK);
        if (requestedId != null && !requestedId.isEmpty()) {
            intent.putExtra(WalkSessionService.EXTRA_SESSION_ID, requestedId);
        }

        boolean sent = PedometerAlarmScheduler.startWalkSessionService(ctx, intent);
        JSObject res = new JSObject();
        res.put("ok", sent);
        res.put("started", sent);
        res.put("status", sent ? PedometerDbHelper.WALK_STATUS_RECORDING : "error");
        call.resolve(res);
    }

    @PluginMethod
    public void stopWalkSession(PluginCall call) {
        Context ctx = getContext();
        boolean discard = Boolean.TRUE.equals(call.getBoolean("discard", false));
        String title = call.getString("title");
        String notes = call.getString("notes");
        String requestedId = call.getString("sessionId");

        if (WalkSessionService.isRunning()) {
            WalkSessionService.setPendingStopCallback((session, points, wasDiscarded) -> {
                JSObject res = new JSObject();
                res.put("ok", true);
                res.put("discarded", wasDiscarded);
                res.put("session", session != null ? buildWalkSessionObject(session) : JSONObject.NULL);
                if (!wasDiscarded && session != null) {
                    res.put("compactTrack", parseCompactTrackJsArray(session.startedAtMs, points));
                } else {
                    res.put("compactTrack", new JSArray());
                }
                call.resolve(res);
            });

            Intent intent = new Intent(ctx, WalkSessionService.class);
            intent.setAction(WalkSessionService.ACTION_STOP_WALK);
            intent.putExtra(WalkSessionService.EXTRA_DISCARD, discard);
            if (title != null) {
                intent.putExtra(WalkSessionService.EXTRA_TITLE, title);
            }
            if (notes != null) {
                intent.putExtra(WalkSessionService.EXTRA_NOTES, notes);
            }
            boolean sent = PedometerAlarmScheduler.startWalkSessionService(ctx, intent);
            if (!sent) {
                WalkSessionService.setPendingStopCallback(null);
                JSObject res = new JSObject();
                res.put("ok", false);
                res.put("error", "Failed to deliver stop command to WalkSessionService");
                call.resolve(res);
            }
            return;
        }

        // Crash-recovery / interrupted session finalization path when service is not running
        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        PedometerDbHelper.WalkSessionRecord target = (requestedId != null && !requestedId.isEmpty())
                ? db.getWalkSession(requestedId)
                : db.getActiveWalkSession();
        if (target == null) {
            JSObject res = new JSObject();
            res.put("ok", false);
            res.put("error", "No active or interrupted walk session found");
            call.resolve(res);
            return;
        }

        WalkSessionService.FinalizedWalk finalized = WalkSessionService.finalizeSessionFromDb(
                ctx,
                target.id,
                discard,
                title,
                notes
        );
        dispatchWalkFinished(finalized.session, finalized.points, finalized.discarded);

        JSObject res = new JSObject();
        res.put("ok", true);
        res.put("discarded", finalized.discarded);
        res.put("session", finalized.session != null ? buildWalkSessionObject(finalized.session) : JSONObject.NULL);
        if (!finalized.discarded && finalized.session != null) {
            res.put("compactTrack", parseCompactTrackJsArray(finalized.session.startedAtMs, finalized.points));
        } else {
            res.put("compactTrack", new JSArray());
        }
        call.resolve(res);
    }

    @PluginMethod
    public void getActiveWalkSession(PluginCall call) {
        Context ctx = getContext();
        WalkSessionService.LiveState live = WalkSessionService.isRunning()
                ? WalkSessionService.getLatestState()
                : null;
        if (live != null) {
            JSObject res = new JSObject();
            res.put("active", true);
            res.put("needsRecovery", false);
            res.put("session", buildLiveWalkObject(live));
            call.resolve(res);
            return;
        }

        PedometerDbHelper db = PedometerDbHelper.getInstance(ctx);
        PedometerDbHelper.WalkSessionRecord recovered = db.getActiveWalkSession();
        if (recovered != null) {
            JSObject res = new JSObject();
            res.put("active", true);
            res.put("needsRecovery", true);
            res.put("session", buildWalkSessionObject(recovered));
            call.resolve(res);
            return;
        }

        JSObject res = new JSObject();
        res.put("active", false);
        res.put("needsRecovery", false);
        res.put("session", JSONObject.NULL);
        call.resolve(res);
    }

    @PluginMethod
    public void getWalkSessions(PluginCall call) {
        String fromKey = call.getString("fromDateKey");
        String toKey = call.getString("toDateKey");
        int startDateInt = 0;
        int endDateInt = 0;
        try {
            if (fromKey != null && !fromKey.isEmpty()) {
                startDateInt = PedometerDbHelper.dateKeyToInt(fromKey);
            }
            if (toKey != null && !toKey.isEmpty()) {
                endDateInt = PedometerDbHelper.dateKeyToInt(toKey);
            }
        } catch (IllegalArgumentException e) {
            call.reject("Invalid dateKey range: " + e.getMessage());
            return;
        }

        PedometerDbHelper db = PedometerDbHelper.getInstance(getContext());
        List<PedometerDbHelper.WalkSessionRecord> records = db.getWalkSessions(startDateInt, endDateInt);
        JSArray arr = new JSArray();
        for (PedometerDbHelper.WalkSessionRecord rec : records) {
            arr.put(buildWalkSessionObject(rec));
        }

        JSObject res = new JSObject();
        res.put("sessions", arr);
        call.resolve(res);
    }

    @PluginMethod
    public void getWalkTrack(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.isEmpty()) {
            call.reject("Missing sessionId");
            return;
        }

        PedometerDbHelper db = PedometerDbHelper.getInstance(getContext());
        PedometerDbHelper.WalkSessionRecord session = db.getWalkSession(sessionId);
        List<PedometerDbHelper.WalkPointRecord> rawPoints = db.getWalkPoints(sessionId);
        List<WalkSessionMath.Point> mathPoints = WalkSessionService.toMathPoints(rawPoints);

        long startedAtMs = session != null
                ? session.startedAtMs
                : (rawPoints.isEmpty() ? 0L : rawPoints.get(0).tsMs);

        JSArray pointsArr = new JSArray();
        for (WalkSessionMath.Point pt : mathPoints) {
            pointsArr.put(buildPointObject(pt));
        }

        JSObject res = new JSObject();
        res.put("sessionId", sessionId);
        res.put("startedAt", formatIsoUtc(startedAtMs));
        res.put("startedAtMs", startedAtMs);
        res.put("pointCount", mathPoints.size());
        res.put("points", pointsArr);
        res.put("compactTrack", parseCompactTrackJsArray(startedAtMs, mathPoints));
        call.resolve(res);
    }

    @PluginMethod
    public void updateWalkMeta(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.isEmpty()) {
            call.reject("Missing sessionId");
            return;
        }
        String title = call.hasOption("title") ? call.getString("title") : null;
        String notes = call.hasOption("notes") ? call.getString("notes") : null;

        PedometerDbHelper db = PedometerDbHelper.getInstance(getContext());
        boolean updated = db.updateWalkMeta(sessionId, title, notes, System.currentTimeMillis());
        PedometerDbHelper.WalkSessionRecord rec = db.getWalkSession(sessionId);

        JSObject res = new JSObject();
        res.put("ok", updated);
        res.put("session", rec != null ? buildWalkSessionObject(rec) : JSONObject.NULL);
        call.resolve(res);
    }

    @PluginMethod
    public void deleteWalkSession(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null || sessionId.isEmpty()) {
            call.reject("Missing sessionId");
            return;
        }
        PedometerDbHelper db = PedometerDbHelper.getInstance(getContext());
        boolean deleted = db.softDeleteWalkSession(sessionId, System.currentTimeMillis());

        JSObject res = new JSObject();
        res.put("ok", deleted);
        res.put("sessionId", sessionId);
        call.resolve(res);
    }

    @PluginMethod
    public void shareGpxFile(PluginCall call) {
        String gpxXml = call.getString("gpxXml");
        if (gpxXml == null || gpxXml.trim().isEmpty()) {
            call.reject("Missing gpxXml");
            return;
        }
        String rawName = call.getString("filename", "walk.gpx");
        String safeName = sanitizeGpxFilename(rawName, call.getString("sessionId", "walk"));

        Context ctx = getContext();
        File gpxDir = new File(ctx.getCacheDir(), "gpx");
        if (!gpxDir.exists() && !gpxDir.mkdirs()) {
            call.reject("Failed to create gpx cache directory");
            return;
        }

        File gpxFile = new File(gpxDir, safeName);
        try (FileOutputStream fos = new FileOutputStream(gpxFile)) {
            fos.write(gpxXml.getBytes(StandardCharsets.UTF_8));
            fos.flush();
        } catch (IOException e) {
            call.reject("Failed to write GPX file: " + e.getMessage());
            return;
        }

        try {
            Uri contentUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    gpxFile
            );
            Intent sendIntent = new Intent(Intent.ACTION_SEND);
            sendIntent.setType("application/gpx+xml");
            sendIntent.putExtra(Intent.EXTRA_STREAM, contentUri);
            sendIntent.putExtra(Intent.EXTRA_SUBJECT, safeName);
            sendIntent.setClipData(ClipData.newRawUri("Walk GPX", contentUri));
            sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

            Intent chooser = Intent.createChooser(sendIntent, "Export Walk GPX");
            Activity activity = getActivity();
            if (activity != null) {
                activity.startActivity(chooser);
            } else {
                chooser.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(chooser);
            }

            JSObject res = new JSObject();
            res.put("ok", true);
            res.put("filename", safeName);
            call.resolve(res);
        } catch (Exception e) {
            Log.e(TAG, "shareGpxFile failed: " + e.getMessage(), e);
            call.reject("Failed to share GPX file: " + e.getMessage());
        }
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

        boolean locationFineGranted = CapabilityDetector.hasFineLocationPermission(ctx);
        boolean locationCoarseGranted = CapabilityDetector.hasCoarseLocationPermission(ctx);
        PermissionState locPs = getPermissionState("location");
        String locationFineState = locationFineGranted
                ? "granted"
                : (locPs == PermissionState.DENIED ? "denied" : "prompt");
        String locationCoarseState = locationCoarseGranted
                ? "granted"
                : (locPs == PermissionState.DENIED ? "denied" : "prompt");
        boolean gpsProviderEnabled = CapabilityDetector.isGpsProviderEnabled(ctx);

        JSObject obj = new JSObject();
        obj.put("activityRecognitionGranted", arGranted);
        obj.put("notificationsGranted", notifGranted);
        obj.put("exactAlarmsGranted", exactAlarmsGranted);
        obj.put("batteryOptimizationIgnored", batteryIgnored);
        obj.put("locationFineGranted", locationFineGranted);
        obj.put("locationCoarseGranted", locationCoarseGranted);
        obj.put("gpsProviderEnabled", gpsProviderEnabled);
        obj.put("apiLevel", Build.VERSION.SDK_INT);

        // Aliases consumed by web UI state
        obj.put("activityRecognition", arState);
        obj.put("notifications", notifState);
        obj.put("locationFine", locationFineState);
        obj.put("locationCoarse", locationCoarseState);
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

    private static JSObject buildLiveWalkObject(WalkSessionService.LiveState state) {
        JSObject obj = new JSObject();
        obj.put("sessionId", state.sessionId);
        obj.put("id", state.sessionId);
        obj.put("dateKey", PedometerDbHelper.dateIntToKey(state.dateInt));
        obj.put("startedAt", formatIsoUtc(state.startedAtMs));
        obj.put("startedAtMs", state.startedAtMs);
        obj.put("status", state.status);
        obj.put("title", state.title);
        obj.put("notes", state.notes);
        obj.put("steps", state.steps);
        obj.put("activeDurationMs", state.activeDurationMs);
        obj.put("pausedDurationMs", state.pausedDurationMs);
        obj.put("gpsDistanceM", state.gpsDistanceM);
        obj.put("stepDistanceM", state.stepDistanceM);
        obj.put("avgSpeedMps", state.avgSpeedMps);
        obj.put("elevationGainM", state.elevationGainM);
        obj.put("latestPoint", state.latestPoint != null ? buildPointObject(state.latestPoint) : JSONObject.NULL);
        obj.put("pointCount", state.pointCount);
        obj.put("gpsSignalState", state.gpsSignalState);
        obj.put("lastAccuracyM", state.lastAccuracyM >= 0f ? state.lastAccuracyM : JSONObject.NULL);
        return obj;
    }

    private static JSObject buildWalkSessionObject(PedometerDbHelper.WalkSessionRecord rec) {
        JSObject meta = new JSObject();
        meta.put("title", rec.title);
        meta.put("notes", rec.notes);
        meta.put("steps", rec.steps);
        meta.put("activeDurationMs", rec.activeDurationMs);
        meta.put("pausedDurationMs", rec.pausedDurationMs);
        meta.put("gpsDistanceM", rec.gpsDistanceM);
        meta.put("stepDistanceM", rec.stepDistanceM);
        meta.put("avgSpeedMps", rec.avgSpeedMps);
        meta.put("elevationGainM", rec.elevationGainM);
        meta.put("bbox", parseJsonObjectOrNull(rec.bboxJson));
        meta.put("polyline", rec.polyline != null ? rec.polyline : "");
        meta.put("splits", parseJsonArrayOrEmpty(rec.splitsJson));
        meta.put("pointCount", rec.pointCount);
        meta.put("source", "android_gps");

        JSObject obj = new JSObject();
        obj.put("id", rec.id);
        obj.put("sessionId", rec.id);
        obj.put("dateKey", PedometerDbHelper.dateIntToKey(rec.dateInt));
        obj.put("startedAt", formatIsoUtc(rec.startedAtMs));
        obj.put("startedAtMs", rec.startedAtMs);
        obj.put("endedAt", rec.endedAtMs != null ? formatIsoUtc(rec.endedAtMs) : JSONObject.NULL);
        obj.put("endedAtMs", rec.endedAtMs != null ? rec.endedAtMs : JSONObject.NULL);
        obj.put("status", rec.status);
        obj.put("updatedAt", formatIsoUtc(rec.updatedAtMs));
        obj.put("updatedAtMs", rec.updatedAtMs);
        obj.put("deletedAt", rec.deletedAtMs != null ? formatIsoUtc(rec.deletedAtMs) : JSONObject.NULL);
        obj.put("meta", meta);
        return obj;
    }

    private static JSObject buildPointObject(WalkSessionMath.Point pt) {
        JSObject obj = new JSObject();
        obj.put("tsMs", pt.tsMs);
        obj.put("lat", pt.lat);
        obj.put("lon", pt.lon);
        obj.put("altM", pt.altM != null ? pt.altM : JSONObject.NULL);
        obj.put("accuracyM", pt.accuracyM);
        obj.put("speedMps", pt.speedMps);
        obj.put("cumSteps", pt.cumSteps);
        if (pt.segmentBreak) {
            obj.put("segmentBreak", true);
        }
        return obj;
    }

    private static JSArray parseCompactTrackJsArray(long startedAtMs, List<WalkSessionMath.Point> points) {
        String json = WalkSessionMath.encodeCompactTrackJson(startedAtMs, points);
        try {
            return new JSArray(json);
        } catch (JSONException ignored) {
            return new JSArray();
        }
    }

    private static Object parseJsonObjectOrNull(String json) {
        if (json == null || json.isEmpty()) {
            return JSONObject.NULL;
        }
        try {
            return new JSObject(json);
        } catch (JSONException ignored) {
            return JSONObject.NULL;
        }
    }

    private static JSArray parseJsonArrayOrEmpty(String json) {
        if (json == null || json.isEmpty()) {
            return new JSArray();
        }
        try {
            return new JSArray(json);
        } catch (JSONException ignored) {
            return new JSArray();
        }
    }

    private static String formatIsoUtc(long epochMs) {
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("UTC"));
        return sdf.format(new Date(epochMs));
    }

    private static String sanitizeGpxFilename(String rawName, String fallbackId) {
        String base = (rawName != null && !rawName.trim().isEmpty()) ? rawName.trim() : ("walk-" + fallbackId + ".gpx");
        // Strip path separators and unsafe characters
        base = base.replaceAll("[^a-zA-Z0-9._-]", "_");
        if (base.isEmpty() || ".".equals(base) || "..".equals(base)) {
            base = "walk.gpx";
        }
        if (!base.toLowerCase(Locale.US).endsWith(".gpx")) {
            base = base + ".gpx";
        }
        return base;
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
