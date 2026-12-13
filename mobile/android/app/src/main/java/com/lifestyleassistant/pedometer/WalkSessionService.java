package com.lifestyleassistant.pedometer;

import android.app.Notification;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.app.ServiceCompat;

import java.text.NumberFormat;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;

/**
 * Dedicated opt-in foreground service ({@code foregroundServiceType="location"}) for explicit
 * user-started GPS walk recording using pure AOSP {@link LocationManager} (zero Google Play Services).
 *
 * Correlates filtered GPS coordinates with live step deltas from {@link StepTrackingService}
 * (zero double-counting), persists accepted points incrementally to SQLite for crash safety,
 * and unregisters the GNSS radio completely when paused or stopped.
 */
public class WalkSessionService extends Service {

    private static final String TAG = "WalkSessionService";

    public static final String ACTION_START_WALK = "com.lifestyleassistant.pedometer.ACTION_START_WALK";
    public static final String ACTION_PAUSE_WALK = "com.lifestyleassistant.pedometer.ACTION_PAUSE_WALK";
    public static final String ACTION_RESUME_WALK = "com.lifestyleassistant.pedometer.ACTION_RESUME_WALK";
    public static final String ACTION_STOP_WALK = "com.lifestyleassistant.pedometer.ACTION_STOP_WALK";

    public static final String EXTRA_SESSION_ID = "session_id";
    public static final String EXTRA_TITLE = "title";
    public static final String EXTRA_NOTES = "notes";
    public static final String EXTRA_DISCARD = "discard";

    private static final long GPS_MIN_TIME_MS = 2_000L;
    private static final float GPS_MIN_DISTANCE_M = 2.0f;
    private static final long HEARTBEAT_INTERVAL_MS = 1_000L;
    private static final long DB_CHECKPOINT_INTERVAL_MS = 15_000L;
    private static final int DB_CHECKPOINT_POINT_INTERVAL = 10;
    private static final long NOTIF_THROTTLE_SCREEN_ON_MS = 5_000L;
    private static final long NOTIF_THROTTLE_SCREEN_OFF_MS = 15_000L;
    private static final double DEFAULT_STEP_LENGTH_M = 0.72;
    private static final int NOTIF_ACCENT_COLOR = 0xFF2FAAFF;

    private static final int REQ_OPEN_APP = 5301;
    private static final int REQ_PAUSE_RESUME = 5302;
    private static final int REQ_STOP = 5303;

    /** Immutable snapshot of the live walk session emitted via {@code walkUpdate}. */
    public static final class LiveState {
        public final String sessionId;
        public final int dateInt;
        public final long startedAtMs;
        public final String status;
        public final String title;
        public final String notes;
        public final int steps;
        public final long activeDurationMs;
        public final long pausedDurationMs;
        public final double gpsDistanceM;
        public final double stepDistanceM;
        public final double avgSpeedMps;
        public final double elevationGainM;
        public final WalkSessionMath.Point latestPoint;
        public final int pointCount;
        public final String gpsSignalState;
        public final float lastAccuracyM;

        public LiveState(
                String sessionId,
                int dateInt,
                long startedAtMs,
                String status,
                String title,
                String notes,
                int steps,
                long activeDurationMs,
                long pausedDurationMs,
                double gpsDistanceM,
                double stepDistanceM,
                double avgSpeedMps,
                double elevationGainM,
                WalkSessionMath.Point latestPoint,
                int pointCount,
                String gpsSignalState,
                float lastAccuracyM
        ) {
            this.sessionId = sessionId;
            this.dateInt = dateInt;
            this.startedAtMs = startedAtMs;
            this.status = status;
            this.title = title != null ? title : "";
            this.notes = notes != null ? notes : "";
            this.steps = Math.max(0, steps);
            this.activeDurationMs = Math.max(0L, activeDurationMs);
            this.pausedDurationMs = Math.max(0L, pausedDurationMs);
            this.gpsDistanceM = Math.max(0.0, gpsDistanceM);
            this.stepDistanceM = Math.max(0.0, stepDistanceM);
            this.avgSpeedMps = Math.max(0.0, avgSpeedMps);
            this.elevationGainM = Math.max(0.0, elevationGainM);
            this.latestPoint = latestPoint;
            this.pointCount = Math.max(0, pointCount);
            this.gpsSignalState = gpsSignalState != null ? gpsSignalState : "searching";
            this.lastAccuracyM = lastAccuracyM;
        }
    }

    /** Event listener consumed by {@link PedometerPlugin} for JS event dispatch. */
    public interface WalkEventListener {
        void onWalkUpdate(LiveState state);

        void onWalkFinished(
                @Nullable PedometerDbHelper.WalkSessionRecord session,
                @NonNull List<WalkSessionMath.Point> points,
                boolean discarded
        );
    }

    /** One-shot callback for {@link PedometerPlugin#stopWalkSession}. */
    public interface StopCallback {
        void onStopped(
                @Nullable PedometerDbHelper.WalkSessionRecord session,
                @NonNull List<WalkSessionMath.Point> points,
                boolean discarded
        );
    }

