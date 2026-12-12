package com.lifestyleassistant.pedometer;

/**
 * Pure Java Hardware Step Sensor Processor for TYPE_STEP_COUNTER and TYPE_STEP_DETECTOR (SPEC §3.5).
 *
 * Handles:
 * - Initial baseline capture without crediting pre-session steps.
 * - Normal TYPE_STEP_COUNTER increments with direct duration crediting (dt <= delta * 1,500 ms)
 *   and proportional flush of deferred batches.
 * - Delayed batch deferral and flush (deferredSteps * 600 ms once deferredSteps > 20).
 * - Clean-room mid-session counter reset hardening (rawCount < lastRawCount) that re-baselines
 *   immediately without stalling future step counts.
 * - TYPE_STEP_DETECTOR per-step duration crediting (dt <= 1,500 ms, else 600 ms).
 * - 20-step checkpoint flag for persisting hardware baseline state.
 *
 * Pure Java — zero Android framework imports.
 */
public class HardwareStepProcessor {

    public static final long MAX_MS_PER_STEP = 1_500L;
    public static final long DEFAULT_MS_PER_STEP = 600L;
    public static final long DEFERRED_FLUSH_THRESHOLD = 20L;
    public static final long CHECKPOINT_STEP_THRESHOLD = 20L;
    public static final long MAX_RESET_CREDIT_STEPS = 20_000L;

    /** Immutable output of processing one hardware sensor event. */
    public static final class StepResult {
        public final int deltaSteps;
        public final long durationMs;
        public final boolean needsPersist;
        public final boolean shouldCheckpoint;
        public final boolean wasBaselineInit;
        public final boolean wasCounterReset;

        public StepResult(
                int deltaSteps,
                long durationMs,
                boolean needsPersist,
                boolean shouldCheckpoint,
                boolean wasBaselineInit,
                boolean wasCounterReset
        ) {
            this.deltaSteps = deltaSteps;
            this.durationMs = durationMs;
            this.needsPersist = needsPersist;
            this.shouldCheckpoint = shouldCheckpoint;
            this.wasBaselineInit = wasBaselineInit;
            this.wasCounterReset = wasCounterReset;
        }
    }

    private boolean initialized = false;
    private long lastRawCount = -1L;
    private long lastEventTimeMs = -1L;
    private long lastPersistedRawCount = -1L;
    private long deferredSteps = 0L;

    // Separate timestamp tracker for TYPE_STEP_DETECTOR events
    private long lastDetectorTimeMs = -1L;

    public HardwareStepProcessor() {
    }

    /** Restores persisted hardware counter baseline state. */
    public void restoreState(long savedRawCount, long savedTimeMs, boolean savedInitialized) {
        this.initialized = savedInitialized && savedRawCount >= 0L;
        this.lastRawCount = this.initialized ? savedRawCount : -1L;
        this.lastPersistedRawCount = this.lastRawCount;
        this.lastEventTimeMs = this.initialized ? savedTimeMs : -1L;
        this.deferredSteps = 0L;
    }

    /** Resets counter baseline (e.g., on device reboot). */
    public void resetBaseline() {
        this.initialized = false;
        this.lastRawCount = -1L;
        this.lastEventTimeMs = -1L;
        this.lastPersistedRawCount = -1L;
        this.deferredSteps = 0L;
        this.lastDetectorTimeMs = -1L;
    }

    public boolean isInitialized() {
        return initialized;
    }

    public long getLastRawCount() {
        return lastRawCount;
    }

    public long getLastEventTimeMs() {
        return lastEventTimeMs;
    }

    public long getDeferredSteps() {
        return deferredSteps;
    }

