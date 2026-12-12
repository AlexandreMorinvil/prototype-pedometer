package com.lifestyleassistant.pedometer;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * JVM unit tests for {@link HardwareStepProcessor} (SPEC §3.5 & §8.1).
 */
public class HardwareStepProcessorTest {

    @Test
    public void initialBaselineReturnsZeroDeltaAndRequestsPersist() {
        HardwareStepProcessor proc = new HardwareStepProcessor();
        assertFalse(proc.isInitialized());

        HardwareStepProcessor.StepResult r = proc.onStepCounterEvent(5_000L, 100_000L);
        assertEquals(0, r.deltaSteps);
        assertEquals(0L, r.durationMs);
        assertTrue(r.needsPersist);
        assertTrue(r.wasBaselineInit);
        assertFalse(r.wasCounterReset);
        assertTrue(proc.isInitialized());
        assertEquals(5_000L, proc.getLastRawCount());
    }

    @Test
    public void normalIncrementCreditsDirectDurationAndCheckpointsAt20Steps() {
        HardwareStepProcessor proc = new HardwareStepProcessor();
        proc.onStepCounterEvent(1_000L, 10_000L);

        // +10 steps in 5,500 ms (550 ms/step <= 1,500 ms/step)
        HardwareStepProcessor.StepResult r1 = proc.onStepCounterEvent(1_010L, 15_500L);
        assertEquals(10, r1.deltaSteps);
        assertEquals(5_500L, r1.durationMs);
        assertFalse(r1.shouldCheckpoint);

        // +10 more steps in 6,000 ms -> cumulative persisted delta = 20 -> checkpoint!
        HardwareStepProcessor.StepResult r2 = proc.onStepCounterEvent(1_020L, 21_500L);
        assertEquals(10, r2.deltaSteps);
        assertEquals(6_000L, r2.durationMs);
        assertTrue(r2.shouldCheckpoint);
        assertTrue(r2.needsPersist);
    }

    @Test
    public void delayedBatchDefersAndFlushesProportionallyOrAtOver20Steps() {
        // Case A: Deferred batch flushes at 600 ms/step once deferredSteps > 20
        HardwareStepProcessor procA = new HardwareStepProcessor();
        procA.onStepCounterEvent(100L, 1_000L);

        // +10 steps after 60,000 ms (6,000 ms/step > 1,500) -> deferred = 10, duration = 0
        HardwareStepProcessor.StepResult a1 = procA.onStepCounterEvent(110L, 61_000L);
        assertEquals(10, a1.deltaSteps);
        assertEquals(0L, a1.durationMs);
        assertEquals(10L, procA.getDeferredSteps());

        // +11 more steps after another 60,000 ms -> deferred = 21 (> 20) -> flush 21 * 600 = 12,600 ms
        HardwareStepProcessor.StepResult a2 = procA.onStepCounterEvent(121L, 121_000L);
        assertEquals(11, a2.deltaSteps);
        assertEquals(21L * 600L, a2.durationMs);
        assertEquals(0L, procA.getDeferredSteps());
        assertTrue(a2.shouldCheckpoint);

        // Case B: Deferred batch flushes proportionally when a timely batch arrives
        HardwareStepProcessor procB = new HardwareStepProcessor();
        procB.onStepCounterEvent(200L, 1_000L);

        // +10 steps delayed (60s) -> deferred = 10
        HardwareStepProcessor.StepResult b1 = procB.onStepCounterEvent(210L, 61_000L);
        assertEquals(0L, b1.durationMs);
        assertEquals(10L, procB.getDeferredSteps());

        // +5 timely steps in 2,500 ms (500 ms/step) -> credits 2,500 + (2,500 / 5) * 10 = 7,500 ms
        HardwareStepProcessor.StepResult b2 = procB.onStepCounterEvent(215L, 63_500L);
        assertEquals(5, b2.deltaSteps);
        assertEquals(7_500L, b2.durationMs);
        assertEquals(0L, procB.getDeferredSteps());
    }

    @Test
    public void midSessionCounterResetReBaselinesCleanlyWithoutStalling() {
        HardwareStepProcessor proc = new HardwareStepProcessor();
        proc.onStepCounterEvent(5_000L, 100_000L);
        proc.onStepCounterEvent(5_025L, 115_000L);

        // Sensor hub restarts and counter drops to 12 (< 5,025)
        HardwareStepProcessor.StepResult resetRes = proc.onStepCounterEvent(12L, 130_000L, 580L);
        assertTrue(resetRes.wasCounterReset);
        assertTrue(resetRes.needsPersist);
        assertEquals(12, resetRes.deltaSteps);
        assertEquals(12L * 580L, resetRes.durationMs);
        assertEquals(12L, proc.getLastRawCount());

        // Next increment from 12 -> 17 must be counted immediately (NOT stalled waiting for 5,025!)
        HardwareStepProcessor.StepResult nextRes = proc.onStepCounterEvent(17L, 133_000L, 580L);
        assertFalse(nextRes.wasCounterReset);
        assertEquals(5, nextRes.deltaSteps);
        assertEquals(3_000L, nextRes.durationMs);
        assertEquals(17L, proc.getLastRawCount());
    }

    @Test
    public void midSessionCounterResetToZeroCreditsZeroAndRecovers() {
        HardwareStepProcessor proc = new HardwareStepProcessor();
        proc.onStepCounterEvent(2_000L, 10_000L);

        HardwareStepProcessor.StepResult resetZero = proc.onStepCounterEvent(0L, 20_000L, 600L);
        assertTrue(resetZero.wasCounterReset);
        assertTrue(resetZero.needsPersist);
        assertEquals(0, resetZero.deltaSteps);
        assertEquals(0L, resetZero.durationMs);

        HardwareStepProcessor.StepResult afterZero = proc.onStepCounterEvent(4L, 22_000L, 600L);
        assertEquals(4, afterZero.deltaSteps);
        assertEquals(2_000L, afterZero.durationMs);
    }

    @Test
    public void stepDetectorCreditsDeltaWithinBoundOrFallsBackTo600Ms() {
        HardwareStepProcessor proc = new HardwareStepProcessor();

        // First detector event -> 600 ms fallback
        HardwareStepProcessor.StepResult d1 = proc.onStepDetectorEvent(10_000L);
        assertEquals(1, d1.deltaSteps);
        assertEquals(600L, d1.durationMs);

        // Second event 520 ms later (<= 1,500 ms) -> credits 520 ms
        HardwareStepProcessor.StepResult d2 = proc.onStepDetectorEvent(10_520L);
        assertEquals(1, d2.deltaSteps);
        assertEquals(520L, d2.durationMs);

        // Third event 5,000 ms later (> 1,500 ms) -> falls back to 600 ms
        HardwareStepProcessor.StepResult d3 = proc.onStepDetectorEvent(15_520L);
        assertEquals(1, d3.deltaSteps);
        assertEquals(600L, d3.durationMs);

        // Backward wall-clock jump -> falls back to 600 ms (never negative!)
        HardwareStepProcessor.StepResult d4 = proc.onStepDetectorEvent(14_000L);
        assertEquals(1, d4.deltaSteps);
        assertEquals(600L, d4.durationMs);
    }
}