    private static volatile boolean running = false;
    private static volatile LiveState latestStateStatic = null;
    private static volatile WalkEventListener eventListener = null;
    private static volatile StopCallback pendingStopCallback = null;

    public static boolean isRunning() {
        return running;
    }

    @Nullable
    public static LiveState getLatestState() {
        return latestStateStatic;
    }

    public static void setEventListener(@Nullable WalkEventListener listener) {
        eventListener = listener;
    }

    public static void setPendingStopCallback(@Nullable StopCallback callback) {
        pendingStopCallback = callback;
    }

    private PedometerDbHelper db;
    private PedometerPrefs prefs;
    private LocationManager locationManager;

    private HandlerThread locationThread;
    private Handler locationHandler;

    private boolean foregroundStarted = false;
    private boolean gpsRegistered = false;
    private boolean startedPassiveTrackingForWalk = false;
    private CancellationSignal currentLocationCancel;

    // Session state (accessed exclusively on locationHandler thread)
    private String sessionId;
    private int dateInt;
    private long startedAtMs;
    private String status = PedometerDbHelper.WALK_STATUS_RECORDING;
    private String title = "";
    private String notes = "";
    private int walkSteps = 0;
    private long activeDurationMs = 0L;
    private long pausedDurationMs = 0L;
    private long stateSegmentStartElapsedMs = 0L;
    private double gpsDistanceM = 0.0;
    private double stepDistanceM = 0.0;
    private double elevationGainM = 0.0;
    private Double elevationAnchorM = null;
    private int pointSeq = 0;
    private int pointsSinceCheckpoint = 0;
    private long lastCheckpointElapsedMs = 0L;
    private long lastFixElapsedMs = 0L;
    private boolean hasAnyFix = false;
    private float lastAccuracyM = -1f;
    private WalkSessionMath.Point latestPoint = null;
    private long lastNotificationUpdateMs = 0L;

    private final GpsPointFilter pointFilter = new GpsPointFilter();

    private final StepAccumulator.StepDeltaObserver stepDeltaObserver = (deltaSteps, deltaDurationMs, nowWallMs) -> {
        if (deltaSteps <= 0 || locationHandler == null) {
            return;
        }
        locationHandler.post(() -> {
            if (sessionId == null || !PedometerDbHelper.WALK_STATUS_RECORDING.equals(status)) {
                return;
            }
            walkSteps += deltaSteps;
            stepDistanceM = walkSteps * DEFAULT_STEP_LENGTH_M;
        });
    };

    private final LocationListener locationListener = new LocationListener() {
        @Override
        public void onLocationChanged(@NonNull Location location) {
            handleLocationFix(location);
        }

        @Override
        public void onStatusChanged(String provider, int statusCode, Bundle extras) {
        }

        @Override
        public void onProviderEnabled(@NonNull String provider) {
        }

        @Override
        public void onProviderDisabled(@NonNull String provider) {
            if (LocationManager.GPS_PROVIDER.equals(provider)) {
                emitLiveUpdate(false);
            }
        }
    };

    private final Runnable heartbeatRunnable = new Runnable() {
        @Override
        public void run() {
            if (!running || sessionId == null || locationHandler == null) {
                return;
            }
            long nowElapsed = SystemClock.elapsedRealtime();
            if ((nowElapsed - lastCheckpointElapsedMs) >= DB_CHECKPOINT_INTERVAL_MS) {
                checkpointProgressToDb();
            }
            emitLiveUpdate(false);
            updateNotification(false);
            locationHandler.postDelayed(this, HEARTBEAT_INTERVAL_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        db = PedometerDbHelper.getInstance(this);
        prefs = PedometerPrefs.getInstance(this);
        locationManager = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        PedometerAlarmScheduler.ensureNotificationChannel(this);

        if (!startForegroundSafe(buildNotification(latestStateStatic))) {
            stopSelf();
            return;
        }

        locationThread = new HandlerThread("WalkLocationThread");
        locationThread.start();
        locationHandler = new Handler(locationThread.getLooper());
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent == null || intent.getAction() == null) {
            if (sessionId == null) {
                stopSelf();
            }
            return START_NOT_STICKY;
        }

        String action = intent.getAction();
        if (!foregroundStarted) {
            if (!startForegroundSafe(buildNotification(latestStateStatic))) {
                stopSelf();
                return START_NOT_STICKY;
            }
        }
        if (locationHandler == null) {
            stopSelf();
            return START_NOT_STICKY;
        }

        if (ACTION_START_WALK.equals(action)) {
            final String requestedId = intent.getStringExtra(EXTRA_SESSION_ID);
            final String requestedTitle = intent.getStringExtra(EXTRA_TITLE);
            locationHandler.post(() -> handleStartWalk(requestedId, requestedTitle));
        } else if (ACTION_PAUSE_WALK.equals(action)) {
            locationHandler.post(this::handlePauseWalk);
        } else if (ACTION_RESUME_WALK.equals(action)) {
            final String requestedId = intent.getStringExtra(EXTRA_SESSION_ID);
            locationHandler.post(() -> handleResumeWalk(requestedId));
        } else if (ACTION_STOP_WALK.equals(action)) {
            final boolean discard = intent.getBooleanExtra(EXTRA_DISCARD, false);
            final String finalTitle = intent.getStringExtra(EXTRA_TITLE);
            final String finalNotes = intent.getStringExtra(EXTRA_NOTES);
            locationHandler.post(() -> handleStopWalk(discard, finalTitle, finalNotes));
        }

        return START_NOT_STICKY;
    }

    @Override
    public void onDestroy() {
        running = false;
        StepTrackingService.setStepDeltaObserver(null);
        stopLocationUpdates();

        if (locationHandler != null) {
            locationHandler.removeCallbacksAndMessages(null);
        }
        if (locationThread != null) {
            locationThread.quitSafely();
            locationThread = null;
            locationHandler = null;
        }

        restorePassiveTrackingIfNeeded();
        latestStateStatic = null;

        if (foregroundStarted) {
            try {
                ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE);
            } catch (Exception ignored) {
            }
            foregroundStarted = false;
        }
        super.onDestroy();
    }