    /**
     * Processes a TYPE_STEP_DETECTOR event (always +1 step).
     * Credits dt = nowMs - prevEventTimeMs if 0 < dt <= 1,500 ms; otherwise 600 ms.
     */
    public StepResult onStepDetectorEvent(long nowMs) {
        long durationMs = DEFAULT_MS_PER_STEP;
        if (lastDetectorTimeMs > 0L) {
            long dt = nowMs - lastDetectorTimeMs;
            if (dt > 0L && dt <= MAX_MS_PER_STEP) {
                durationMs = dt;
            }
        }
        lastDetectorTimeMs = nowMs;
        return new StepResult(1, durationMs, false, false, false, false);
    }

    /**
     * Processes a TYPE_STEP_COUNTER event with default 600 ms/step fallback.
     */
    public StepResult onStepCounterEvent(long rawCount, long nowMs) {
        return onStepCounterEvent(rawCount, nowMs, DEFAULT_MS_PER_STEP);
    }

    /**
     * Processes a TYPE_STEP_COUNTER cumulative event (SPEC §3.5).
     *
     * @param rawCount        monotonic sensor value since boot
     * @param nowMs           current wall-clock epoch ms
     * @param inferredMsPerStep monthly/historical average ms/step (<= 0 falls back to 600 ms)
     */
    public StepResult onStepCounterEvent(long rawCount, long nowMs, long inferredMsPerStep) {
        long safeRate = (inferredMsPerStep > 0L)
                ? Math.min(inferredMsPerStep, MAX_MS_PER_STEP)
                : DEFAULT_MS_PER_STEP;

        // 1. Initial baseline
        if (!initialized) {
            initialized = true;
            lastRawCount = rawCount;
            lastPersistedRawCount = rawCount;
            lastEventTimeMs = nowMs;
            deferredSteps = 0L;
            return new StepResult(0, 0L, true, false, true, false);
        }

        // 2. Duplicate / unchanged value
        if (rawCount == lastRawCount) {
            return new StepResult(0, 0L, false, false, false, false);
        }

        // 3. Normal increment
        if (rawCount > lastRawCount) {
            long deltaSteps = rawCount - lastRawCount;
            long dtMs = nowMs - lastEventTimeMs;
            long creditedDurationMs = 0L;

            if (dtMs > 0L && dtMs <= deltaSteps * MAX_MS_PER_STEP) {
                creditedDurationMs = dtMs;
                if (deferredSteps > 0L) {
                    creditedDurationMs += (dtMs / deltaSteps) * deferredSteps;
                    deferredSteps = 0L;
                }
            } else {
                deferredSteps += deltaSteps;
                if (deferredSteps > DEFERRED_FLUSH_THRESHOLD) {
                    creditedDurationMs = deferredSteps * DEFAULT_MS_PER_STEP;
                    deferredSteps = 0L;
                }
            }

            lastRawCount = rawCount;
            lastEventTimeMs = nowMs;

            boolean shouldCheckpoint = (rawCount - lastPersistedRawCount) >= CHECKPOINT_STEP_THRESHOLD;
            if (shouldCheckpoint) {
                lastPersistedRawCount = rawCount;
            }

            int clampedSteps = (int) Math.min(deltaSteps, Integer.MAX_VALUE);
            return new StepResult(
                    clampedSteps,
                    creditedDurationMs,
                    shouldCheckpoint,
                    shouldCheckpoint,
                    false,
                    false
            );
        }

        // 4. Mid-session counter reset (rawCount < lastRawCount) — Clean-Room Hardening
        lastRawCount = rawCount;
        lastPersistedRawCount = rawCount;
        lastEventTimeMs = nowMs;
        deferredSteps = 0L;

        if (rawCount > 0L && rawCount <= MAX_RESET_CREDIT_STEPS) {
            int creditSteps = (int) rawCount;
            long creditDurMs = rawCount * safeRate;
            boolean checkpoint = creditSteps >= CHECKPOINT_STEP_THRESHOLD;
            return new StepResult(creditSteps, creditDurMs, true, checkpoint, false, true);
        }

        return new StepResult(0, 0L, true, false, false, true);
    }
}
