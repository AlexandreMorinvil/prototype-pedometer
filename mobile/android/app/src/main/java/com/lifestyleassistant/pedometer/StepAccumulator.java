package com.lifestyleassistant.pedometer;

import java.util.Calendar;
import java.util.TimeZone;

/**
 * Pure Java step accumulator managing in-memory hourly/daily totals, sparse 1-minute dual-write,
 * 20-step checkpointing, minute/hourly/midnight rollovers, backward-clock-jump protection,
 * live walk delta observation, and manual-edit reload (SPEC §4.2, §5.1, Hybrid Plan Phase 2).
 *
 * Zero Android framework imports so all edge cases can be verified directly in JVM JUnit tests.
 */
public class StepAccumulator {

    public static final int CHECKPOINT_STEP_THRESHOLD = 20;
    public static final int MAX_DOZE_BATCH_SPAN_MINUTES = 15;
    public static final long MAX_DOZE_MS_PER_STEP = 1_500L;

    /** Immutable 24-hour day representation used by {@link Storage}. */
    public static final class DaySnapshot {
        public final int dateInt;
        public final int[] hourlySteps;
        public final long[] hourlyDurationMs;

        public DaySnapshot(int dateInt, int[] hourlySteps, long[] hourlyDurationMs) {
            if (hourlySteps == null || hourlySteps.length != 24
                    || hourlyDurationMs == null || hourlyDurationMs.length != 24) {
                throw new IllegalArgumentException("hourlySteps and hourlyDurationMs must each have length 24");
            }
            this.dateInt = dateInt;
            this.hourlySteps = hourlySteps.clone();
            this.hourlyDurationMs = hourlyDurationMs.clone();
        }
    }

    /** Storage abstraction backed by {@link PedometerDbHelper} on Android or a fake in JVM tests. */
    public interface Storage {
        void addHourlyDelta(int dateInt, int hour, long deltaSteps, long deltaDurationMs);

        default void addMinuteDelta(int dateInt, int minuteOfDay, long deltaSteps, long deltaDurationMs) {
        }

        default void addHourlyAndMinuteDelta(
                int dateInt,
                int hour,
                long hourlySteps,
                long hourlyDurationMs,
                int minuteOfDay,
                long minuteSteps,
                long minuteDurationMs
        ) {
            if (hourlySteps > 0L || hourlyDurationMs > 0L) {
                addHourlyDelta(dateInt, hour, hourlySteps, hourlyDurationMs);
            }
            if (minuteSteps > 0L) {
                addMinuteDelta(dateInt, minuteOfDay, minuteSteps, minuteDurationMs);
            }
        }

        void ensureDayRows(int dateInt);

        void pruneZeroStepPastDays(int todayDateInt);

        DaySnapshot loadDay(int dateInt);
    }

    /** Lightweight observer receiving exact raw step deltas (used by {@link WalkSessionService}). */
    public interface StepDeltaObserver {
        void onRawStepDelta(int deltaSteps, long deltaDurationMs, long nowWallMs);
    }

    /** Immutable live snapshot emitted to listeners and UI/notification consumers. */
    public static final class Snapshot {
        public final int todayDateInt;
        public final int activeHour;
        public final int activeMinute;
        public final int todaySteps;
        public final long todayDurationMs;
        public final int hourSteps;
        public final long hourDurationMs;
        public final int pendingSteps;
        public final long pendingDurationMs;
        public final int pendingMinuteSteps;
        public final long pendingMinuteDurationMs;
        public final int[] hourlySteps;
        public final long[] hourlyDurationMs;

        public Snapshot(
                int todayDateInt,
                int activeHour,
                int activeMinute,
                int todaySteps,
                long todayDurationMs,
                int hourSteps,
                long hourDurationMs,
                int pendingSteps,
                long pendingDurationMs,
                int pendingMinuteSteps,
                long pendingMinuteDurationMs,
                int[] hourlySteps,
                long[] hourlyDurationMs
        ) {
            this.todayDateInt = todayDateInt;
            this.activeHour = activeHour;
            this.activeMinute = activeMinute;
            this.todaySteps = todaySteps;
            this.todayDurationMs = todayDurationMs;
            this.hourSteps = hourSteps;
            this.hourDurationMs = hourDurationMs;
            this.pendingSteps = pendingSteps;
            this.pendingDurationMs = pendingDurationMs;
            this.pendingMinuteSteps = pendingMinuteSteps;
            this.pendingMinuteDurationMs = pendingMinuteDurationMs;
            this.hourlySteps = hourlySteps.clone();
            this.hourlyDurationMs = hourlyDurationMs.clone();
        }
    }