    @Nullable
    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // -------------------------------------------------------------------------
    // State Machine Handlers (run on locationHandler)
    // -------------------------------------------------------------------------

    private void handleStartWalk(@Nullable String requestedId, @Nullable String requestedTitle) {
        if (sessionId != null && running) {
            // Already recording a walk
            emitLiveUpdate(true);
            return;
        }

        long nowWallMs = System.currentTimeMillis();
        long nowElapsed = SystemClock.elapsedRealtime();

        sessionId = (requestedId != null && !requestedId.isEmpty())
                ? requestedId
                : UUID.randomUUID().toString();
        dateInt = StepAccumulator.wallMsToDateAndHour(nowWallMs, TimeZone.getDefault())[0];
        startedAtMs = nowWallMs;
        status = PedometerDbHelper.WALK_STATUS_RECORDING;
        title = (requestedTitle != null && !requestedTitle.trim().isEmpty())
                ? requestedTitle.trim()
                : defaultWalkTitle(nowWallMs);
        notes = "";
        walkSteps = 0;
        activeDurationMs = 0L;
        pausedDurationMs = 0L;
        stateSegmentStartElapsedMs = nowElapsed;
        gpsDistanceM = 0.0;
        stepDistanceM = 0.0;
        elevationGainM = 0.0;
        elevationAnchorM = null;
        pointSeq = 0;
        pointsSinceCheckpoint = 0;
        lastCheckpointElapsedMs = nowElapsed;
        lastFixElapsedMs = 0L;
        hasAnyFix = false;
        lastAccuracyM = -1f;
        latestPoint = null;
        pointFilter.restoreState(null, 0L, false);

        PedometerDbHelper.WalkSessionRecord initial = new PedometerDbHelper.WalkSessionRecord(
                sessionId,
                dateInt,
                startedAtMs,
                null,
                status,
                title,
                notes,
                0,
                0L,
                0L,
                0.0,
                0.0,
                0.0,
                0.0,
                null,
                null,
                null,
                0,
                nowWallMs,
                null
        );
        db.insertWalkSession(initial);

        running = true;
        ensurePassiveStepCountingActive();
        StepTrackingService.setStepDeltaObserver(stepDeltaObserver);
        startLocationUpdates(true);

        emitLiveUpdate(true);
        updateNotification(true);
        scheduleHeartbeat();
    }

    private void handlePauseWalk() {
        if (sessionId == null || !PedometerDbHelper.WALK_STATUS_RECORDING.equals(status)) {
            return;
        }
        long nowElapsed = SystemClock.elapsedRealtime();
        activeDurationMs += Math.max(0L, nowElapsed - stateSegmentStartElapsedMs);
        stateSegmentStartElapsedMs = nowElapsed;
        status = PedometerDbHelper.WALK_STATUS_PAUSED;

        stopLocationUpdates();
        pointFilter.markPauseBoundary();
        checkpointProgressToDb();
        emitLiveUpdate(true);
        updateNotification(true);
    }

