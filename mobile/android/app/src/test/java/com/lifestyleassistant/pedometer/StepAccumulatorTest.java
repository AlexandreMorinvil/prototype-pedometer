package com.lifestyleassistant.pedometer;

import org.junit.Test;

import java.util.ArrayList;
import java.util.Calendar;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

/**
 * Pure JVM JUnit 4 unit tests for {@link StepAccumulator} (SPEC §4.2 & §5.1).
 */
public class StepAccumulatorTest {

    private static final TimeZone UTC = TimeZone.getTimeZone("UTC");

    /** In-memory fake Storage capturing all DB writes, minute writes, day creations, and pruning calls. */
    private static final class FakeStorage implements StepAccumulator.Storage {
        final Map<Integer, int[]> stepsByDate = new HashMap<>();
        final Map<Integer, long[]> durByDate = new HashMap<>();
        final Map<Integer, Map<Integer, int[]>> minuteByDate = new HashMap<>();
        final List<String> writeLog = new ArrayList<>();
        final List<String> minuteWriteLog = new ArrayList<>();
        final List<Integer> ensuredDates = new ArrayList<>();
        final List<Integer> prunedTodayDates = new ArrayList<>();

        @Override
        public void addHourlyDelta(int dateInt, int hour, long deltaSteps, long deltaDurationMs) {
            ensureDayRows(dateInt);
            stepsByDate.get(dateInt)[hour] += (int) deltaSteps;
            durByDate.get(dateInt)[hour] += deltaDurationMs;
            writeLog.add(dateInt + ":h" + hour + ":+" + deltaSteps + ":+" + deltaDurationMs);
        }

        @Override
        public void addMinuteDelta(int dateInt, int minuteOfDay, long deltaSteps, long deltaDurationMs) {
            if (!minuteByDate.containsKey(dateInt)) {
                minuteByDate.put(dateInt, new HashMap<>());
            }
            Map<Integer, int[]> dayMins = minuteByDate.get(dateInt);
            int[] cur = dayMins.get(minuteOfDay);
            if (cur == null) {
                cur = new int[]{0, 0};
                dayMins.put(minuteOfDay, cur);
            }
            cur[0] += (int) deltaSteps;
            cur[1] += (int) deltaDurationMs;
            minuteWriteLog.add(dateInt + ":m" + minuteOfDay + ":+" + deltaSteps + ":+" + deltaDurationMs);
        }

        @Override
        public void ensureDayRows(int dateInt) {
            ensuredDates.add(dateInt);
            if (!stepsByDate.containsKey(dateInt)) {
                stepsByDate.put(dateInt, new int[24]);
                durByDate.put(dateInt, new long[24]);
            }
        }

        @Override
        public void pruneZeroStepPastDays(int todayDateInt) {
            prunedTodayDates.add(todayDateInt);
            List<Integer> toRemove = new ArrayList<>();
            for (Map.Entry<Integer, int[]> entry : stepsByDate.entrySet()) {
                if (entry.getKey() == todayDateInt) {
                    continue;
                }
                int sum = 0;
                for (int s : entry.getValue()) {
                    sum += s;
                }
                if (sum <= 0) {
                    toRemove.add(entry.getKey());
                }
            }
            for (Integer d : toRemove) {
                stepsByDate.remove(d);
                durByDate.remove(d);
            }
        }

        @Override
        public StepAccumulator.DaySnapshot loadDay(int dateInt) {
            int[] s = stepsByDate.get(dateInt);
            long[] d = durByDate.get(dateInt);
            if (s == null || d == null) {
                return null;
            }
            return new StepAccumulator.DaySnapshot(dateInt, s, d);
        }

        void replaceDay(int dateInt, int[] steps24, long[] dur24) {
            stepsByDate.put(dateInt, steps24.clone());
            durByDate.put(dateInt, dur24.clone());
        }
    }

    private static final class RecordingListener implements StepAccumulator.Listener {
        final List<StepAccumulator.Snapshot> updates = new ArrayList<>();
        final List<Integer> dateChanges = new ArrayList<>();
        final List<StepAccumulator.Snapshot> checkpoints = new ArrayList<>();

        @Override
        public void onStepUpdate(StepAccumulator.Snapshot snapshot) {
            updates.add(snapshot);
        }

        @Override
        public void onDateChanged(int newDateInt) {
            dateChanges.add(newDateInt);
        }

        @Override
        public void onCheckpointFlushed(StepAccumulator.Snapshot snapshot) {
            checkpoints.add(snapshot);
        }
    }

    private static long utcMillis(int year, int month1Based, int day, int hour, int minute, int second) {
        Calendar cal = Calendar.getInstance(UTC);
        cal.clear();
        cal.set(year, month1Based - 1, day, hour, minute, second);
        return cal.getTimeInMillis();
    }

