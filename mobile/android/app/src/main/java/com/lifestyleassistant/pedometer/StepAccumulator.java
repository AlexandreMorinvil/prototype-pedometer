package com.lifestyleassistant.pedometer;

import java.util.Calendar;
import java.util.TimeZone;

/**
 * Pure Java step accumulator managing in-memory hourly/daily totals, 20-step checkpointing,
 * hourly & midnight rollovers, backward-clock-jump protection, and manual-edit reload
 * (SPEC §4.2 & §5.1).
 *
 * Zero Android framework imports so all edge cases can be verified directly in JVM JUnit tests.
 */
public class StepAccumulator {

    public static final int CHECKPOINT_STEP_THRESHOLD = 20;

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

        void ensureDayRows(int dateInt);

        void pruneZeroStepPastDays(int todayDateInt);

        DaySnapshot loadDay(int dateInt);
    }

    /** Immutable live snapshot emitted to listeners and UI/notification consumers. */
    public static final class Snapshot {
        public final int todayDateInt;
        public final int activeHour;
        public final int todaySteps;
        public final long todayDurationMs;
        public final int hourSteps;
        public final long hourDurationMs;
        public final int pendingSteps;
        public final long pendingDurationMs;
        public final int[] hourlySteps;
        public final long[] hourlyDurationMs;

        public Snapshot(
                int todayDateInt,
                int activeHour,
                int todaySteps,
                long todayDurationMs,
                int hourSteps,
                long hourDurationMs,
                int pendingSteps,
                long pendingDurationMs,
                int[] hourlySteps,
                long[] hourlyDurationMs
        ) {
            this.todayDateInt = todayDateInt;
            this.activeHour = activeHour;
            this.todaySteps = todaySteps;
            this.todayDurationMs = todayDurationMs;
            this.hourSteps = hourSteps;
            this.hourDurationMs = hourDurationMs;
            this.pendingSteps = pendingSteps;
            this.pendingDurationMs = pendingDurationMs;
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

    private int activeDateInt;
    private int activeHour;
    private int todaySteps;
    private long todayDurationMs;
    private int hourSteps;
    private long hourDurationMs;
    private int pendingSteps;
    private long pendingDurationMs;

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

        int[] dateAndHour = wallMsToDateAndHour(initialWallMs, resolveTimeZone());
        this.activeDateInt = dateAndHour[0];
        this.activeHour = dateAndHour[1];

        storage.ensureDayRows(this.activeDateInt);
        reloadFromDbInternal(this.activeDateInt, this.activeHour);
    }

    /**
     * Adds step and duration deltas at {@code nowWallMs}, handling hourly & midnight rollovers,
     * clamping negative deltas (backward wall-clock jump guard), and checkpointing at >= 20 steps.
     */
    public synchronized Snapshot addSteps(int deltaSteps, long deltaDurationMs, long nowWallMs) {
        int[] dateAndHour = wallMsToDateAndHour(nowWallMs, resolveTimeZone());
        int currentDateInt = dateAndHour[0];
        int currentHour = dateAndHour[1];

        boolean dateChanged = false;
        boolean hourChanged = false;

        if (currentDateInt != activeDateInt) {
            // Flush final hour of previous active date before rolling over
            flushInternal();
            activeDateInt = currentDateInt;
            activeHour = currentHour;
            dateChanged = true;

            storage.ensureDayRows(currentDateInt);
            storage.pruneZeroStepPastDays(currentDateInt);

            // Reset daily totals to 0 and load any pre-existing rows (for a fresh day, all zeros)
            reloadFromDbInternal(currentDateInt, currentHour);
        } else if (currentHour != activeHour) {
            // Flush previous hour before advancing to the new hour
            flushInternal();
            activeHour = currentHour;
            hourChanged = true;
            hourSteps = hourlySteps[activeHour];
            hourDurationMs = hourlyDurationMs[activeHour];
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
        }

        boolean checkpointFlushed = false;
        if (pendingSteps >= CHECKPOINT_STEP_THRESHOLD) {
            flushInternal();
            checkpointFlushed = true;
        }

        Snapshot snapshot = buildSnapshot();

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
     * Immediately persists any buffered pending steps/duration to storage.
     *
     * @return true if non-zero pending data was flushed.
     */
    public synchronized boolean flush() {
        if (pendingSteps <= 0 && pendingDurationMs <= 0L) {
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
        pendingSteps = 0;
        pendingDurationMs = 0L;
        activeDateInt = currentDateInt;
        activeHour = safeHour;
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

    private void flushInternal() {
        if (pendingSteps > 0 || pendingDurationMs > 0L) {
            storage.addHourlyDelta(activeDateInt, activeHour, pendingSteps, pendingDurationMs);
            pendingSteps = 0;
            pendingDurationMs = 0L;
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
                todaySteps,
                todayDurationMs,
                hourSteps,
                hourDurationMs,
                pendingSteps,
                pendingDurationMs,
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

    /**
     * Converts wall-clock epoch milliseconds to local {@code [YYYYMMDD, hour(0..23)]}.
     */
    public static int[] wallMsToDateAndHour(long wallMs, TimeZone tz) {
        Calendar cal = Calendar.getInstance(tz != null ? tz : TimeZone.getDefault());
        cal.setTimeInMillis(wallMs);
        int year = cal.get(Calendar.YEAR);
        int month = cal.get(Calendar.MONTH) + 1;
        int day = cal.get(Calendar.DAY_OF_MONTH);
        int hour = cal.get(Calendar.HOUR_OF_DAY);
        int dateInt = year * 10000 + month * 100 + day;
        return new int[]{dateInt, hour};
    }
}