    private void handleResumeWalk(@Nullable String requestedSessionId) {
        if (sessionId == null) {
            // Crash / process-death recovery path: hydrate interrupted session from SQLite
            PedometerDbHelper.WalkSessionRecord recovered = (requestedSessionId != null && !requestedSessionId.isEmpty())
                    ? db.getWalkSession(requestedSessionId)
                    : db.getActiveWalkSession();
            if (recovered == null
                    || (!PedometerDbHelper.WALK_STATUS_RECORDING.equals(recovered.status)
                    && !PedometerDbHelper.WALK_STATUS_PAUSED.equals(recovered.status))) {
                stopSelf();
                return;
            }
            hydrateFromDbRecord(recovered);
        }

        if (PedometerDbHelper.WALK_STATUS_PAUSED.equals(status)) {
            long nowElapsed = SystemClock.elapsedRealtime();
            if (stateSegmentStartElapsedMs > 0L) {
                pausedDurationMs += Math.max(0L, nowElapsed - stateSegmentStartElapsedMs);
            }
            stateSegmentStartElapsedMs = nowElapsed;
            status = PedometerDbHelper.WALK_STATUS_RECORDING;
        } else {
            stateSegmentStartElapsedMs = SystemClock.elapsedRealtime();
            status = PedometerDbHelper.WALK_STATUS_RECORDING;
        }

        running = true;
        ensurePassiveStepCountingActive();
        StepTrackingService.setStepDeltaObserver(stepDeltaObserver);
        pointFilter.markPauseBoundary();
        checkpointProgressToDb();
        startLocationUpdates(latestPoint == null);

        emitLiveUpdate(true);
        updateNotification(true);
        scheduleHeartbeat();
    }

    private void hydrateFromDbRecord(PedometerDbHelper.WalkSessionRecord rec) {
        sessionId = rec.id;
        dateInt = rec.dateInt;
        startedAtMs = rec.startedAtMs;
        status = PedometerDbHelper.WALK_STATUS_PAUSED;
        title = rec.title;
        notes = rec.notes;
        walkSteps = rec.steps;
        activeDurationMs = rec.activeDurationMs;
        pausedDurationMs = rec.pausedDurationMs;
        stateSegmentStartElapsedMs = 0L;
        gpsDistanceM = rec.gpsDistanceM;
        stepDistanceM = rec.stepDistanceM;
        elevationGainM = rec.elevationGainM;

        List<PedometerDbHelper.WalkPointRecord> existingPts = db.getWalkPoints(rec.id);
        pointSeq = existingPts.size();
        if (!existingPts.isEmpty()) {
            PedometerDbHelper.WalkPointRecord last = existingPts.get(existingPts.size() - 1);
            WalkSessionMath.Point mathPt = toMathPoint(last);
            latestPoint = mathPt;
            elevationAnchorM = mathPt.altM;
            pointFilter.restoreState(mathPt, 0L, true);
            hasAnyFix = true;
            lastAccuracyM = last.accuracyM;
        } else {
            latestPoint = null;
            elevationAnchorM = null;
            pointFilter.restoreState(null, 0L, false);
        }
        lastCheckpointElapsedMs = SystemClock.elapsedRealtime();
    }

    private void handleStopWalk(boolean discard, @Nullable String titleOverride, @Nullable String notesOverride) {
        if (locationHandler != null) {
            locationHandler.removeCallbacks(heartbeatRunnable);
        }
        stopLocationUpdates();
        StepTrackingService.setStepDeltaObserver(null);

        if (sessionId == null) {
            deliverStopAndExit(null, new ArrayList<>(), discard);
            return;
        }

        long nowElapsed = SystemClock.elapsedRealtime();
        if (PedometerDbHelper.WALK_STATUS_RECORDING.equals(status)) {
            activeDurationMs += Math.max(0L, nowElapsed - stateSegmentStartElapsedMs);
        } else if (PedometerDbHelper.WALK_STATUS_PAUSED.equals(status) && stateSegmentStartElapsedMs > 0L) {
            pausedDurationMs += Math.max(0L, nowElapsed - stateSegmentStartElapsedMs);
        }
        checkpointProgressToDb();

        String activeId = sessionId;
        sessionId = null;
        running = false;
        latestStateStatic = null;

        FinalizedWalk result = finalizeSessionFromDb(
                this,
                activeId,
                discard,
                titleOverride,
                notesOverride
        );

        deliverStopAndExit(result.session, result.points, discard);
    }

    private void deliverStopAndExit(
            @Nullable PedometerDbHelper.WalkSessionRecord session,
            @NonNull List<WalkSessionMath.Point> points,
            boolean discarded
    ) {
        StopCallback cb = pendingStopCallback;
        pendingStopCallback = null;
        if (cb != null) {
            try {
                cb.onStopped(session, points, discarded);
            } catch (Exception e) {
                Log.w(TAG, "StopCallback failed: " + e.getMessage());
            }
        }

        WalkEventListener listener = eventListener;
        if (listener != null) {
            try {
                listener.onWalkFinished(session, points, discarded);
            } catch (Exception e) {
                Log.w(TAG, "WalkEventListener.onWalkFinished failed: " + e.getMessage());
            }
        }

        stopSelf();
    }

    // -------------------------------------------------------------------------
    // Location Acquisition & Point Filtering (Zero Play Services)
    // -------------------------------------------------------------------------

