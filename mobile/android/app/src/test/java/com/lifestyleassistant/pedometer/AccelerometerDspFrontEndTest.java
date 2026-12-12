package com.lifestyleassistant.pedometer;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * JVM unit tests for {@link SensitivityTable} and {@link AccelerometerDspFrontEnd} (SPEC §8.1).
 */
public class AccelerometerDspFrontEndTest {

    @Test
    public void sensitivityTableMatchesSpec321ExactRatios() {
        int[] storedValues = {10, 20, 30, 40, 50, 60, 70, 80, 90};
        double[] expectedStandardGains = {0.3, 0.4, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0, 3.0};
        double[] expectedWakeGains = {0.6, 0.7, 0.8, 0.9, 1.0, 1.2, 1.5, 2.0, 3.0};
        double[] expectedCadenceGains = {0.5, 0.6, 0.8, 0.9, 1.0, 1.2, 1.5, 2.0, 3.0};

        for (int i = 0; i < storedValues.length; i++) {
            SensitivityTable.Params p = SensitivityTable.forSensitivity(storedValues[i]);
            assertEquals(storedValues[i], p.storedValue);
            assertEquals(i, p.uiIndex);
            assertEquals(expectedStandardGains[i], p.standardGain, 1e-9);
            assertEquals(0.7 / expectedStandardGains[i], p.shakeThreshold, 1e-9);
            assertEquals(0.07 / expectedStandardGains[i], p.zeroCrossDeadband, 1e-9);
            assertEquals(expectedWakeGains[i], p.wakeGain, 1e-9);
            assertEquals(24.0 / expectedWakeGains[i], p.wakeThreshold, 1e-9);
            assertEquals(expectedCadenceGains[i], p.cadenceGain, 1e-9);
            assertEquals(0.3 / expectedCadenceGains[i], p.cadenceThreshold, 1e-9);
        }

        // Slider index round-trip and clamping
        assertEquals(10, SensitivityTable.fromSliderIndex(0));
        assertEquals(50, SensitivityTable.fromSliderIndex(4));
        assertEquals(90, SensitivityTable.fromSliderIndex(8));
        assertEquals(10, SensitivityTable.normalizeSensitivity(-5));
        assertEquals(90, SensitivityTable.normalizeSensitivity(120));
        assertEquals(50, SensitivityTable.normalizeSensitivity(52));
    }

    @Test
    public void walkingSineWaveConvergesGravityAndEmitsAlternatingLobes() {
        AccelerometerDspFrontEnd dsp = new AccelerometerDspFrontEnd(50, true);
        List<HalfWaveLobe> lobes = new ArrayList<>();
        dsp.setLobeListener(lobes::add);

        // 1.8 Hz walking sine wave: +-2.5 m/s^2 on Z + 9.81 m/s^2 gravity at 50 Hz (20 ms spacing)
        double freqHz = 1.8;
        long tsNs = 1_000_000_000L;
        int totalSamples = 500; // 10 seconds
        double gravitySum = 0.0;
        int gravityCount = 0;

        for (int i = 0; i < totalSamples; i++) {
            double tSec = (i * 20.0) / 1000.0;
            double z = 9.81 + 2.5 * Math.sin(2.0 * Math.PI * freqHz * tSec);
            dsp.onRawSample(0.0, 0.0, z, tsNs + i * 20_000_000L);
            if (i >= 200) { // steady-state DC average across full walking cycles
                gravitySum += dsp.getGravityEstimate();
                gravityCount++;
            }
        }

        // Mean gravity estimate over steady-state walking converges tightly to 9.81 m/s^2
        assertEquals(9.81, gravitySum / gravityCount, 0.08);
        assertTrue("Expected at least 30 alternating half-wave lobes, got " + lobes.size(), lobes.size() >= 30);

        // Once stationary, instantaneous gravity estimate settles cleanly to 9.81 m/s^2
        for (int i = 0; i < 60; i++) {
            dsp.onRawSample(0.0, 0.0, 9.81, tsNs + (totalSamples + i) * 20_000_000L);
        }
        assertEquals(9.81, dsp.getGravityEstimate(), 0.05);

        // Verify strict polarity alternation and ~275 ms spacing between peaks
        long sumPeakIntervals = 0L;
        int intervalCount = 0;
        for (int i = 1; i < lobes.size(); i++) {
            HalfWaveLobe prev = lobes.get(i - 1);
            HalfWaveLobe curr = lobes.get(i);
            assertTrue("Lobes should alternate polarity at index " + i, prev.isNegative != curr.isNegative);
            long dt = curr.peakTimeMs - prev.peakTimeMs;
            if (i >= 4) { // skip initial filter transient
                sumPeakIntervals += dt;
                intervalCount++;
                assertTrue("Half-wave peak spacing out of expected range: " + dt, dt >= 210L && dt <= 350L);
            }
        }
        double avgHalfPeriodMs = (double) sumPeakIntervals / intervalCount;
        assertEquals(277.8, avgHalfPeriodMs, 25.0);
    }

