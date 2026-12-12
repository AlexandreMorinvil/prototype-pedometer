package com.lifestyleassistant.pedometer;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

/**
 * JVM unit tests for {@link StandardStepEngine} (50 Hz mode, SPEC §3.3 & §8.1).
 */
public class StandardStepEngineTest {

    private static HalfWaveLobe makeWalkingLobe(int index, long startMs, long halfPeriodMs, double ax, double ay, double az) {
        boolean neg = (index % 2 == 1);
        long dur = Math.max(180L, halfPeriodMs - 40L);
        long peak = startMs + dur / 2L;
        long end = startMs + dur;
        double amp = neg ? -1.6 : 1.6;
        return new HalfWaveLobe(neg, amp, startMs, peak, end, 10, 6, ax, ay, az, false);
    }

    @Test
    public void twelveStepSyntheticWalkConfirmsAfter20LobesAndReportsAccurateTotal() {
        AccelerometerDspFrontEnd dsp = new AccelerometerDspFrontEnd(50, true);
        int[] totalSteps = {0};
        long[] totalDurationMs = {0L};
        List<Integer> emissions = new ArrayList<>();

        StandardStepEngine engine = new StandardStepEngine((steps, durationMs) -> {
            emissions.add(steps);
            totalSteps[0] += steps;
            totalDurationMs[0] += durationMs;
        });
        dsp.setLobeListener(engine);

        // Feed 12 full walking cycles at 1.8 Hz (each cycle = ~555.6 ms -> 6.67 s) + 1 trailing half-cycle to flush final lobe
        double freqHz = 1.8;
        long tsNs = 1_000_000_000L;
        int samples = (int) Math.round((12.5 / freqHz) * 1000.0 / 21.0);
        for (int i = 0; i <= samples; i++) {
            double tSec = (i * 21.0) / 1000.0;
            double z = 9.81 + 2.6 * Math.sin(2.0 * Math.PI * freqHz * tSec);
            dsp.onRawSample(0.2, -0.1, z, tsNs + i * 21_000_000L);
        }

        assertEquals(StandardStepEngine.State.WALKING, engine.getState());
        assertFalseOrNotEmpty(emissions);
        assertTrue("Initial confirmed batch should be >= 8 steps, got " + emissions.get(0), emissions.get(0) >= 8);
        assertTrue("12-step synthetic walk should emit 11..13 steps, got " + totalSteps[0],
                totalSteps[0] >= 11 && totalSteps[0] <= 13);
        assertTrue("Active duration should be positive and clamped <= 1500 ms/step",
                totalDurationMs[0] > 0L && totalDurationMs[0] <= totalSteps[0] * 1_500L);
    }

    @Test
    public void threeStepPocketBumpIsRejectedWithZeroSteps() {
        int[] totalSteps = {0};
        StandardStepEngine engine = new StandardStepEngine((steps, durationMs) -> totalSteps[0] += steps);

        // 3 steps = 6 alternating lobes -> far below 20-lobe confirmation window
        long t = 0L;
        for (int i = 0; i < 6; i++) {
            engine.onLobe(makeWalkingLobe(i, t, 275L, 0.2, 0.3, 9.8));
            t += 275L;
        }

        assertEquals(0, totalSteps[0]);
        assertEquals(StandardStepEngine.State.CONFIRMING, engine.getState());
    }

    @Test
    public void erraticPhoneShakingRejectedByOrientationDriftGate() {
        int[] totalSteps = {0};
        StandardStepEngine engine = new StandardStepEngine((steps, durationMs) -> totalSteps[0] += steps);

        // 24 alternating lobes with rhythmic timing, but rotating phone wildly across all 3 axes at lag 4
        double[][] orientations = {
                {9.5, 0.0, 0.0},
                {0.0, 9.5, 0.0},
                {0.0, 0.0, 9.5},
                {-9.5, 0.0, 0.0},
                {0.0, -9.5, 0.0},
                {0.0, 0.0, -9.5}
        };
        long t = 0L;
        List<HalfWaveLobe> sample20 = new ArrayList<>();
        for (int i = 0; i < 24; i++) {
            double[] o = orientations[i % orientations.length];
            HalfWaveLobe lobe = makeWalkingLobe(i, t, 275L, o[0], o[1], o[2]);
            if (i < 20) {
                sample20.add(lobe);
            }
            engine.onLobe(lobe);
            t += 275L;
        }

        assertTrue("Expected orientation drift penalty >= 35",
                StandardStepEngine.computeOrientationDriftPenalty(sample20) >= 35);
        assertEquals(0, totalSteps[0]);
        assertEquals(StandardStepEngine.State.CONFIRMING, engine.getState());
    }