    private void startLocationUpdates(boolean requestInstantOneShot) {
        if (locationManager == null || !CapabilityDetector.hasAnyLocationPermission(this)) {
            return;
        }
        stopLocationUpdates();

        try {
            if (locationManager.getAllProviders().contains(LocationManager.GPS_PROVIDER)) {
                locationManager.requestLocationUpdates(
                        LocationManager.GPS_PROVIDER,
                        GPS_MIN_TIME_MS,
                        GPS_MIN_DISTANCE_M,
                        locationListener,
                        locationThread.getLooper()
                );
                gpsRegistered = true;
            }
        } catch (SecurityException | IllegalArgumentException e) {
            Log.w(TAG, "GPS_PROVIDER registration failed: " + e.getMessage());
            gpsRegistered = false;
        }

        // On API 31+, optionally request a one-shot FUSED_PROVIDER fix at start for instant map center
        if (requestInstantOneShot && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            try {
                if (locationManager.getAllProviders().contains(LocationManager.FUSED_PROVIDER)) {
                    currentLocationCancel = new CancellationSignal();
                    locationManager.getCurrentLocation(
                            LocationManager.FUSED_PROVIDER,
                            currentLocationCancel,
                            command -> {
                                if (locationHandler != null) {
                                    locationHandler.post(command);
                                }
                            },
                            loc -> {
                                if (loc != null && running && PedometerDbHelper.WALK_STATUS_RECORDING.equals(status)) {
                                    handleLocationFix(loc);
                                }
                            }
                    );
                }
            } catch (SecurityException | IllegalArgumentException e) {
                Log.d(TAG, "One-shot FUSED_PROVIDER unavailable: " + e.getMessage());
            }
        }
    }

    private void stopLocationUpdates() {
        if (currentLocationCancel != null) {
            try {
                currentLocationCancel.cancel();
            } catch (Exception ignored) {
            }
            currentLocationCancel = null;
        }
        if (gpsRegistered && locationManager != null) {
            try {
                locationManager.removeUpdates(locationListener);
            } catch (Exception ignored) {
            }
        }
        gpsRegistered = false;
    }

    private void handleLocationFix(@NonNull Location location) {
        if (!running || sessionId == null || !PedometerDbHelper.WALK_STATUS_RECORDING.equals(status)) {
            return;
        }

        long nowWallMs = System.currentTimeMillis();
        long fixTsMs = location.getTime() > 0L ? location.getTime() : nowWallMs;
        // Guard against wildly skewed emulator/provider timestamps
        if (Math.abs(fixTsMs - nowWallMs) > 600_000L) {
            fixTsMs = nowWallMs;
        }
        long elapsedNanos = Build.VERSION.SDK_INT >= Build.VERSION_CODES.JELLY_BEAN_MR1
                ? location.getElapsedRealtimeNanos()
                : 0L;
        Double altM = location.hasAltitude() ? location.getAltitude() : null;
        float accM = location.hasAccuracy() ? location.getAccuracy() : 20.0f;
        float speedMps = location.hasSpeed() ? location.getSpeed() : 0.0f;

        hasAnyFix = true;
        lastAccuracyM = accM;
        lastFixElapsedMs = SystemClock.elapsedRealtime();

        long currentActiveMs = computeCurrentActiveDurationMs();
        GpsPointFilter.RawFix rawFix = new GpsPointFilter.RawFix(
                fixTsMs,
                elapsedNanos,
                location.getLatitude(),
                location.getLongitude(),
                altM,
                accM,
                speedMps
        );

        GpsPointFilter.FilterResult result = pointFilter.filter(rawFix, walkSteps, currentActiveMs);
        if (!result.accepted || result.point == null) {
            return;
        }

        WalkSessionMath.Point pt = result.point;
        gpsDistanceM += result.segmentDistanceM;
        latestPoint = pt;

        // Track incremental elevation gain with 3 m hysteresis deadband
        if (pt.segmentBreak) {
            elevationAnchorM = pt.altM;
        } else if (pt.altM != null) {
            if (elevationAnchorM == null) {
                elevationAnchorM = pt.altM;
            } else if (pt.altM - elevationAnchorM >= WalkSessionMath.DEFAULT_ELEVATION_DEADBAND_M) {
                elevationGainM += (pt.altM - elevationAnchorM);
                elevationAnchorM = pt.altM;
            } else if (elevationAnchorM - pt.altM >= WalkSessionMath.DEFAULT_ELEVATION_DEADBAND_M) {
                elevationAnchorM = pt.altM;
            }
        }

        // Crash-safe incremental point write to SQLite
        PedometerDbHelper.WalkPointRecord record = new PedometerDbHelper.WalkPointRecord(
                sessionId,
                pointSeq++,
                pt.tsMs,
                (int) Math.round(pt.lat * 1_000_000.0),
                (int) Math.round(pt.lon * 1_000_000.0),
                pt.altM,
                pt.accuracyM,
                pt.speedMps,
                pt.cumSteps,
                pt.segmentBreak
        );
        db.appendWalkPoint(record);

        pointsSinceCheckpoint++;
        if (pointsSinceCheckpoint >= DB_CHECKPOINT_POINT_INTERVAL) {
            checkpointProgressToDb();
        }

        emitLiveUpdate(false);
        updateNotification(false);
    }