    @Test
    public void checkpointsAt20StepsAndFlushesExplicitly() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        long t0 = utcMillis(2026, 12, 12, 9, 10, 0);

        StepAccumulator acc = new StepAccumulator(storage, listener, t0, UTC);
        assertEquals(20261212, acc.getActiveDateInt());
        assertEquals(9, acc.getActiveHour());
        assertTrue(storage.writeLog.isEmpty());

        // Add 19 steps -> buffered in memory, NOT yet persisted
        StepAccumulator.Snapshot s1 = acc.addSteps(19, 11_400L, t0 + 15_000L);
        assertEquals(19, s1.todaySteps);
        assertEquals(19, s1.pendingSteps);
        assertEquals(19, s1.hourlySteps[9]);
        assertTrue(storage.writeLog.isEmpty());
        assertTrue(listener.checkpoints.isEmpty());

        // Add 1 more step -> reaches 20 -> triggers DB checkpoint!
        StepAccumulator.Snapshot s2 = acc.addSteps(1, 600L, t0 + 16_000L);
        assertEquals(20, s2.todaySteps);
        assertEquals(12_000L, s2.todayDurationMs);
        assertEquals(0, s2.pendingSteps);
        assertEquals(0L, s2.pendingDurationMs);
        assertEquals(1, storage.writeLog.size());
        assertEquals("20261212:h9:+20:+12000", storage.writeLog.get(0));
        assertEquals(1, listener.checkpoints.size());

        // Add 7 more steps -> stays pending until explicit flush()
        acc.addSteps(7, 4_200L, t0 + 25_000L);
        assertEquals(7, acc.getPendingSteps());
        assertEquals(1, storage.writeLog.size());

        assertTrue(acc.flush());
        assertEquals(0, acc.getPendingSteps());
        assertEquals(2, storage.writeLog.size());
        assertEquals("20261212:h9:+7:+4200", storage.writeLog.get(1));
        assertEquals(27, storage.stepsByDate.get(20261212)[9]);

