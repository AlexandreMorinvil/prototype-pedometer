package com.lifestyleassistant.pedometer;

import org.junit.Test;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

/**
 * Pure JVM JUnit 4 unit tests for {@link GpsPointFilter}.
 */
public class GpsPointFilterTest {

    private static GpsPointFilter.RawFix fix(
            long tsMs,
            double lat,
            double lon,
            float accM,
            float speedMps
    ) {
        return new GpsPointFilter.RawFix(tsMs, tsMs * 1_000_000L, lat, lon, 15.0, accM, speedMps);
    }

    @Test
    public void rejectsPoorAccuracyAndAllowsWarmupFallbackAfter15Seconds() {
        GpsPointFilter filter = new GpsPointFilter();
        long t0 = 1_700_000_000_000L;

        // 42m accuracy within first 15s -> rejected
        GpsPointFilter.FilterResult r1 = filter.filter(fix(t0, 37.7749, -122.4194, 42.0f, 1.0f), 0, 5_000L);
        assertFalse(r1.accepted);
        assertEquals(GpsPointFilter.REJECT_POOR_ACCURACY, r1.rejectReason);

        // 48m accuracy even after 20s -> still rejected (> 45m warmup ceiling)
        GpsPointFilter.FilterResult r2 = filter.filter(fix(t0 + 20_000L, 37.7749, -122.4194, 48.0f, 1.0f), 0, 20_000L);
        assertFalse(r2.accepted);
        assertEquals(GpsPointFilter.REJECT_POOR_ACCURACY, r2.rejectReason);

        // 42m accuracy after 16s for first lock -> accepted as lowConfidence
        GpsPointFilter.FilterResult r3 = filter.filter(fix(t0 + 16_000L, 37.7749, -122.4194, 42.0f, 1.0f), 5, 16_000L);
        assertTrue(r3.accepted);
        assertTrue(r3.lowConfidence);
        assertNotNull(r3.point);
        assertEquals(0.0, r3.segmentDistanceM, 1e-6);
    }

    @Test
    public void enforcesTimestampMonotonicity() {
        GpsPointFilter filter = new GpsPointFilter();
        long t0 = 1_700_000_000_000L;

        GpsPointFilter.FilterResult first = filter.filter(fix(t0, 37.7749, -122.4194, 6.0f, 1.2f), 0, 1_000L);
        assertTrue(first.accepted);

        // Equal timestamp -> rejected
        GpsPointFilter.FilterResult dup = filter.filter(fix(t0, 37.7750, -122.4194, 6.0f, 1.2f), 10, 1_000L);
        assertFalse(dup.accepted);
        assertEquals(GpsPointFilter.REJECT_STALE_TIMESTAMP, dup.rejectReason);

        // Earlier timestamp -> rejected
        GpsPointFilter.FilterResult older = filter.filter(fix(t0 - 1_000L, 37.7751, -122.4194, 6.0f, 1.2f), 15, 2_000L);
        assertFalse(older.accepted);
        assertEquals(GpsPointFilter.REJECT_STALE_TIMESTAMP, older.rejectReason);
    }

    @Test
    public void rejectsTeleportSpikesAndRecoversAfterTunnelExitWithTwoConsistentFixes() {
        GpsPointFilter filter = new GpsPointFilter();
        long t0 = 1_700_000_000_000L;

        assertTrue(filter.filter(fix(t0, 37.7749, -122.4194, 5.0f, 1.4f), 0, 1_000L).accepted);

        // Single teleport jump ~555m north in 3s (~185 m/s >> 12 m/s) -> rejected
        GpsPointFilter.FilterResult spike = filter.filter(
                fix(t0 + 3_000L, 37.7799, -122.4194, 6.0f, 1.4f), 10, 4_000L
        );
        assertFalse(spike.accepted);
        assertEquals(GpsPointFilter.REJECT_SPEED_SPIKE, spike.rejectReason);

        // Next fix returns to real walking location (~6.6m north in 5s = 1.33 m/s) -> accepted normally
        GpsPointFilter.FilterResult normal = filter.filter(
                fix(t0 + 5_000L, 37.77496, -122.4194, 5.0f, 1.3f), 12, 6_000L
        );
        assertTrue(normal.accepted);
        assertFalse(normal.segmentBreak);
        assertTrue(normal.segmentDistanceM > 5.0 && normal.segmentDistanceM < 10.0);

        // Now simulate exiting a tunnel: GPS re-acquires ~330m north with 2 consecutive consistent fixes
        GpsPointFilter.FilterResult exit1 = filter.filter(
                fix(t0 + 10_000L, 37.77800, -122.4194, 8.0f, 1.5f), 22, 11_000L
        );
        assertFalse("First jump fix held as candidate", exit1.accepted);
        assertEquals(GpsPointFilter.REJECT_SPEED_SPIKE, exit1.rejectReason);

        // 4 seconds later, moved ~6m from exit1 (1.5 m/s <= 12 m/s) -> corroborated!
        GpsPointFilter.FilterResult exit2 = filter.filter(
                fix(t0 + 14_000L, 37.778054, -122.4194, 7.0f, 1.5f), 30, 15_000L
        );
        assertTrue("Second consistent fix corroborates tunnel exit", exit2.accepted);
        assertTrue("Corroborated jump breaks segment to avoid inflating fake teleport distance", exit2.segmentBreak);
        assertEquals(0.0, exit2.segmentDistanceM, 1e-6);
    }