    // -------------------------------------------------------------------------
    // Passive Step Service Coordination
    // -------------------------------------------------------------------------

    private void ensurePassiveStepCountingActive() {
        if (StepTrackingService.isRunning()) {
            return;
        }
        String effectiveMode = CapabilityDetector.resolveEffectiveMode(this, prefs);
        if (effectiveMode == null || !CapabilityDetector.canStartHealthForegroundService(this, effectiveMode)) {
            Log.w(TAG, "Cannot auto-start StepTrackingService for walk: missing sensor/permission");
            return;
        }
        boolean wasPassiveEnabled = prefs.isTracking();
        boolean started = PedometerAlarmScheduler.startTrackingService(this, StepTrackingService.ACTION_START);
        if (started && !wasPassiveEnabled) {
            startedPassiveTrackingForWalk = true;
        }
    }

    private void restorePassiveTrackingIfNeeded() {
        if (startedPassiveTrackingForWalk && !prefs.isTracking()) {
            PedometerAlarmScheduler.startTrackingService(this, StepTrackingService.ACTION_STOP);
        }
        startedPassiveTrackingForWalk = false;
    }

    // -------------------------------------------------------------------------
    // DB Checkpointing & Static Finalization (shared with crash recovery)
    // -------------------------------------------------------------------------

    private void checkpointProgressToDb() {
        if (sessionId == null) {
            return;
        }
        long curActive = computeCurrentActiveDurationMs();
        long curPaused = computeCurrentPausedDurationMs();
        double avgSpeed = curActive > 0L ? (gpsDistanceM / (curActive / 1_000.0)) : 0.0;

        db.updateWalkSessionProgress(
                sessionId,
                status,
                walkSteps,
                curActive,
                curPaused,
                gpsDistanceM,
                stepDistanceM,
                avgSpeed,
                Math.round(elevationGainM * 10.0) / 10.0,
                pointSeq,
                System.currentTimeMillis()
        );
        pointsSinceCheckpoint = 0;
        lastCheckpointElapsedMs = SystemClock.elapsedRealtime();
    }

    /** Result bundle returned by {@link #finalizeSessionFromDb}. */
    public static final class FinalizedWalk {
        @Nullable
        public final PedometerDbHelper.WalkSessionRecord session;
        @NonNull
        public final List<WalkSessionMath.Point> points;
        public final boolean discarded;

        public FinalizedWalk(
                @Nullable PedometerDbHelper.WalkSessionRecord session,
                @NonNull List<WalkSessionMath.Point> points,
                boolean discarded
        ) {
            this.session = session;
            this.points = points;
            this.discarded = discarded;
        }
    }

    /**
     * Finalizes (or discards) a walk session directly from SQLite, computing Douglas-Peucker
     * simplified polyline, bounding box, km splits, elevation gain, and exact GPS distance.
     * Can be called either from {@link WalkSessionService} or from {@link PedometerPlugin} when
     * finishing a crash-recovered session.
     */
    public static FinalizedWalk finalizeSessionFromDb(
            Context context,
            String sessionId,
            boolean discard,
            @Nullable String titleOverride,
            @Nullable String notesOverride
    ) {
        PedometerDbHelper dbHelper = PedometerDbHelper.getInstance(context);
        PedometerDbHelper.WalkSessionRecord existing = dbHelper.getWalkSession(sessionId);
        long nowWallMs = System.currentTimeMillis();

        if (existing == null) {
            return new FinalizedWalk(null, new ArrayList<>(), discard);
        }

        if (discard) {
            dbHelper.discardWalkSession(sessionId, nowWallMs);
            return new FinalizedWalk(dbHelper.getWalkSession(sessionId), new ArrayList<>(), true);
        }

        List<PedometerDbHelper.WalkPointRecord> rawPoints = dbHelper.getWalkPoints(sessionId);
        List<WalkSessionMath.Point> mathPoints = toMathPoints(rawPoints);

        double finalGpsDist = mathPoints.size() >= 2
                ? WalkSessionMath.computeTrackDistanceMeters(mathPoints)
                : existing.gpsDistanceM;
        double finalElevGain = WalkSessionMath.computeElevationGainMeters(mathPoints);
        List<WalkSessionMath.Point> simplified = WalkSessionMath.simplifyDouglasPeucker(
                mathPoints, WalkSessionMath.DEFAULT_SIMPLIFY_EPSILON_M
        );
        String polyline = WalkSessionMath.encodePolyline(simplified, WalkSessionMath.DEFAULT_POLYLINE_PRECISION);
        String bboxJson = WalkSessionMath.computeBoundingBoxJson(mathPoints);
        String splitsJson = WalkSessionMath.computeSplitsJson(mathPoints, WalkSessionMath.DEFAULT_SPLIT_METERS);

        long finalActiveMs = existing.activeDurationMs;
        if (finalActiveMs <= 0L && mathPoints.size() >= 2) {
            finalActiveMs = Math.max(0L, mathPoints.get(mathPoints.size() - 1).tsMs - mathPoints.get(0).tsMs);
        }
        double finalAvgSpeed = finalActiveMs > 0L ? (finalGpsDist / (finalActiveMs / 1_000.0)) : 0.0;
        int finalSteps = existing.steps;
        if (!mathPoints.isEmpty()) {
            finalSteps = Math.max(finalSteps, mathPoints.get(mathPoints.size() - 1).cumSteps);
        }
        double finalStepDist = existing.stepDistanceM > 0.0
                ? existing.stepDistanceM
                : (finalSteps * DEFAULT_STEP_LENGTH_M);

        String finalTitle = (titleOverride != null && !titleOverride.trim().isEmpty())
                ? titleOverride.trim()
                : (existing.title.isEmpty() ? defaultWalkTitle(existing.startedAtMs) : existing.title);
        String finalNotes = notesOverride != null ? notesOverride : existing.notes;

        dbHelper.finalizeWalkSession(
                sessionId,
                PedometerDbHelper.WALK_STATUS_COMPLETED,
                nowWallMs,
                finalTitle,
                finalNotes,
                finalSteps,
                finalActiveMs,
                existing.pausedDurationMs,
                Math.round(finalGpsDist * 100.0) / 100.0,
                Math.round(finalStepDist * 100.0) / 100.0,
                Math.round(finalAvgSpeed * 1000.0) / 1000.0,
                finalElevGain,
                bboxJson,
                polyline,
                splitsJson,
                mathPoints.size(),
                nowWallMs
        );

        return new FinalizedWalk(dbHelper.getWalkSession(sessionId), mathPoints, false);
    }

