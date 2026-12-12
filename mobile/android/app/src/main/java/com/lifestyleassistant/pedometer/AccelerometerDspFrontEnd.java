package com.lifestyleassistant.pedometer;

/**
 * Deterministic Software Accelerometer DSP Front-End (SPEC §3.2.2–§3.2.4).
 *
 * Pipeline:
 * 1. Fixed-timestep Zero-Order-Hold (ZOH) resampler:
 *    - High-rate: 21 ms (21,000,000 ns)
 *    - Low-rate: 200 ms (200,000,000 ns)
 *    - Clamps large timestamp gaps to at most 100 ticks.
 * 2. L1-Norm Band-Pass Filter:
 *    - m_n = |x| + |y| + |z|
 *    - g_0 = m_0; g_n = 0.9 * g_{n-1} + 0.1 * m_n
 *    - h_n = m_n - g_n
 *    - f_0 = 0.0; f_n = 0.8 * f_{n-1} + 0.2 * h_n
 * 3. Half-Wave Lobe Extractor:
 *    - Hysteresis deadband |f_n| <= 0.07 / s
 *    - Shake / strong threshold |f_n| > 0.7 / s
 *    - Emits HalfWaveLobe on polarity reversal when sampleCount >= 3.
 *
 * Pure Java — zero Android framework imports.
 */
public class AccelerometerDspFrontEnd {

    public static final long HIGH_RATE_INTERVAL_MS = 21L;
    public static final long HIGH_RATE_INTERVAL_NS = 21_000_000L;

    public static final long LOW_RATE_INTERVAL_MS = 200L;
    public static final long LOW_RATE_INTERVAL_NS = 200_000_000L;

    public static final int MAX_ZOH_TICKS = 100;
    public static final int MIN_LOBE_SAMPLES = 3;

    /** Receives every ZOH-resampled tick (used by 5 Hz EnergySavingStepEngine). */
    public interface ResampledTickListener {
        void onTick(double x, double y, double z, long crtTimeMs);
    }

    /** Receives completed half-wave lobes (used by 50 Hz StandardStepEngine). */
    public interface LobeListener {
        void onLobe(HalfWaveLobe lobe);
    }

    private SensitivityTable.Params params;
    private boolean highRate;
    private long intervalMs;
    private long intervalNs;

    // ZOH resampler state
    private long prevTimestampNs = 0L;
    private long crtTimeMs = 0L;

    // L1-norm band-pass filter state
    private boolean filterInitialized = false;
    private double gravityEstimate = 0.0;
    private double filteredValue = 0.0;

    // Shake tracking for adaptive rate switching & sleep probe
    private long lastShakeTimeMs = 0L;
    private boolean shakeDetectedSinceReset = false;

    // Half-wave lobe extractor state
    private boolean lobeActive = false;
    private boolean lobeNegative = false;
    private int lobeSampleCount = 0;
    private int lobeStrongCount = 0;
    private long lobeStartTimeMs = 0L;
    private long lobePeakTimeMs = 0L;
    private long lobeEndTimeMs = 0L;
    private double lobeExtremum = 0.0;
    private double lobePeakX = 0.0;
    private double lobePeakY = 0.0;
    private double lobePeakZ = 0.0;

    private ResampledTickListener tickListener;
    private LobeListener lobeListener;

    public AccelerometerDspFrontEnd(int sensitivity, boolean highRate) {
        this.params = SensitivityTable.forSensitivity(sensitivity);
        this.highRate = highRate;
        this.intervalMs = highRate ? HIGH_RATE_INTERVAL_MS : LOW_RATE_INTERVAL_MS;
        this.intervalNs = highRate ? HIGH_RATE_INTERVAL_NS : LOW_RATE_INTERVAL_NS;
    }

    public AccelerometerDspFrontEnd() {
        this(SensitivityTable.DEFAULT_SENSITIVITY, true);
    }

    public void setResampledTickListener(ResampledTickListener listener) {
        this.tickListener = listener;
    }

    public void setLobeListener(LobeListener listener) {
        this.lobeListener = listener;
    }

    public void setSensitivity(int sensitivity) {
        this.params = SensitivityTable.forSensitivity(sensitivity);
    }

    public SensitivityTable.Params getParams() {
        return params;
    }

    public boolean isHighRate() {
        return highRate;
    }

    public long getIntervalMs() {
        return intervalMs;
    }

    /**
     * Switches between 50 Hz (21 ms) and 5 Hz (200 ms) resampling rates.
     * When {@code clearBuffers} is true, resets filter, lobe, and ZOH anchor state
     * while preserving monotonic {@code crtTimeMs} (unless {@link #resetAll()} is called).
     */
    public void setHighRate(boolean highRate, boolean clearBuffers) {
        this.highRate = highRate;
        this.intervalMs = highRate ? HIGH_RATE_INTERVAL_MS : LOW_RATE_INTERVAL_MS;
        this.intervalNs = highRate ? HIGH_RATE_INTERVAL_NS : LOW_RATE_INTERVAL_NS;
        if (clearBuffers) {
            clearFilterBuffers();
        }
    }

    /** Clears filter, lobe, and ZOH timestamp anchor while keeping virtual clock monotonic. */
    public void clearFilterBuffers() {
        prevTimestampNs = 0L;
        filterInitialized = false;
        gravityEstimate = 0.0;
        filteredValue = 0.0;
        lastShakeTimeMs = crtTimeMs;
        shakeDetectedSinceReset = false;
        resetLobeAccumulator();
    }

    /** Full reset including virtual clock {@code crtTimeMs = 0}. */
    public void resetAll() {
        crtTimeMs = 0L;
        clearFilterBuffers();
        lastShakeTimeMs = 0L;
    }