    /** Callback interface for live step updates, midnight rollovers, and DB checkpoints. */
    public interface Listener {
        void onStepUpdate(Snapshot snapshot);

        void onDateChanged(int newDateInt);

        default void onCheckpointFlushed(Snapshot snapshot) {
        }
    }

    private final Storage storage;
    private final Listener listener;
    private final TimeZone fixedTimeZone;

    private volatile StepDeltaObserver stepDeltaObserver;

    private int activeDateInt;
    private int activeHour;
    private int activeMinute;
    private int todaySteps;
    private long todayDurationMs;
    private int hourSteps;
    private long hourDurationMs;
    private int pendingSteps;
    private long pendingDurationMs;
    private int pendingMinuteSteps;
    private long pendingMinuteDurationMs;
    private long lastStepWallMs;

    private final int[] hourlySteps = new int[24];
    private final long[] hourlyDurationMs = new long[24];

    public StepAccumulator(Storage storage, Listener listener, long initialWallMs) {
        this(storage, listener, initialWallMs, null);
    }

    public StepAccumulator(Storage storage, Listener listener, long initialWallMs, TimeZone fixedTimeZone) {
        if (storage == null) {
            throw new IllegalArgumentException("storage must not be null");
        }
        this.storage = storage;
        this.listener = listener;
        this.fixedTimeZone = fixedTimeZone;

        int[] dhm = wallMsToDateHourMinute(initialWallMs, resolveTimeZone());
        this.activeDateInt = dhm[0];
        this.activeHour = dhm[1];
        this.activeMinute = dhm[2];
        this.lastStepWallMs = initialWallMs;

        storage.ensureDayRows(this.activeDateInt);
        reloadFromDbInternal(this.activeDateInt, this.activeHour);
    }

    public void setStepDeltaObserver(StepDeltaObserver observer) {
        this.stepDeltaObserver = observer;
    }

    /**
     * Adds step and duration deltas at {@code nowWallMs}, handling minute/hourly/midnight rollovers,
     * sparse 1-minute dual-write (including optional same-hour Doze batch distribution),
     * clamping negative deltas (backward wall-clock jump guard), and checkpointing at >= 20 steps.
     */
    public synchronized Snapshot addSteps(int deltaSteps, long deltaDurationMs, long nowWallMs) {
        int[] dhm = wallMsToDateHourMinute(nowWallMs, resolveTimeZone());
        int currentDateInt = dhm[0];
        int currentHour = dhm[1];
        int currentMinute = dhm[2];

        int prevDateInt = activeDateInt;
        int prevHour = activeHour;
        int prevMinute = activeMinute;
        long prevWallMs = lastStepWallMs;

        boolean dateChanged = false;
        boolean hourChanged = false;

        if (currentDateInt != activeDateInt) {
            // Flush final hour & minute of previous active date before rolling over
            flushInternal();
            activeDateInt = currentDateInt;
            activeHour = currentHour;
            activeMinute = currentMinute;
            dateChanged = true;

            storage.ensureDayRows(currentDateInt);
            storage.pruneZeroStepPastDays(currentDateInt);

            // Reset daily totals to 0 and load any pre-existing rows (for a fresh day, all zeros)
            reloadFromDbInternal(currentDateInt, currentHour);
        } else if (currentHour != activeHour) {
            // Flush previous hour & minute before advancing to the new hour
            flushInternal();
            activeHour = currentHour;
            activeMinute = currentMinute;
            hourChanged = true;
            hourSteps = hourlySteps[activeHour];
            hourDurationMs = hourlyDurationMs[activeHour];
        } else if (currentMinute != activeMinute) {
            // Minute rollover within the same hour: flush non-zero pending minute immediately
            flushMinuteOnlyInternal();
            activeMinute = currentMinute;
        }

        // Guard against backward wall-clock jumps or corrupt negative deltas
        int safeSteps = Math.max(0, deltaSteps);
        long safeDur = Math.max(0L, deltaDurationMs);

        if (safeSteps > 0 || safeDur > 0L) {
            todaySteps += safeSteps;
            todayDurationMs += safeDur;
            hourSteps += safeSteps;
            hourDurationMs += safeDur;
            hourlySteps[activeHour] = hourSteps;
            hourlyDurationMs[activeHour] = hourDurationMs;
            pendingSteps += safeSteps;
            pendingDurationMs += safeDur;

            if (safeSteps > 0) {
                creditMinuteStepsInternal(
                        safeSteps,
                        safeDur,
                        prevDateInt,
                        prevHour,
                        prevMinute,
                        prevWallMs,
                        currentDateInt,
                        currentHour,
                        currentMinute,
                        nowWallMs
                );
            }
            lastStepWallMs = nowWallMs;
        }

        boolean checkpointFlushed = false;
        if (pendingSteps >= CHECKPOINT_STEP_THRESHOLD) {
            flushInternal();
            checkpointFlushed = true;
        }

        Snapshot snapshot = buildSnapshot();

        if (safeSteps > 0 || safeDur > 0L) {
            StepDeltaObserver observer = stepDeltaObserver;
            if (observer != null) {
                observer.onRawStepDelta(safeSteps, safeDur, nowWallMs);
            }
        }

        if (listener != null) {
            if (dateChanged) {
                listener.onDateChanged(currentDateInt);
            }
            if (safeSteps > 0 || safeDur > 0L || dateChanged || hourChanged) {
                listener.onStepUpdate(snapshot);
            }
            if (checkpointFlushed) {
                listener.onCheckpointFlushed(snapshot);
            }
        }

        return snapshot;
    }