    public static List<WalkSessionMath.Point> toMathPoints(List<PedometerDbHelper.WalkPointRecord> rawPoints) {
        List<WalkSessionMath.Point> out = new ArrayList<>(rawPoints.size());
        for (PedometerDbHelper.WalkPointRecord r : rawPoints) {
            out.add(toMathPoint(r));
        }
        return out;
    }

    public static WalkSessionMath.Point toMathPoint(PedometerDbHelper.WalkPointRecord r) {
        return new WalkSessionMath.Point(
                r.tsMs,
                r.getLat(),
                r.getLon(),
                r.altM,
                r.accuracyM,
                r.speedMps,
                r.cumSteps,
                r.segmentBreak
        );
    }

    // -------------------------------------------------------------------------
    // Live State, Foreground Notification & Helpers
    // -------------------------------------------------------------------------

    private void scheduleHeartbeat() {
        if (locationHandler == null) {
            return;
        }
        locationHandler.removeCallbacks(heartbeatRunnable);
        locationHandler.postDelayed(heartbeatRunnable, HEARTBEAT_INTERVAL_MS);
    }

    private long computeCurrentActiveDurationMs() {
        if (PedometerDbHelper.WALK_STATUS_RECORDING.equals(status) && stateSegmentStartElapsedMs > 0L) {
            return activeDurationMs + Math.max(0L, SystemClock.elapsedRealtime() - stateSegmentStartElapsedMs);
        }
        return activeDurationMs;
    }

    private long computeCurrentPausedDurationMs() {
        if (PedometerDbHelper.WALK_STATUS_PAUSED.equals(status) && stateSegmentStartElapsedMs > 0L) {
            return pausedDurationMs + Math.max(0L, SystemClock.elapsedRealtime() - stateSegmentStartElapsedMs);
        }
        return pausedDurationMs;
    }

    private LiveState buildLiveState() {
        long curActive = computeCurrentActiveDurationMs();
        long curPaused = computeCurrentPausedDurationMs();
        double avgSpeed = curActive > 0L ? (gpsDistanceM / (curActive / 1_000.0)) : 0.0;
        long msSinceFix = hasAnyFix ? Math.max(0L, SystemClock.elapsedRealtime() - lastFixElapsedMs) : Long.MAX_VALUE;
        String signalState = PedometerDbHelper.WALK_STATUS_PAUSED.equals(status)
                ? "paused"
                : GpsPointFilter.classifySignalState(hasAnyFix, lastAccuracyM, msSinceFix);

        return new LiveState(
                sessionId,
                dateInt,
                startedAtMs,
                status,
                title,
                notes,
                walkSteps,
                curActive,
                curPaused,
                Math.round(gpsDistanceM * 100.0) / 100.0,
                Math.round(stepDistanceM * 100.0) / 100.0,
                Math.round(avgSpeed * 1000.0) / 1000.0,
                Math.round(elevationGainM * 10.0) / 10.0,
                latestPoint,
                pointSeq,
                signalState,
                lastAccuracyM
        );
    }

    private void emitLiveUpdate(boolean force) {
        if (sessionId == null) {
            return;
        }
        LiveState state = buildLiveState();
        latestStateStatic = state;
        WalkEventListener listener = eventListener;
        if (listener != null) {
            listener.onWalkUpdate(state);
        }
    }