    private void resetLobeAccumulator() {
        lobeActive = false;
        lobeNegative = false;
        lobeSampleCount = 0;
        lobeStrongCount = 0;
        lobeStartTimeMs = 0L;
        lobePeakTimeMs = 0L;
        lobeEndTimeMs = 0L;
        lobeExtremum = 0.0;
        lobePeakX = 0.0;
        lobePeakY = 0.0;
        lobePeakZ = 0.0;
    }

    /**
     * Feeds a raw hardware accelerometer sample into the ZOH resampler (SPEC §3.2.2).
     *
     * @return number of resampled DSP ticks emitted (0..100).
     */
    public int onRawSample(double x, double y, double z, long timestampNs) {
        if (prevTimestampNs == 0L) {
            prevTimestampNs = timestampNs;
            processResampledTick(x, y, z, crtTimeMs);
            return 1;
        }

        long deltaNs = timestampNs - prevTimestampNs;
        if (deltaNs < intervalNs) {
            return 0;
        }

        long rawTicks = deltaNs / intervalNs;
        int ticks;
        if (rawTicks > MAX_ZOH_TICKS) {
            ticks = MAX_ZOH_TICKS;
            // Absorb excess gap so the next normal sample does not trigger another 100-tick burst.
            prevTimestampNs = timestampNs;
        } else {
            ticks = (int) rawTicks;
            prevTimestampNs += (long) ticks * intervalNs;
        }

        for (int i = 0; i < ticks; i++) {
            crtTimeMs += intervalMs;
            processResampledTick(x, y, z, crtTimeMs);
        }
        return ticks;
    }

    /**
     * Directly processes one already-resampled tick at {@code timeMs}.
     */
    public void processResampledTick(double x, double y, double z, long timeMs) {
        if (tickListener != null) {
            tickListener.onTick(x, y, z, timeMs);
        }

        // SPEC §3.2.3: L1-Norm Band-Pass Filter
        double magnitude = Math.abs(x) + Math.abs(y) + Math.abs(z);
        if (!filterInitialized) {
            gravityEstimate = magnitude;
            filteredValue = 0.0;
            filterInitialized = true;
        } else {
            gravityEstimate = 0.9 * gravityEstimate + 0.1 * magnitude;
            double highPass = magnitude - gravityEstimate;
            filteredValue = 0.8 * filteredValue + 0.2 * highPass;
        }

        double absF = Math.abs(filteredValue);
        if (absF > params.shakeThreshold) {
            lastShakeTimeMs = timeMs;
            shakeDetectedSinceReset = true;
        }

        // SPEC §3.2.4: Half-Wave Lobe Extractor
        if (absF <= params.zeroCrossDeadband) {
            return;
        }

        boolean sampleNeg = filteredValue < 0.0;
        boolean isStrong = absF > params.shakeThreshold;

        if (!lobeActive) {
            startNewLobe(sampleNeg, filteredValue, isStrong, x, y, z, timeMs);
            return;
        }

        if (sampleNeg == lobeNegative) {
            lobeSampleCount++;
            lobeEndTimeMs = timeMs;
            if (isStrong) {
                lobeStrongCount++;
            }
            if ((lobeNegative && filteredValue < lobeExtremum)
                    || (!lobeNegative && filteredValue > lobeExtremum)) {
                lobeExtremum = filteredValue;
                lobePeakTimeMs = timeMs;
                lobePeakX = x;
                lobePeakY = y;
                lobePeakZ = z;
            }
        } else {
            // Polarity reversal: emit completed lobe if it meets minimum sample width (>= 3).
            if (lobeSampleCount >= MIN_LOBE_SAMPLES && lobeListener != null) {
                double s = params.standardGain;
                HalfWaveLobe completed = new HalfWaveLobe(
                        lobeNegative,
                        lobeExtremum * s,
                        lobeStartTimeMs,
                        lobePeakTimeMs,
                        lobeEndTimeMs,
                        lobeSampleCount,
                        lobeStrongCount,
                        lobePeakX * s,
                        lobePeakY * s,
                        lobePeakZ * s,
                        false
                );
                lobeListener.onLobe(completed);
            }
            startNewLobe(sampleNeg, filteredValue, isStrong, x, y, z, timeMs);
        }
    }

    private void startNewLobe(
            boolean negative,
            double value,
            boolean isStrong,
            double x,
            double y,
            double z,
            long timeMs
    ) {
        lobeActive = true;
        lobeNegative = negative;
        lobeSampleCount = 1;
        lobeStrongCount = isStrong ? 1 : 0;
        lobeStartTimeMs = timeMs;
        lobePeakTimeMs = timeMs;
        lobeEndTimeMs = timeMs;
        lobeExtremum = value;
        lobePeakX = x;
        lobePeakY = y;
        lobePeakZ = z;
    }

    public long getCrtTimeMs() {
        return crtTimeMs;
    }

    public double getGravityEstimate() {
        return gravityEstimate;
    }

    public double getFilteredValue() {
        return filteredValue;
    }

    public long getLastShakeTimeMs() {
        return lastShakeTimeMs;
    }

    public boolean hasDetectedShakeSinceReset() {
        return shakeDetectedSinceReset;
    }

    /**
     * Returns true when no shake (|f| > 0.7/s) has occurred for strictly longer than {@code thresholdMs}.
     * Used by Phase 4 adaptive rate downshift (> 7,500 ms) and sleep trigger (30,000 ms).
     */
    public boolean isQuietSince(long thresholdMs) {
        return (crtTimeMs - lastShakeTimeMs) > thresholdMs;
    }
}