    @Test
    public void suppressesIndoorStationarySpiderwebDriftWhenStepsAreZero() {
        GpsPointFilter filter = new GpsPointFilter();
        long t0 = 1_700_000_000_000L;

        // Initial lock at step 50
        assertTrue(filter.filter(fix(t0, 37.77490, -122.41940, 8.0f, 0.0f), 50, 1_000L).accepted);

        // Standing indoors / crosswalk: dSteps == 0, GPS drifts ~9m (< max(12m, 8*1.1=8.8m))
        GpsPointFilter.FilterResult drift1 = filter.filter(
                fix(t0 + 5_000L, 37.77498, -122.41940, 8.0f, 0.2f), 50, 6_000L
        );
        assertFalse(drift1.accepted);
        assertEquals(GpsPointFilter.REJECT_STATIONARY_DRIFT, drift1.rejectReason);

        // Worse accuracy (20m) -> drift threshold = max(12, 22) = 22m; 18m jump with 0 steps suppressed!
        GpsPointFilter.FilterResult drift2 = filter.filter(
                fix(t0 + 10_000L, 37.77506, -122.41940, 20.0f, 0.3f), 50, 11_000L
        );
        assertFalse(drift2.accepted);
        assertEquals(GpsPointFilter.REJECT_STATIONARY_DRIFT, drift2.rejectReason);

        // Now user actually walks (dSteps = 12, moved ~9m) -> accepted!
        GpsPointFilter.FilterResult walking = filter.filter(
                fix(t0 + 16_000L, 37.77498, -122.41940, 8.0f, 1.5f), 62, 17_000L
        );
        assertTrue(walking.accepted);
        assertTrue(walking.segmentDistanceM >= 8.0);
        assertEquals(62, walking.point.cumSteps);
    }

    @Test
    public void adaptiveCadenceRecordsSlowTurnsAndThrottlesTinyJitter() {
        GpsPointFilter filter = new GpsPointFilter();
        long t0 = 1_700_000_000_000L;

        assertTrue(filter.filter(fix(t0, 37.77490, -122.41940, 5.0f, 1.0f), 0, 1_000L).accepted);

        // Only 2m moved in 2s with 2 steps -> throttled
        GpsPointFilter.FilterResult throttled = filter.filter(
                fix(t0 + 2_000L, 37.774918, -122.41940, 5.0f, 1.0f), 2, 3_000L
        );
        assertFalse(throttled.accepted);
        assertEquals(GpsPointFilter.REJECT_CADENCE_THROTTLE, throttled.rejectReason);

        // Tight slow turn: only 3m displacement, but dt >= 5s AND dSteps >= 4 -> accepted!
        GpsPointFilter.FilterResult slowTurn = filter.filter(
                fix(t0 + 6_000L, 37.774927, -122.41940, 5.0f, 0.6f), 6, 7_000L
        );
        assertTrue(slowTurn.accepted);
        assertNull(slowTurn.rejectReason);
        assertEquals(6, slowTurn.point.cumSteps);
    }

    @Test
    public void pauseBoundaryPreventsTransitJumpDistanceAndMarksSegmentBreak() {
        GpsPointFilter filter = new GpsPointFilter();
        long t0 = 1_700_000_000_000L;

        assertTrue(filter.filter(fix(t0, 37.77490, -122.41940, 5.0f, 1.4f), 0, 1_000L).accepted);
        GpsPointFilter.FilterResult step1 = filter.filter(
                fix(t0 + 5_000L, 37.77497, -122.41940, 5.0f, 1.5f), 10, 6_000L
        );
        assertTrue(step1.accepted);
        assertFalse(step1.segmentBreak);

        // User pauses walk, rides a bus 5 km away, then resumes 10 minutes later
        filter.markPauseBoundary();

        GpsPointFilter.FilterResult resumed = filter.filter(
                fix(t0 + 605_000L, 37.82000, -122.41940, 6.0f, 1.2f), 10, 6_000L
        );
        assertTrue(resumed.accepted);
        assertTrue(resumed.segmentBreak);
        assertTrue(resumed.point.segmentBreak);
        assertEquals("Paused transit jump must add 0.0m distance", 0.0, resumed.segmentDistanceM, 1e-6);

        // Walking after resume resumes normal distance accumulation
        GpsPointFilter.FilterResult afterResume = filter.filter(
                fix(t0 + 610_000L, 37.82007, -122.41940, 5.0f, 1.5f), 20, 11_000L
        );
        assertTrue(afterResume.accepted);
        assertFalse(afterResume.segmentBreak);
        assertTrue(afterResume.segmentDistanceM > 6.0 && afterResume.segmentDistanceM < 10.0);
    }
}
