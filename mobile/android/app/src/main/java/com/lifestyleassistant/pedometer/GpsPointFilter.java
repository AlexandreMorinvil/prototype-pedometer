package com.lifestyleassistant.pedometer;

/**
 * Pure Java accuracy, speed-spike, and step-gated GPS point filter (zero Android imports, JVM-testable).
 *
 * Suppresses cold-start GPS jumps, urban-canyon teleport glitches, and stationary indoor/crosswalk
 * GPS drift ("spiderwebs") before points are persisted to SQLite or drawn on the map:
 * 1. Accuracy gate (default <= 35 m; warmup fallback <= 45 m after > 15 s waiting for first lock).
 * 2. Timestamp & elapsed-realtime monotonicity.
 * 3. Speed-spike / teleport gate (> 12.0 m/s rejected unless corroborated by 2 consecutive consistent fixes,
 *    preventing lockout after exiting a tunnel).
 * 4. Step-gated stationary drift suppression (dSteps == 0 && displacement < max(12 m, accuracy * 1.1)).
 * 5. Adaptive recording cadence (displacement >= 5 m OR (dt >= 5 s && dSteps >= 4)).
 * 6. Pause boundary tracking (marks segmentBreak = true after pause/resume so transit jumps add 0 distance).
 */
public class GpsPointFilter {

    public static final float DEFAULT_MAX_ACCURACY_M = 35.0f;
    public static final float DEFAULT_WARMUP_MAX_ACCURACY_M = 45.0f;
    public static final long DEFAULT_WARMUP_WAIT_MS = 15_000L;
    public static final double DEFAULT_MAX_SPEED_MPS = 12.0;
    public static final double DEFAULT_MAX_CORROBORATION_GAP_SEC = 30.0;
    public static final double DEFAULT_MIN_STATIONARY_DRIFT_M = 12.0;
    public static final double DEFAULT_ACCURACY_DRIFT_MULTIPLIER = 1.1;
    public static final double DEFAULT_MIN_DISPLACEMENT_M = 5.0;
    public static final long DEFAULT_MIN_CADENCE_TIME_MS = 5_000L;
    public static final int DEFAULT_MIN_CADENCE_STEPS = 4;

    public static final String REJECT_INVALID_COORDS = "invalid_coords";
    public static final String REJECT_POOR_ACCURACY = "poor_accuracy";
    public static final String REJECT_STALE_TIMESTAMP = "stale_timestamp";
    public static final String REJECT_SPEED_SPIKE = "speed_spike";
    public static final String REJECT_STATIONARY_DRIFT = "stationary_drift";
    public static final String REJECT_CADENCE_THROTTLE = "cadence_throttle";

    /** Immutable raw GNSS fix supplied by Android's {@code LocationManager} or JVM tests. */
    public static final class RawFix {
        public final long tsMs;
        public final long elapsedRealtimeNanos;
        public final double lat;
        public final double lon;
        public final Double altM;
        public final float accuracyM;
        public final float speedMps;

        public RawFix(
                long tsMs,
                long elapsedRealtimeNanos,
                double lat,
                double lon,
                Double altM,
                float accuracyM,
                float speedMps
        ) {
            this.tsMs = tsMs;
            this.elapsedRealtimeNanos = elapsedRealtimeNanos;
            this.lat = lat;
            this.lon = lon;
            this.altM = (altM != null && !Double.isNaN(altM) && !Double.isInfinite(altM)) ? altM : null;
            this.accuracyM = accuracyM;
            this.speedMps = speedMps;
        }
    }

    /** Result of evaluating a single {@link RawFix}. */
    public static final class FilterResult {
        public final boolean accepted;
        public final String rejectReason;
        public final double segmentDistanceM;
        public final boolean segmentBreak;
        public final boolean lowConfidence;
        public final WalkSessionMath.Point point;

        private FilterResult(
                boolean accepted,
                String rejectReason,
                double segmentDistanceM,
                boolean segmentBreak,
                boolean lowConfidence,
                WalkSessionMath.Point point
        ) {
            this.accepted = accepted;
            this.rejectReason = rejectReason;
            this.segmentDistanceM = segmentDistanceM;
            this.segmentBreak = segmentBreak;
            this.lowConfidence = lowConfidence;
            this.point = point;
        }

        public static FilterResult reject(String reason) {
            return new FilterResult(false, reason, 0.0, false, false, null);
        }

        public static FilterResult accept(
                WalkSessionMath.Point point,
                double segmentDistanceM,
                boolean segmentBreak,
                boolean lowConfidence
        ) {
            return new FilterResult(true, null, segmentDistanceM, segmentBreak, lowConfidence, point);
        }
    }

    private final float maxAccuracyM;
    private final float warmupMaxAccuracyM;
    private final long warmupWaitMs;
    private final double maxSpeedMps;
    private final double minStationaryDriftM;
    private final double accuracyDriftMultiplier;
    private final double minDisplacementM;
    private final long minCadenceTimeMs;
    private final int minCadenceSteps;