    @Test
    public void walkingExitsBackToConfirmingAfterFourMissedLobes() {
        int[] totalSteps = {0};
        StandardStepEngine engine = new StandardStepEngine((steps, durationMs) -> totalSteps[0] += steps);

        long t = 0L;
        // 20 clean walking lobes -> enters WALKING
        for (int i = 0; i < 20; i++) {
            engine.onLobe(makeWalkingLobe(i, t, 275L, 0.1, 0.2, 9.8));
            t += 275L;
        }
        assertEquals(StandardStepEngine.State.WALKING, engine.getState());
        int stepsAtConfirm = totalSteps[0];
        assertEquals(10, stepsAtConfirm);

        // Feed 4 bad/missed lobes (same polarity + tiny amplitude + huge gap -> penalty >> 220)
        for (int m = 0; m < 4; m++) {
            t += 1_200L;
            HalfWaveLobe bad = new HalfWaveLobe(true, -0.1, t, t + 20L, t + 40L, 3, 0, 0.1, 0.2, 9.8, false);
            engine.onLobe(bad);
        }

        assertEquals(StandardStepEngine.State.CONFIRMING, engine.getState());
        assertEquals(StandardStepEngine.RETAINED_LOBES_ON_EXIT, engine.getBufferSize());
        assertEquals(stepsAtConfirm, totalSteps[0]);
    }

    @Test
    public void sleepExtrapolationTriggersWithinTwoSecondsOfWake() {
        int[] totalStepsWithSleep = {0};
        StandardStepEngine engineWithSleep = new StandardStepEngine((steps, durationMs) -> totalStepsWithSleep[0] += steps);
        engineWithSleep.setSleepCorrectionEnabled(true);
        // Woke up at t = 10,000 ms after a 10,000 ms sleep; walk begins at t = 11,000 ms (delay = 1,000 ms <= 2,000 ms)
        engineWithSleep.notifyWakeFromSleep(10_000L, 10_000L);

        long t = 11_000L;
        for (int i = 0; i < 20; i++) {
            engineWithSleep.onLobe(makeWalkingLobe(i, t, 275L, 0.1, 0.2, 9.8));
            t += 275L;
        }

        // Baseline 20 lobes = 10 steps; half of 10s sleep = 5,000 ms / ~550 ms/step = ~9 extra steps
        assertTrue("Expected extrapolated steps > 10, got " + totalStepsWithSleep[0], totalStepsWithSleep[0] > 10);

        // If walk starts > 2,000 ms after wake, extrapolation must NOT trigger
        int[] totalStepsLateWake = {0};
        StandardStepEngine engineLate = new StandardStepEngine((steps, durationMs) -> totalStepsLateWake[0] += steps);
        engineLate.setSleepCorrectionEnabled(true);
        engineLate.notifyWakeFromSleep(10_000L, 10_000L);

        t = 13_000L; // 3,000 ms after wake > 2,000 ms
        for (int i = 0; i < 20; i++) {
            engineLate.onLobe(makeWalkingLobe(i, t, 275L, 0.1, 0.2, 9.8));
            t += 275L;
        }
        assertEquals(10, totalStepsLateWake[0]);
    }

    @Test
    public void rhythmPenaltyScorerRespectsThresholdsAndFactors() {
        HalfWaveLobe l0 = makeWalkingLobe(0, 0L, 275L, 0.1, 0.2, 9.8);
        HalfWaveLobe l1 = makeWalkingLobe(1, 275L, 275L, 0.1, 0.2, 9.8);
        HalfWaveLobe l2 = makeWalkingLobe(2, 550L, 275L, 0.1, 0.2, 9.8);

        int cleanPenalty = StandardStepEngine.computeRhythmPenalty(l2, l1, l0, 550.0);
        assertEquals(0, cleanPenalty);
        assertTrue(StandardStepEngine.isPenaltyAccepted(cleanPenalty, true));

        // Same-polarity lobe immediately receives +250 -> rejected (> 220)
        HalfWaveLobe samePolarity = new HalfWaveLobe(true, -1.6, 550L, 667L, 785L, 10, 6, 0.1, 0.2, 9.8, false);
        int samePolPenalty = StandardStepEngine.computeRhythmPenalty(samePolarity, l1, l0, 550.0);
        assertTrue(samePolPenalty >= 250);
        assertTrue(!StandardStepEngine.isPenaltyAccepted(samePolPenalty, true));
    }

    private static void assertFalseOrNotEmpty(List<?> list) {
        assertTrue("Expected at least one step emission", !list.isEmpty());
    }
}