    @Test
    public void stationaryNoiseIsSuppressedByDeadband() {
        AccelerometerDspFrontEnd dsp = new AccelerometerDspFrontEnd(50, true);
        List<HalfWaveLobe> lobes = new ArrayList<>();
        dsp.setLobeListener(lobes::add);

        long tsNs = 1_000_000_000L;
        for (int i = 0; i < 400; i++) {
            double noise = 0.05 * Math.sin(i * 0.7);
            dsp.onRawSample(0.02 * Math.cos(i), -0.02 * Math.sin(i), 9.81 + noise, tsNs + i * 21_000_000L);
        }

        assertEquals(0, lobes.size());
        assertFalse(dsp.hasDetectedShakeSinceReset());
        assertTrue(dsp.isQuietSince(7_500L));
    }

    @Test
    public void zohResamplingClampsLargeTimestampGapTo100Ticks() {
        AccelerometerDspFrontEnd dsp = new AccelerometerDspFrontEnd(50, true);
        int[] tickCounter = {0};
        dsp.setResampledTickListener((x, y, z, t) -> tickCounter[0]++);

        long t0 = 10_000_000_000L;
        assertEquals(1, dsp.onRawSample(0, 0, 9.81, t0));
        // 10-second gap would be ~476 ticks at 21 ms -> must clamp to 100
        long tGap = t0 + 10_000_000_000L;
        int ticks = dsp.onRawSample(0, 0, 9.81, tGap);
        assertEquals(100, ticks);
        assertEquals(101, tickCounter[0]);

        // Subsequent normal 21 ms sample should produce exactly 1 tick (no leftover burst)
        int nextTicks = dsp.onRawSample(0, 0, 9.81, tGap + 21_000_000L);
        assertEquals(1, nextTicks);
        assertEquals(102, tickCounter[0]);
    }

    @Test
    public void zohResamplingProducesConsistentLobeTimingUnderJitter() {
        // Compare uniform 21 ms hardware stream vs jittered 15..28 ms hardware stream
        List<HalfWaveLobe> uniformLobes = runWalkingStream(false);
        List<HalfWaveLobe> jitteredLobes = runWalkingStream(true);

        assertTrue(uniformLobes.size() >= 20);
        assertEquals("Lobe count should match within +-1 under 15-28 ms jitter",
                uniformLobes.size(), jitteredLobes.size(), 1);

        int compareCount = Math.min(uniformLobes.size(), jitteredLobes.size());
        for (int i = 4; i < compareCount; i++) {
            long uniformPeak = uniformLobes.get(i).peakTimeMs;
            long jitterPeak = jitteredLobes.get(i).peakTimeMs;
            assertTrue("Peak timing drifted too far at lobe " + i + ": " + uniformPeak + " vs " + jitterPeak,
                    Math.abs(uniformPeak - jitterPeak) <= 42L);
        }
    }

    private static List<HalfWaveLobe> runWalkingStream(boolean jittered) {
        AccelerometerDspFrontEnd dsp = new AccelerometerDspFrontEnd(50, true);
        List<HalfWaveLobe> lobes = new ArrayList<>();
        dsp.setLobeListener(lobes::add);

        int[] jitterPatternMs = {15, 28, 17, 25, 19, 23, 16, 27, 20, 21};
        long tMs = 0L;
        int idx = 0;
        while (tMs <= 8_000L) {
            double tSec = tMs / 1000.0;
            double z = 9.81 + 2.5 * Math.sin(2.0 * Math.PI * 1.8 * tSec);
            dsp.onRawSample(0.0, 0.0, z, 1_000_000_000L + tMs * 1_000_000L);
            tMs += jittered ? jitterPatternMs[idx % jitterPatternMs.length] : 21;
            idx++;
        }
        return lobes;
    }
}