    private WalkSessionMath.Point lastAccepted;
    private long lastAcceptedElapsedNanos = 0L;
    private int stepsAtLastAccepted = 0;
    private boolean pendingSegmentBreak = false;
    private RawFix pendingSpikeCandidate = null;

    public GpsPointFilter() {
        this(
                DEFAULT_MAX_ACCURACY_M,
                DEFAULT_WARMUP_MAX_ACCURACY_M,
                DEFAULT_WARMUP_WAIT_MS,
                DEFAULT_MAX_SPEED_MPS,
                DEFAULT_MIN_STATIONARY_DRIFT_M,
                DEFAULT_ACCURACY_DRIFT_MULTIPLIER,
                DEFAULT_MIN_DISPLACEMENT_M,
                DEFAULT_MIN_CADENCE_TIME_MS,
                DEFAULT_MIN_CADENCE_STEPS
        );
    }

    public GpsPointFilter(
            float maxAccuracyM,
            float warmupMaxAccuracyM,
            long warmupWaitMs,
            double maxSpeedMps,
            double minStationaryDriftM,
            double accuracyDriftMultiplier,
            double minDisplacementM,
            long minCadenceTimeMs,
            int minCadenceSteps
    ) {
        this.maxAccuracyM = maxAccuracyM;
        this.warmupMaxAccuracyM = warmupMaxAccuracyM;
        this.warmupWaitMs = warmupWaitMs;
        this.maxSpeedMps = maxSpeedMps;
        this.minStationaryDriftM = minStationaryDriftM;
        this.accuracyDriftMultiplier = accuracyDriftMultiplier;
        this.minDisplacementM = minDisplacementM;
        this.minCadenceTimeMs = minCadenceTimeMs;
        this.minCadenceSteps = minCadenceSteps;
    }

    /**
     * Marks a manual pause/resume boundary. The next accepted fix starts a new route sub-segment
     * ({@code segmentBreak = true}) and adds zero distance across the pause gap.
     */
    public synchronized void markPauseBoundary() {
        if (lastAccepted != null) {
            pendingSegmentBreak = true;
        }
        pendingSpikeCandidate = null;
    }

    /**
     * Restores filter state from the last persisted point during crash/process-death recovery.
     */
    public synchronized void restoreState(
            WalkSessionMath.Point lastPoint,
            long lastElapsedNanos,
            boolean startNewSegment
    ) {
        this.lastAccepted = lastPoint;
        this.lastAcceptedElapsedNanos = lastElapsedNanos;
        this.stepsAtLastAccepted = lastPoint != null ? lastPoint.cumSteps : 0;
        this.pendingSegmentBreak = startNewSegment && lastPoint != null;
        this.pendingSpikeCandidate = null;
    }

    public synchronized WalkSessionMath.Point getLastAccepted() {
        return lastAccepted;
    }