    /**
     * Immediately persists any buffered pending hourly/minute steps & duration to storage.
     *
     * @return true if non-zero pending data was flushed.
     */
    public synchronized boolean flush() {
        if (pendingSteps <= 0 && pendingDurationMs <= 0L
                && pendingMinuteSteps <= 0 && pendingMinuteDurationMs <= 0L) {
            return false;
        }
        flushInternal();
        if (listener != null) {
            listener.onCheckpointFlushed(buildSnapshot());
        }
        return true;
    }

    /**
     * Reloads today's totals and hourly buckets from storage (used on manual edits of today
     * so subsequent checkpoints never overwrite user edits — SPEC §4.2).
     */
    public synchronized Snapshot reloadFromDb(int currentDateInt, int currentHour) {
        int safeHour = clampHour(currentHour);
        int minute = (activeDateInt == currentDateInt && activeHour == safeHour)
                ? activeMinute
                : safeHour * 60;
        return reloadFromDb(currentDateInt, safeHour, minute);
    }

    public synchronized Snapshot reloadFromDb(int currentDateInt, int currentHour, int currentMinuteOfDay) {
        int safeHour = clampHour(currentHour);
        int safeMinute = clampMinute(currentMinuteOfDay);
        pendingSteps = 0;
        pendingDurationMs = 0L;
        pendingMinuteSteps = 0;
        pendingMinuteDurationMs = 0L;
        activeDateInt = currentDateInt;
        activeHour = safeHour;
        activeMinute = safeMinute;
        reloadFromDbInternal(currentDateInt, safeHour);
        Snapshot snapshot = buildSnapshot();
        if (listener != null) {
            listener.onStepUpdate(snapshot);
        }
        return snapshot;
    }

    public synchronized Snapshot getSnapshot() {
        return buildSnapshot();
    }

    public synchronized int getActiveDateInt() {
        return activeDateInt;
    }

    public synchronized int getActiveHour() {
        return activeHour;
    }

    public synchronized int getActiveMinute() {
        return activeMinute;
    }

    public synchronized int getTodaySteps() {
        return todaySteps;
    }

    public synchronized long getTodayDurationMs() {
        return todayDurationMs;
    }

    public synchronized int getHourSteps() {
        return hourSteps;
    }

    public synchronized long getHourDurationMs() {
        return hourDurationMs;
    }

    public synchronized int getPendingSteps() {
        return pendingSteps;
    }

    public synchronized long getPendingDurationMs() {
        return pendingDurationMs;
    }

    public synchronized int getPendingMinuteSteps() {
        return pendingMinuteSteps;
    }

    public synchronized long getPendingMinuteDurationMs() {
        return pendingMinuteDurationMs;
    }

    /**
     * Credits sparse 1-minute steps. If a delayed Hardware Doze batch spans multiple minutes
     * within the same hour (2..15 minutes, plausible cadence <= 1500 ms/step), distributes steps
     * across {@code [prevMinute..currentMinute]} so minute timelines remain smooth and sum identically
     * to {@code hourly_steps}.
     */
    private void creditMinuteStepsInternal(
            int safeSteps,
            long safeDur,
            int prevDateInt,
            int prevHour,
            int prevMinute,
            long prevWallMs,
            int currentDateInt,
            int currentHour,
            int currentMinute,
            long nowWallMs
    ) {
        long dtMs = nowWallMs - prevWallMs;
        int spanMinutes = currentMinute - prevMinute + 1;
        boolean canDistributeBatch = safeSteps > 1
                && prevDateInt == currentDateInt
                && prevHour == currentHour
                && prevMinute < currentMinute
                && spanMinutes >= 2
                && spanMinutes <= MAX_DOZE_BATCH_SPAN_MINUTES
                && dtMs > 0L
                && dtMs <= safeSteps * MAX_DOZE_MS_PER_STEP;

        if (!canDistributeBatch) {
            pendingMinuteSteps += safeSteps;
            pendingMinuteDurationMs += safeDur;
            return;
        }

        int baseSteps = safeSteps / spanMinutes;
        int remSteps = safeSteps % spanMinutes;
        long baseDur = safeDur / spanMinutes;
        long remDur = safeDur % spanMinutes;

        for (int i = 0; i < spanMinutes; i++) {
            int minute = prevMinute + i;
            int mSteps = baseSteps + (i < remSteps ? 1 : 0);
            long mDur = baseDur + (i < remDur ? 1L : 0L);
            if (mSteps <= 0) {
                continue;
            }
            if (minute == currentMinute) {
                pendingMinuteSteps += mSteps;
                pendingMinuteDurationMs += mDur;
            } else {
                storage.addMinuteDelta(activeDateInt, minute, mSteps, mDur);
            }
        }
    }