    private boolean startForegroundSafe(Notification notification) {
        if (!CapabilityDetector.hasAnyLocationPermission(this)) {
            Log.w(TAG, "Refusing WalkSessionService.startForeground: missing location permission");
            foregroundStarted = false;
            running = false;
            return false;
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                        PedometerAlarmScheduler.NOTIF_ID_WALK,
                        notification,
                        ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION
                );
            } else {
                startForeground(PedometerAlarmScheduler.NOTIF_ID_WALK, notification);
            }
            foregroundStarted = true;
            return true;
        } catch (SecurityException | IllegalStateException e) {
            Log.e(TAG, "WalkSessionService.startForeground failed safely: " + e.getMessage());
            foregroundStarted = false;
            running = false;
            return false;
        }
    }

    private Notification buildNotification(@Nullable LiveState state) {
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            piFlags |= PendingIntent.FLAG_IMMUTABLE;
        }

        Intent openIntent = new Intent(this, MainActivity.class);
        openIntent.setFlags(
                Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP
        );
        PendingIntent contentIntent = PendingIntent.getActivity(this, REQ_OPEN_APP, openIntent, piFlags);

        boolean isPaused = state != null && PedometerDbHelper.WALK_STATUS_PAUSED.equals(state.status);
        String notifTitle = isPaused ? "Walk paused" : "Recording walk";
        double distM = state != null ? state.gpsDistanceM : 0.0;
        int steps = state != null ? state.steps : 0;
        long durMs = state != null ? state.activeDurationMs : 0L;
        String summary = formatWalkNotificationSummary(distM, steps, durMs);

        Intent toggleIntent = new Intent(this, WalkSessionService.class);
        toggleIntent.setAction(isPaused ? ACTION_RESUME_WALK : ACTION_PAUSE_WALK);
        PendingIntent togglePi = PendingIntent.getService(this, REQ_PAUSE_RESUME, toggleIntent, piFlags);

        Intent stopIntent = new Intent(this, WalkSessionService.class);
        stopIntent.setAction(ACTION_STOP_WALK);
        PendingIntent stopPi = PendingIntent.getService(this, REQ_STOP, stopIntent, piFlags);

        return new NotificationCompat.Builder(this, PedometerAlarmScheduler.CHANNEL_WALK_SESSION)
                .setSmallIcon(R.drawable.ic_stat_notify)
                .setColor(NOTIF_ACCENT_COLOR)
                .setContentTitle(notifTitle)
                .setContentText(summary)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setCategory(NotificationCompat.CATEGORY_WORKOUT)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setSilent(true)
                .setContentIntent(contentIntent)
                .addAction(0, isPaused ? "Resume" : "Pause", togglePi)
                .addAction(0, "Stop", stopPi)
                .build();
    }

    private void updateNotification(boolean force) {
        if (!foregroundStarted) {
            return;
        }
        long now = System.currentTimeMillis();
        long throttleMs = isScreenInteractive() ? NOTIF_THROTTLE_SCREEN_ON_MS : NOTIF_THROTTLE_SCREEN_OFF_MS;
        if (!force && (now - lastNotificationUpdateMs) < throttleMs) {
            return;
        }
        lastNotificationUpdateMs = now;

        NotificationManager nm = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        if (nm != null) {
            try {
                LiveState snap = sessionId != null ? buildLiveState() : latestStateStatic;
                nm.notify(PedometerAlarmScheduler.NOTIF_ID_WALK, buildNotification(snap));
            } catch (Exception ignored) {
            }
        }
    }

    private boolean isScreenInteractive() {
        try {
            PowerManager pm = (PowerManager) getSystemService(Context.POWER_SERVICE);
            if (pm != null) {
                return pm.isInteractive();
            }
        } catch (Exception ignored) {
        }
        return true;
    }

    static String formatWalkNotificationSummary(double gpsDistanceM, int steps, long activeDurationMs) {
        String kmStr = String.format(Locale.US, "%.2f km", Math.max(0.0, gpsDistanceM) / 1_000.0);
        String stepStr = NumberFormat.getIntegerInstance(Locale.getDefault()).format(Math.max(0, steps));
        long totalSec = Math.max(0L, activeDurationMs) / 1_000L;
        long hh = totalSec / 3_600L;
        long mm = (totalSec % 3_600L) / 60L;
        long ss = totalSec % 60L;
        String durStr = String.format(Locale.US, "%02d:%02d:%02d", hh, mm, ss);
        return kmStr + " \u2022 " + stepStr + " steps \u2022 " + durStr;
    }

    static String defaultWalkTitle(long startedAtMs) {
        int[] dhm = StepAccumulator.wallMsToDateHourMinute(startedAtMs, TimeZone.getDefault());
        int hour = dhm[1];
        if (hour < 12) {
            return "Morning Walk";
        }
        if (hour < 17) {
            return "Afternoon Walk";
        }
        return "Evening Walk";
    }
}