    /**
     * Evaluates a raw GNSS fix against accuracy, monotonicity, speed-spike, step-gated drift,
     * and adaptive cadence rules.
     *
     * @param fix Raw GNSS fix
     * @param currentWalkSteps Cumulative walk steps observed so far
     * @param activeWaitForFirstLockMs Milliseconds elapsed since walk start (used for initial cold-start warmup)
     */
    public synchronized FilterResult filter(RawFix fix, int currentWalkSteps, long activeWaitForFirstLockMs) {
        if (fix == null
                || !WalkSessionMath.isValidCoord(fix.lat, fix.lon)
                || Float.isNaN(fix.accuracyM)
                || Float.isInfinite(fix.accuracyM)
                || fix.accuracyM < 0f) {
            return FilterResult.reject(REJECT_INVALID_COORDS);
        }

        int safeSteps = Math.max(0, currentWalkSteps);

        // 1. Accuracy gate (with > 15s cold-start warmup fallback up to 45 m for first lock)
        boolean lowConfidence = false;
        if (fix.accuracyM > maxAccuracyM) {
            boolean allowWarmupFallback = (lastAccepted == null)
                    && (activeWaitForFirstLockMs > warmupWaitMs)
                    && (fix.accuracyM <= warmupMaxAccuracyM);
            if (allowWarmupFallback) {
                lowConfidence = true;
            } else {
                return FilterResult.reject(REJECT_POOR_ACCURACY);
            }
        }

        // 2. Timestamp & elapsed-realtime monotonicity
        if (lastAccepted != null) {
            if (fix.tsMs <= lastAccepted.tsMs) {
                return FilterResult.reject(REJECT_STALE_TIMESTAMP);
            }
            if (fix.elapsedRealtimeNanos > 0L
                    && lastAcceptedElapsedNanos > 0L
                    && fix.elapsedRealtimeNanos <= lastAcceptedElapsedNanos) {
                return FilterResult.reject(REJECT_STALE_TIMESTAMP);
            }
        }

        // First lock of the session or first lock after a manual pause boundary
        if (lastAccepted == null || pendingSegmentBreak) {
            boolean isBreak = (lastAccepted != null && pendingSegmentBreak);
            WalkSessionMath.Point pt = new WalkSessionMath.Point(
                    fix.tsMs,
                    fix.lat,
                    fix.lon,
                    fix.altM,
                    fix.accuracyM,
                    Math.max(0f, fix.speedMps),
                    safeSteps,
                    isBreak
            );
            lastAccepted = pt;
            lastAcceptedElapsedNanos = fix.elapsedRealtimeNanos;
            stepsAtLastAccepted = safeSteps;
            pendingSegmentBreak = false;
            pendingSpikeCandidate = null;
            return FilterResult.accept(pt, 0.0, isBreak, lowConfidence);
        }

        long dtMs = fix.tsMs - lastAccepted.tsMs;
        double dtSec = dtMs / 1000.0;
        double displacementM = WalkSessionMath.haversineMeters(
                lastAccepted.lat, lastAccepted.lon, fix.lat, fix.lon
        );
        double impliedSpeedMps = dtSec > 0.0 ? (displacementM / dtSec) : Double.POSITIVE_INFINITY;

        // 3. Speed-spike / teleport gate (with 2-fix corroboration for tunnel re-acquisition)
        if (impliedSpeedMps > maxSpeedMps) {
            if (pendingSpikeCandidate != null) {
                long dtCandMs = fix.tsMs - pendingSpikeCandidate.tsMs;
                double dtCandSec = dtCandMs / 1000.0;
                double distFromCand = WalkSessionMath.haversineMeters(
                        pendingSpikeCandidate.lat, pendingSpikeCandidate.lon, fix.lat, fix.lon
                );
                double speedFromCand = dtCandSec > 0.0 ? (distFromCand / dtCandSec) : Double.POSITIVE_INFINITY;

                if (dtCandSec > 0.0
                        && dtCandSec <= DEFAULT_MAX_CORROBORATION_GAP_SEC
                        && speedFromCand <= maxSpeedMps) {
                    // Corroborated by 2 consecutive consistent fixes (e.g. exiting a tunnel):
                    // break segment across the uncorroborated jump so teleport distance isn't inflated,
                    // then resume normal tracking at the new location.
                    WalkSessionMath.Point pt = new WalkSessionMath.Point(
                            fix.tsMs,
                            fix.lat,
                            fix.lon,
                            fix.altM,
                            fix.accuracyM,
                            (float) Math.max(0.0, speedFromCand),
                            safeSteps,
                            true
                    );
                    lastAccepted = pt;
                    lastAcceptedElapsedNanos = fix.elapsedRealtimeNanos;
                    stepsAtLastAccepted = safeSteps;
                    pendingSpikeCandidate = null;
                    return FilterResult.accept(pt, 0.0, true, lowConfidence);
                }
            }
            pendingSpikeCandidate = fix;
            return FilterResult.reject(REJECT_SPEED_SPIKE);
        }

        // Valid implied speed clears any stale spike candidate
        pendingSpikeCandidate = null;

        // 4. Step-gated stationary drift suppression (anti-spiderweb)
        int dSteps = Math.max(0, safeSteps - stepsAtLastAccepted);
        double driftThreshold = Math.max(minStationaryDriftM, fix.accuracyM * accuracyDriftMultiplier);
        if (dSteps == 0 && displacementM < driftThreshold) {
            return FilterResult.reject(REJECT_STATIONARY_DRIFT);
        }

        // 5. Adaptive recording cadence
        boolean movedEnough = displacementM >= minDisplacementM;
        boolean cadenceTurnTrigger = (dtMs >= minCadenceTimeMs && dSteps >= minCadenceSteps);
        if (!movedEnough && !cadenceTurnTrigger) {
            return FilterResult.reject(REJECT_CADENCE_THROTTLE);
        }

        float effectiveSpeed = (fix.speedMps > 0f && !Float.isNaN(fix.speedMps))
                ? fix.speedMps
                : (float) impliedSpeedMps;
        WalkSessionMath.Point pt = new WalkSessionMath.Point(
                fix.tsMs,
                fix.lat,
                fix.lon,
                fix.altM,
                fix.accuracyM,
                Math.max(0f, effectiveSpeed),
                safeSteps,
                false
        );

        lastAccepted = pt;
        lastAcceptedElapsedNanos = fix.elapsedRealtimeNanos;
        stepsAtLastAccepted = safeSteps;
        return FilterResult.accept(pt, displacementM, false, lowConfidence);
    }

    /** Helper classifying GPS signal badge for the live Walk HUD. */
    public static String classifySignalState(boolean hasAnyFix, float lastAccuracyM, long msSinceLastFix) {
        if (!hasAnyFix || msSinceLastFix > 20_000L) {
            return "searching";
        }
        if (lastAccuracyM <= 15.0f) {
            return "good";
        }
        return "weak";
    }
}