    private void flushMinuteOnlyInternal() {
        if (pendingMinuteSteps > 0) {
            storage.addMinuteDelta(activeDateInt, activeMinute, pendingMinuteSteps, pendingMinuteDurationMs);
        }
        pendingMinuteSteps = 0;
        pendingMinuteDurationMs = 0L;
    }

    private void flushInternal() {
        boolean hasHourly = pendingSteps > 0 || pendingDurationMs > 0L;
        boolean hasMinute = pendingMinuteSteps > 0;
        if (hasHourly || hasMinute) {
            storage.addHourlyAndMinuteDelta(
                    activeDateInt,
                    activeHour,
                    pendingSteps,
                    pendingDurationMs,
                    activeMinute,
                    pendingMinuteSteps,
                    pendingMinuteDurationMs
            );
            pendingSteps = 0;
            pendingDurationMs = 0L;
            pendingMinuteSteps = 0;
            pendingMinuteDurationMs = 0L;
        } else {
            pendingMinuteDurationMs = 0L;
        }
    }

    private void reloadFromDbInternal(int dateInt, int hour) {
        todaySteps = 0;
        todayDurationMs = 0L;
        for (int h = 0; h < 24; h++) {
            hourlySteps[h] = 0;
            hourlyDurationMs[h] = 0L;
        }

        DaySnapshot loaded = storage.loadDay(dateInt);
        if (loaded != null) {
            for (int h = 0; h < 24; h++) {
                int s = Math.max(0, loaded.hourlySteps[h]);
                long d = Math.max(0L, loaded.hourlyDurationMs[h]);
                hourlySteps[h] = s;
                hourlyDurationMs[h] = d;
                todaySteps += s;
                todayDurationMs += d;
            }
        }
        hourSteps = hourlySteps[hour];
        hourDurationMs = hourlyDurationMs[hour];
    }

    private Snapshot buildSnapshot() {
        return new Snapshot(
                activeDateInt,
                activeHour,
                activeMinute,
                todaySteps,
                todayDurationMs,
                hourSteps,
                hourDurationMs,
                pendingSteps,
                pendingDurationMs,
                pendingMinuteSteps,
                pendingMinuteDurationMs,
                hourlySteps,
                hourlyDurationMs
        );
    }

    private TimeZone resolveTimeZone() {
        return fixedTimeZone != null ? fixedTimeZone : TimeZone.getDefault();
    }

    private static int clampHour(int hour) {
        return Math.max(0, Math.min(23, hour));
    }

    private static int clampMinute(int minuteOfDay) {
        return Math.max(0, Math.min(1439, minuteOfDay));
    }

    /**
     * Converts wall-clock epoch milliseconds to local {@code [YYYYMMDD, hour(0..23)]}.
     */
    public static int[] wallMsToDateAndHour(long wallMs, TimeZone tz) {
        int[] dhm = wallMsToDateHourMinute(wallMs, tz);
        return new int[]{dhm[0], dhm[1]};
    }

    /**
     * Converts wall-clock epoch milliseconds to local {@code [YYYYMMDD, hour(0..23), minuteOfDay(0..1439)]}.
     */
    public static int[] wallMsToDateHourMinute(long wallMs, TimeZone tz) {
        Calendar cal = Calendar.getInstance(tz != null ? tz : TimeZone.getDefault());
        cal.setTimeInMillis(wallMs);
        int year = cal.get(Calendar.YEAR);
        int month = cal.get(Calendar.MONTH) + 1;
        int day = cal.get(Calendar.DAY_OF_MONTH);
        int hour = cal.get(Calendar.HOUR_OF_DAY);
        int minuteOfHour = cal.get(Calendar.MINUTE);
        int dateInt = year * 10000 + month * 100 + day;
        int minuteOfDay = hour * 60 + minuteOfHour;
        return new int[]{dateInt, hour, minuteOfDay};
    }
}