        // Second flush with no pending steps is a no-op
        assertFalse(acc.flush());
        assertEquals(2, storage.writeLog.size());
    }

    @Test
    public void hourlyRolloverFlushesPreviousHourAndStartsNextHour() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        long tHour14 = utcMillis(2026, 12, 12, 14, 58, 0);
        long tHour15 = utcMillis(2026, 12, 12, 15, 0, 5);

        StepAccumulator acc = new StepAccumulator(storage, listener, tHour14, UTC);
        acc.addSteps(12, 7_200L, tHour14 + 30_000L);
        assertTrue("Under 20 steps should remain pending before rollover", storage.writeLog.isEmpty());

        // Next event arrives in hour 15 -> must flush hour 14 first, then credit hour 15
        StepAccumulator.Snapshot snap = acc.addSteps(5, 3_000L, tHour15);
        assertEquals(20261212, snap.todayDateInt);
        assertEquals(15, snap.activeHour);
        assertEquals(17, snap.todaySteps);
        assertEquals(10_200L, snap.todayDurationMs);
        assertEquals(5, snap.hourSteps);
        assertEquals(3_000L, snap.hourDurationMs);
        assertEquals(12, snap.hourlySteps[14]);
        assertEquals(5, snap.hourlySteps[15]);
        assertEquals(5, snap.pendingSteps);

        // Verify hour 14 was flushed to storage and no date change was emitted
        assertEquals(1, storage.writeLog.size());
        assertEquals("20261212:h14:+12:+7200", storage.writeLog.get(0));
        assertTrue(listener.dateChanges.isEmpty());
    }

    @Test
    public void midnightRolloverFlushesHour23CreatesNewDayResetsTotalsAndNotifiesDateChanged() {
        FakeStorage storage = new FakeStorage();
        // Seed an older zero-step past day to verify pruning on midnight rollover
        storage.ensureDayRows(20261210);

        RecordingListener listener = new RecordingListener();
        long tDay1Hour23 = utcMillis(2026, 12, 12, 23, 55, 0);
        long tDay2Hour0 = utcMillis(2026, 12, 13, 0, 0, 1);

        StepAccumulator acc = new StepAccumulator(storage, listener, tDay1Hour23, UTC);
        acc.addSteps(14, 8_400L, tDay1Hour23 + 60_000L);
        assertEquals(14, acc.getTodaySteps());
        assertTrue(storage.writeLog.isEmpty());

        // Midnight tick with 0 steps (like ACTION_HOUR_TICK at 00:00:01)
        StepAccumulator.Snapshot snap = acc.addSteps(0, 0L, tDay2Hour0);

        // Hour 23 of Day 1 flushed to DB
        assertEquals(1, storage.writeLog.size());
        assertEquals("20261212:h23:+14:+8400", storage.writeLog.get(0));
        assertEquals(14, storage.stepsByDate.get(20261212)[23]);

        // 24 rows created for Day 2, empty 20261210 pruned, non-empty 20261212 retained
        assertTrue(storage.stepsByDate.containsKey(20261213));
        assertEquals(24, storage.stepsByDate.get(20261213).length);
        assertFalse(storage.stepsByDate.containsKey(20261210));
        assertTrue(storage.stepsByDate.containsKey(20261212));

        // Daily totals reset to 0 and onDateChanged emitted
        assertEquals(20261213, snap.todayDateInt);
        assertEquals(0, snap.activeHour);
        assertEquals(0, snap.todaySteps);
        assertEquals(0L, snap.todayDurationMs);
        assertEquals(1, listener.dateChanges.size());
        assertEquals(Integer.valueOf(20261213), listener.dateChanges.get(0));

        // New steps after midnight go into Day 2 hour 0
        StepAccumulator.Snapshot afterMidnight = acc.addSteps(6, 3_600L, tDay2Hour0 + 10_000L);
        assertEquals(6, afterMidnight.todaySteps);
        assertEquals(6, afterMidnight.hourlySteps[0]);
    }

    @Test
    public void backwardWallClockJumpNeverProducesNegativeDurationsOrSteps() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        long t10 = utcMillis(2026, 12, 12, 10, 30, 0);
        long t09 = utcMillis(2026, 12, 12, 9, 45, 0); // Clock jumped backward 45 min

        StepAccumulator acc = new StepAccumulator(storage, listener, t10, UTC);
        acc.addSteps(10, 6_000L, t10);

        // Negative deltaSteps / deltaDurationMs after backward clock jump must clamp to >= 0
        StepAccumulator.Snapshot snap = acc.addSteps(-5, -4_000L, t09);
        assertEquals(9, snap.activeHour);
        assertEquals(10, snap.todaySteps);
        assertEquals(6_000L, snap.todayDurationMs);
        assertEquals(0, snap.hourSteps);
        assertEquals(0L, snap.hourDurationMs);
        assertTrue(snap.todayDurationMs >= 0L);

        // Subsequent positive step with negative duration still clamps duration to 0
        StepAccumulator.Snapshot snap2 = acc.addSteps(4, -500L, t09 + 5_000L);
        assertEquals(14, snap2.todaySteps);
        assertEquals(6_000L, snap2.todayDurationMs);
        assertEquals(4, snap2.hourSteps);
        assertEquals(0L, snap2.hourDurationMs);
    }

    @Test
    public void reloadFromDbPreservesManualEditsOfToday() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        long t11 = utcMillis(2026, 12, 12, 11, 15, 0);

        StepAccumulator acc = new StepAccumulator(storage, listener, t11, UTC);
        // Walk 20 steps (checkpointed to DB), then 5 more (pending in memory)
        acc.addSteps(20, 12_000L, t11 + 15_000L);
        acc.addSteps(5, 3_000L, t11 + 20_000L);
        assertEquals(25, acc.getTodaySteps());
        assertEquals(5, acc.getPendingSteps());

        // User manually edits today's steps in the 24h Editor:
        // sets hour 8 = 500 steps (300_000 ms), hour 11 = 100 steps (60_000 ms)
        int[] editedSteps = new int[24];
        long[] editedDur = new long[24];
        editedSteps[8] = 500;
        editedDur[8] = 300_000L;
        editedSteps[11] = 100;
        editedDur[11] = 60_000L;
        storage.replaceDay(20261212, editedSteps, editedDur);

        // Service receives ACTION_EDIT_TODAY_RELOAD -> reloads from DB
        StepAccumulator.Snapshot reloaded = acc.reloadFromDb(20261212, 11);
        assertEquals(600, reloaded.todaySteps);
        assertEquals(360_000L, reloaded.todayDurationMs);
        assertEquals(100, reloaded.hourSteps);
        assertEquals(60_000L, reloaded.hourDurationMs);
        assertEquals(0, reloaded.pendingSteps);

        // User walks 20 new steps -> checkpoint adds ONLY +20 on top of the edited 100 (total 120 in hour 11, 620 today)
        StepAccumulator.Snapshot afterWalk = acc.addSteps(20, 12_000L, t11 + 40_000L);
        assertEquals(620, afterWalk.todaySteps);
        assertEquals(372_000L, afterWalk.todayDurationMs);
        assertEquals(120, afterWalk.hourSteps);
        assertEquals(500, storage.stepsByDate.get(20261212)[8]);
        assertEquals(120, storage.stepsByDate.get(20261212)[11]);
    }

    @Test
    public void sparseMinuteDualWriteAcrossMinuteHourAndMidnightRollovers() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        long t0 = utcMillis(2026, 12, 12, 23, 58, 10); // minute 1438

        StepAccumulator acc = new StepAccumulator(storage, listener, t0, UTC);
        assertEquals(1438, acc.getActiveMinute());

        // 10 steps in minute 1438 -> buffered in both hourly and minute pending
        acc.addSteps(10, 6_000L, t0 + 10_000L);
        assertTrue(storage.writeLog.isEmpty());
        assertTrue(storage.minuteWriteLog.isEmpty());

        // Next event arrives in minute 1439 (same hour 23) -> flushes minute 1438 immediately, hourly still pending
        long tMin1439 = utcMillis(2026, 12, 12, 23, 59, 5);
        acc.addSteps(6, 3_600L, tMin1439);
        assertTrue("Hourly under 20 steps stays buffered until rollover/checkpoint", storage.writeLog.isEmpty());
        assertEquals(1, storage.minuteWriteLog.size());
        assertEquals("20261212:m1438:+10:+6000", storage.minuteWriteLog.get(0));
        assertEquals(1439, acc.getActiveMinute());
        assertEquals(6, acc.getPendingMinuteSteps());

        // Midnight rollover -> flushes both hourly (16) and minute 1439 (6)
        long tMidnight = utcMillis(2026, 12, 13, 0, 0, 5);
        acc.addSteps(0, 0L, tMidnight);
        assertEquals(1, storage.writeLog.size());
        assertEquals("20261212:h23:+16:+9600", storage.writeLog.get(0));
        assertEquals(2, storage.minuteWriteLog.size());
        assertEquals("20261212:m1439:+6:+3600", storage.minuteWriteLog.get(1));

        // Verify sum of minute buckets equals hourly total for hour 23
        Map<Integer, int[]> day1Mins = storage.minuteByDate.get(20261212);
        assertEquals(2, day1Mins.size());
        assertEquals(10, day1Mins.get(1438)[0]);
        assertEquals(6, day1Mins.get(1439)[0]);
        assertEquals(16, storage.stepsByDate.get(20261212)[23]);
    }

    @Test
    public void zeroStepSilenceWritesZeroEmptyMinuteRows() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        long t0 = utcMillis(2026, 12, 12, 8, 0, 0);

        StepAccumulator acc = new StepAccumulator(storage, listener, t0, UTC);
        // Simulate idle ticks across minutes, hours, and midnight with 0 steps
        acc.addSteps(0, 0L, utcMillis(2026, 12, 12, 8, 1, 0));
        acc.addSteps(0, 0L, utcMillis(2026, 12, 12, 9, 0, 0));
        acc.addSteps(0, 0L, utcMillis(2026, 12, 13, 0, 0, 1));
        acc.flush();

        assertTrue("No empty minute rows should ever be written", storage.minuteWriteLog.isEmpty());
        assertTrue(storage.minuteByDate.isEmpty());
    }

    @Test
    public void distributesSameHourDozeBatchAcrossMinutesAndNotifiesObserver() {
        FakeStorage storage = new FakeStorage();
        RecordingListener listener = new RecordingListener();
        List<Integer> observedDeltas = new ArrayList<>();

        long t0 = utcMillis(2026, 12, 12, 10, 10, 0); // minute 610
        StepAccumulator acc = new StepAccumulator(storage, listener, t0, UTC);
        acc.setStepDeltaObserver((deltaSteps, deltaDurationMs, nowWallMs) -> observedDeltas.add(deltaSteps));

        // 120 steps delivered after 3 minutes (10:10 -> 10:13, span = 4 minutes [610..613], dt = 180s <= 120*1.5s)
        long tBatch = utcMillis(2026, 12, 12, 10, 13, 0);
        acc.addSteps(120, 72_000L, tBatch);

        assertEquals(1, observedDeltas.size());
        assertEquals(Integer.valueOf(120), observedDeltas.get(0));

        // 120 >= 20 so checkpoint flushes everything; sum across minutes 610..613 must equal 120
        Map<Integer, int[]> dayMins = storage.minuteByDate.get(20261212);
        assertEquals(4, dayMins.size());
        int sumMinSteps = 0;
        for (int m = 610; m <= 613; m++) {
            assertEquals(30, dayMins.get(m)[0]);
            sumMinSteps += dayMins.get(m)[0];
        }
        assertEquals(120, sumMinSteps);
        assertEquals(120, storage.stepsByDate.get(20261212)[10]);
    }
}
