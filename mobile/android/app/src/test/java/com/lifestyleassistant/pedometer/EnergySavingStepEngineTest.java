package com.lifestyleassistant.pedometer;

import org.junit.Test;

import java.util.ArrayList;
import java.util.List;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * JVM unit tests for {@link EnergySavingStepEngine} (5 Hz mode, SPEC §3.4 & §8.1).
 */
public class EnergySavingStepEngineTest {

    @Test
    public void fourTierPassConditionMatchesSpecExactly() {
        assertTrue(EnergySavingStepEngine.meetsPassCondition(9, 16));
        assertFalse(EnergySavingStepEngine.meetsPassCondition(9, 15));

        assertTrue(EnergySavingStepEngine.meetsPassCondition(8, 20));
        assertFalse(EnergySavingStepEngine.meetsPassCondition(8, 19));

        assertTrue(EnergySavingStepEngine.meetsPassCondition(7, 21));
        assertFalse(EnergySavingStepEngine.meetsPassCondition(7, 20));

        assertTrue(EnergySavingStepEngine.meetsPassCondition(6, 30));
        assertFalse(EnergySavingStepEngine.meetsPassCondition(6, 29));
        assertFalse(EnergySavingStepEngine.meetsPassCondition(5, 40));
    }

    @Test
    public void quietStreamTriggersIdleSignalAfterMoreThan30Ticks() {
        EnergySavingStepEngine engine = new EnergySavingStepEngine(50, null);

        // 30 quiet ticks -> not yet strictly > 30
        for (int i = 0; i < 30; i++) {
            engine.onTick(0.01, -0.01, 9.81, i * 200L);
        }
        assertEquals(EnergySavingStepEngine.Stage.IDLE_GATE, engine.getStage());
        assertFalse("Should not signal idle until strictly > 30 ticks", engine.isIdle());

        // 31st quiet tick -> idle == true
        engine.onTick(0.01, -0.01, 9.81, 30 * 200L);
        assertTrue("Should signal idle after > 30 quiet ticks", engine.isIdle());
    }

    @Test
    public void idleGateWakesOnTwoActiveAxesAndReplaysBuffer() {
        EnergySavingStepEngine engine = new EnergySavingStepEngine(50, null);

        // 15 quiet ticks followed by brisk 2-axis walking oscillation (X and Z)
        long tMs = 0L;
        for (int i = 0; i < 15; i++) {
            engine.onTick(0.0, 0.0, 9.81, tMs);
            tMs += 200L;
        }
        assertEquals(EnergySavingStepEngine.Stage.IDLE_GATE, engine.getStage());

        // Feed 1.6 Hz walking signal on X (+-2.2) and Z (+-2.8) at 5 Hz (200 ms)
        boolean woke = false;
        for (int i = 0; i < 30; i++) {
            double tSec = tMs / 1000.0;
            double x = 2.2 * Math.sin(2.0 * Math.PI * 1.6 * tSec);
            double y = 0.2 * Math.cos(2.0 * Math.PI * 1.6 * tSec);
            double z = 9.81 + 2.8 * Math.sin(2.0 * Math.PI * 1.6 * tSec);
            engine.onTick(x, y, z, tMs);
            tMs += 200L;
            if (engine.getStage() == EnergySavingStepEngine.Stage.CADENCE) {
                woke = true;
                break;
            }
        }

        assertTrue("Idle gate must wake to CADENCE when >= 2 axes exceed threshold", woke);
        assertFalse(engine.isIdle());
        assertTrue("Should replay buffered samples on wake (expected >= 16, got " + engine.getLastReplayedCount() + ")",
                engine.getLastReplayedCount() >= 16 && engine.getLastReplayedCount() <= 30);
    }

    @Test
    public void cadenceDetectorConfirmsAfterThreePassingWindowsTracksActiveStepsAndResetsAfterTwoFails() {
        List<Integer> emissions = new ArrayList<>();
        int[] totalSteps = {0};
        long[] totalDurationMs = {0L};

        EnergySavingStepEngine engine = new EnergySavingStepEngine(50, (steps, durationMs) -> {
            emissions.add(steps);
            totalSteps[0] += steps;
            totalDurationMs[0] += durationMs;
        });

        // Feed 16 seconds of steady 1.5 Hz 2-axis walking at 5 Hz (80 samples)
        long tMs = 0L;
        double freqHz = 1.5;
        for (int i = 0; i < 80; i++) {
            double tSec = tMs / 1000.0;
            double x = 2.4 * Math.sin(2.0 * Math.PI * freqHz * tSec);
            double y = 1.8 * Math.sin(2.0 * Math.PI * freqHz * tSec + 0.4);
            double z = 9.81 + 2.8 * Math.sin(2.0 * Math.PI * freqHz * tSec);
            engine.onTick(x, y, z, tMs);
            tMs += 200L;
        }

        assertEquals(EnergySavingStepEngine.Stage.CADENCE, engine.getStage());
        assertTrue("Engine should confirm walking during sustained 5 Hz walking", engine.isWalkingConfirmed());
        assertTrue("Expected initial batch emission + active +1 emissions, got " + emissions,
                emissions.size() >= 3);
        assertTrue("Initial batch should be (S_sum+1)/2 + 3 >= 6, got " + emissions.get(0),
                emissions.get(0) >= 6);
        assertEquals("Active tracking should emit +1 per passing cycle", Integer.valueOf(1), emissions.get(emissions.size() - 1));
        assertTrue("Total steps should be reasonable for 16s walking, got " + totalSteps[0],
                totalSteps[0] >= 12 && totalSteps[0] <= 32);
        assertTrue("Duration must be clamped <= 1500 ms/step",
                totalDurationMs[0] > 0L && totalDurationMs[0] <= totalSteps[0] * 1_500L);

        // Now stop walking completely -> feed 6 seconds (30 ticks) of stillness
        // 2 consecutive failing windows (~3.2s) must reset back to IDLE_GATE
        for (int i = 0; i < 30; i++) {
            engine.onTick(0.0, 0.0, 9.81, tMs);
            tMs += 200L;
        }

        assertEquals("Should return to IDLE_GATE after 2 consecutive failing windows",
                EnergySavingStepEngine.Stage.IDLE_GATE, engine.getStage());
        assertFalse(engine.isWalkingConfirmed());
    }

    @Test
    public void singleAxisOscillationDoesNotWakeIdleGate() {
        EnergySavingStepEngine engine = new EnergySavingStepEngine(50, null);

        // Only Z oscillates strongly; X and Y stay completely flat -> only 1 active axis (< 2)
        long tMs = 0L;
        for (int i = 0; i < 40; i++) {
            double tSec = tMs / 1000.0;
            double z = 9.81 + 3.0 * Math.sin(2.0 * Math.PI * 1.5 * tSec);
            engine.onTick(0.0, 0.0, z, tMs);
            tMs += 200L;
        }

        assertEquals(EnergySavingStepEngine.Stage.IDLE_GATE, engine.getStage());
    }
}
