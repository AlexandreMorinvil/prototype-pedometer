package com.lifestyleassistant.pedometer;

/**
 * Immutable half-wave crest or trough emitted by {@link AccelerometerDspFrontEnd} (SPEC §3.2.4).
 * Pure Java — no Android imports.
 */
public final class HalfWaveLobe {

    public final boolean isNegative;
    public final double amplitude;
    public final long startTimeMs;
    public final long peakTimeMs;
    public final long endTimeMs;
    public final int sampleCount;
    public final int strongSampleCount;
    public final double scaledAxisX;
    public final double scaledAxisY;
    public final double scaledAxisZ;
    public final boolean isMerged;

    public HalfWaveLobe(
            boolean isNegative,
            double amplitude,
            long startTimeMs,
            long peakTimeMs,
            long endTimeMs,
            int sampleCount,
            int strongSampleCount,
            double scaledAxisX,
            double scaledAxisY,
            double scaledAxisZ,
            boolean isMerged
    ) {
        this.isNegative = isNegative;
        this.amplitude = amplitude;
        this.startTimeMs = startTimeMs;
        this.peakTimeMs = peakTimeMs;
        this.endTimeMs = endTimeMs;
        this.sampleCount = sampleCount;
        this.strongSampleCount = strongSampleCount;
        this.scaledAxisX = scaledAxisX;
        this.scaledAxisY = scaledAxisY;
        this.scaledAxisZ = scaledAxisZ;
        this.isMerged = isMerged;
    }

    public long getDurationMs() {
        return endTimeMs - startTimeMs;
    }

    public double getAbsAmplitude() {
        return Math.abs(amplitude);
    }

    /**
     * Merges a later lobe into this lobe per SPEC §3.3 Step 1:
     * keeps this lobe's polarity, expands endTimeMs, selects the peak/axis with larger |amplitude|,
     * sums sample counts and strong sample counts, and sets {@code isMerged = true}.
     */
    public HalfWaveLobe mergedWith(HalfWaveLobe later) {
        boolean takeLaterPeak = Math.abs(later.amplitude) > Math.abs(this.amplitude);
        double mergedAmp = takeLaterPeak
                ? (this.isNegative ? -Math.abs(later.amplitude) : Math.abs(later.amplitude))
                : this.amplitude;
        long mergedPeakTime = takeLaterPeak ? later.peakTimeMs : this.peakTimeMs;
        double ax = takeLaterPeak ? later.scaledAxisX : this.scaledAxisX;
        double ay = takeLaterPeak ? later.scaledAxisY : this.scaledAxisY;
        double az = takeLaterPeak ? later.scaledAxisZ : this.scaledAxisZ;

        return new HalfWaveLobe(
                this.isNegative,
                mergedAmp,
                Math.min(this.startTimeMs, later.startTimeMs),
                mergedPeakTime,
                Math.max(this.endTimeMs, later.endTimeMs),
                this.sampleCount + later.sampleCount,
                this.strongSampleCount + later.strongSampleCount,
                ax,
                ay,
                az,
                true
        );
    }
}
