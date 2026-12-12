package com.lifestyleassistant.pedometer;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

/**
 * Native Android SQLite store for 1-hour step and active-duration buckets.
 *
 * Schema matches SPEC §5.1 exactly:
 *   hourly_steps(date INTEGER, hour INTEGER, step_count INTEGER, active_duration_ms INTEGER)
 *   PRIMARY KEY (date, hour)
 *   INDEX idx_hourly_steps_date ON hourly_steps(date)
 */
public class PedometerDbHelper extends SQLiteOpenHelper {

    public static final String DATABASE_NAME = "pedometer.db";
    public static final int DATABASE_VERSION = 1;

    public static final String TABLE_HOURLY_STEPS = "hourly_steps";
    public static final String COL_DATE = "date";
    public static final String COL_HOUR = "hour";
    public static final String COL_STEP_COUNT = "step_count";
    public static final String COL_ACTIVE_DURATION_MS = "active_duration_ms";

    public static final long MAX_SANE_STEPS = 100_000_000L;
    public static final long MAX_SANE_DURATION_MS = 10_000_000_000L;

    private static final String SQL_CREATE_TABLE =
            "CREATE TABLE IF NOT EXISTS " + TABLE_HOURLY_STEPS + " ("
                    + COL_DATE + " INTEGER NOT NULL, "
                    + COL_HOUR + " INTEGER NOT NULL, "
                    + COL_STEP_COUNT + " INTEGER NOT NULL, "
                    + COL_ACTIVE_DURATION_MS + " INTEGER NOT NULL, "
                    + "PRIMARY KEY (" + COL_DATE + ", " + COL_HOUR + ")"
                    + ");";

    private static final String SQL_CREATE_INDEX =
            "CREATE INDEX IF NOT EXISTS idx_hourly_steps_date ON "
                    + TABLE_HOURLY_STEPS + "(" + COL_DATE + ");";

    private static volatile PedometerDbHelper instance;

    /** Immutable 24-hour snapshot for a single local calendar date (YYYYMMDD). */
    public static final class DayData {
        public final int dateInt;
        public final int[] steps;
        public final long[] durationMs;

        public DayData(int dateInt, int[] steps, long[] durationMs) {
            if (steps == null || steps.length != 24 || durationMs == null || durationMs.length != 24) {
                throw new IllegalArgumentException("steps and durationMs must each have length 24");
            }
            this.dateInt = dateInt;
            this.steps = steps.clone();
            this.durationMs = durationMs.clone();
        }

        public long getTotalSteps() {
            long sum = 0;
            for (int s : steps) {
                sum += s;
            }
            return sum;
        }

        public long getTotalDurationMs() {
            long sum = 0;
            for (long d : durationMs) {
                sum += d;
            }
            return sum;
        }

        public boolean isAllZero() {
            for (int i = 0; i < 24; i++) {
                if (steps[i] > 0 || durationMs[i] > 0) {
                    return false;
                }
            }
            return true;
        }
    }

    /** Aggregated daily total for Week / Month range queries. */
    public static final class DailyTotal {
        public final int dateInt;
        public final long totalSteps;
        public final long totalDurationMs;

        public DailyTotal(int dateInt, long totalSteps, long totalDurationMs) {
            this.dateInt = dateInt;
            this.totalSteps = totalSteps;
            this.totalDurationMs = totalDurationMs;
        }
    }

    public static PedometerDbHelper getInstance(Context context) {
        if (instance == null) {
            synchronized (PedometerDbHelper.class) {
                if (instance == null) {
                    instance = new PedometerDbHelper(context.getApplicationContext());
                }
            }
        }
        return instance;
    }

    public PedometerDbHelper(Context context) {
        super(context, DATABASE_NAME, null, DATABASE_VERSION);
    }

    @Override
    public void onConfigure(SQLiteDatabase db) {
        super.onConfigure(db);
        db.enableWriteAheadLogging();
    }

    @Override
    public void onCreate(SQLiteDatabase db) {
        db.execSQL(SQL_CREATE_TABLE);
        db.execSQL(SQL_CREATE_INDEX);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        db.execSQL(SQL_CREATE_TABLE);
        db.execSQL(SQL_CREATE_INDEX);
    }

    /**
     * Atomically adds positive step and duration deltas to (dateInt, hour).
     * Uses INSERT OR IGNORE + UPDATE inside a transaction for API 23+ SQLite compatibility.
     */
    public synchronized void addHourlyDelta(int dateInt, int hour, long deltaSteps, long deltaDurationMs) {
        if (hour < 0 || hour > 23) {
            throw new IllegalArgumentException("hour must be in 0..23, got " + hour);
        }
        long safeSteps = Math.max(0L, deltaSteps);
        long safeDur = Math.max(0L, deltaDurationMs);
        if (safeSteps == 0L && safeDur == 0L) {
            return;
        }

        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            db.execSQL(
                    "INSERT OR IGNORE INTO " + TABLE_HOURLY_STEPS
                            + " (" + COL_DATE + ", " + COL_HOUR + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS + ")"
                            + " VALUES (?, ?, 0, 0)",
                    new Object[]{dateInt, hour}
            );
            db.execSQL(
                    "UPDATE " + TABLE_HOURLY_STEPS
                            + " SET " + COL_STEP_COUNT + " = " + COL_STEP_COUNT + " + ?, "
                            + COL_ACTIVE_DURATION_MS + " = " + COL_ACTIVE_DURATION_MS + " + ?"
                            + " WHERE " + COL_DATE + " = ? AND " + COL_HOUR + " = ?",
                    new Object[]{safeSteps, safeDur, dateInt, hour}
            );
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /**
     * Pre-creates 24 zero-initialized rows (hours 0..23) for dateInt using INSERT OR IGNORE.
     */
    public synchronized void ensureDayRows(int dateInt) {
        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        SQLiteStatement stmt = db.compileStatement(
                "INSERT OR IGNORE INTO " + TABLE_HOURLY_STEPS
                        + " (" + COL_DATE + ", " + COL_HOUR + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS + ")"
                        + " VALUES (?, ?, 0, 0)"
        );
        try {
            for (int h = 0; h < 24; h++) {
                stmt.clearBindings();
                stmt.bindLong(1, dateInt);
                stmt.bindLong(2, h);
                stmt.executeInsert();
            }
            db.setTransactionSuccessful();
        } finally {
            stmt.close();
            db.endTransaction();
        }
    }

    /**
     * Returns a 24-hour DayData for dateInt, padding any missing hours with zeros.
     */
    public synchronized DayData getDayHourly(int dateInt) {
        int[] steps = new int[24];
        long[] durationMs = new long[24];

        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT " + COL_HOUR + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS
                        + " FROM " + TABLE_HOURLY_STEPS
                        + " WHERE " + COL_DATE + " = ? ORDER BY " + COL_HOUR + " ASC",
                new String[]{String.valueOf(dateInt)}
        )) {
            while (cursor.moveToNext()) {
                int hour = cursor.getInt(0);
                if (hour >= 0 && hour < 24) {
                    long rawSteps = cursor.getLong(1);
                    long rawDur = cursor.getLong(2);
                    steps[hour] = rawSteps < 0 ? 0 : (rawSteps > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) rawSteps);
                    durationMs[hour] = Math.max(0L, rawDur);
                }
            }
        }
        return new DayData(dateInt, steps, durationMs);
    }

    /**
     * Atomically replaces all 24 hourly rows for dateInt.
     * If deleteIfAllZeroAndNotToday is true, dateInt != todayDateInt, and all 24 step counts are 0,
     * deletes the date's rows instead of storing empty buckets.
     */
    public synchronized void replaceDayHourly(
            int dateInt,
            int[] steps24,
            long[] durationMs24,
            boolean deleteIfAllZeroAndNotToday,
            int todayDateInt
    ) {
        if (steps24 == null || steps24.length != 24 || durationMs24 == null || durationMs24.length != 24) {
            throw new IllegalArgumentException("steps24 and durationMs24 must each have length 24");
        }

        boolean allZeroSteps = true;
        for (int h = 0; h < 24; h++) {
            if (steps24[h] > 0) {
                allZeroSteps = false;
                break;
            }
        }

        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            if (deleteIfAllZeroAndNotToday && dateInt != todayDateInt && allZeroSteps) {
                db.delete(TABLE_HOURLY_STEPS, COL_DATE + " = ?", new String[]{String.valueOf(dateInt)});
            } else {
                SQLiteStatement stmt = db.compileStatement(
                        "INSERT OR REPLACE INTO " + TABLE_HOURLY_STEPS
                                + " (" + COL_DATE + ", " + COL_HOUR + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS + ")"
                                + " VALUES (?, ?, ?, ?)"
                );
                try {
                    for (int h = 0; h < 24; h++) {
                        int safeSteps = Math.max(0, steps24[h]);
                        long safeDur = safeSteps == 0 ? 0L : Math.max(0L, durationMs24[h]);
                        stmt.clearBindings();
                        stmt.bindLong(1, dateInt);
                        stmt.bindLong(2, h);
                        stmt.bindLong(3, safeSteps);
                        stmt.bindLong(4, safeDur);
                        stmt.executeInsert();
                    }
                } finally {
                    stmt.close();
                }
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /**
     * Returns daily totals for all dates in [startDateInt, endDateInt] ordered chronologically.
     */
    public synchronized List<DailyTotal> getRangeDailyTotals(int startDateInt, int endDateInt) {
        List<DailyTotal> result = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT " + COL_DATE + ", SUM(" + COL_STEP_COUNT + "), SUM(" + COL_ACTIVE_DURATION_MS + ")"
                        + " FROM " + TABLE_HOURLY_STEPS
                        + " WHERE " + COL_DATE + " BETWEEN ? AND ?"
                        + " GROUP BY " + COL_DATE
                        + " ORDER BY " + COL_DATE + " ASC",
                new String[]{String.valueOf(startDateInt), String.valueOf(endDateInt)}
        )) {
            while (cursor.moveToNext()) {
                result.add(new DailyTotal(
                        cursor.getInt(0),
                        Math.max(0L, cursor.getLong(1)),
                        Math.max(0L, cursor.getLong(2))
                ));
            }
        }
        return result;
    }

    /**
     * Returns all stored dates with their 24-hour arrays for sync and backup.
     */
    public synchronized List<DayData> getAllDays() {
        List<DayData> result = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT " + COL_DATE + ", " + COL_HOUR + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS
                        + " FROM " + TABLE_HOURLY_STEPS
                        + " ORDER BY " + COL_DATE + " ASC, " + COL_HOUR + " ASC",
                null
        )) {
            int currentDate = -1;
            int[] steps = null;
            long[] durationMs = null;

            while (cursor.moveToNext()) {
                int date = cursor.getInt(0);
                int hour = cursor.getInt(1);
                long s = cursor.getLong(2);
                long d = cursor.getLong(3);

                if (date != currentDate) {
                    if (currentDate != -1) {
                        result.add(new DayData(currentDate, steps, durationMs));
                    }
                    currentDate = date;
                    steps = new int[24];
                    durationMs = new long[24];
                }
                if (hour >= 0 && hour < 24) {
                    steps[hour] = s < 0 ? 0 : (s > Integer.MAX_VALUE ? Integer.MAX_VALUE : (int) s);
                    durationMs[hour] = Math.max(0L, d);
                }
            }
            if (currentDate != -1) {
                result.add(new DayData(currentDate, steps, durationMs));
            }
        }
        return result;
    }

    /**
     * Computes monthly average active ms per step.
     * Accepts either YYYYMM (e.g. 202612) or YYYYMMDD (e.g. 20261212).
     * Returns -1 if no positive step/duration data exists for that month.
     */
    public synchronized long getMonthlyAverageMsPerStep(int yearMonthPrefix) {
        int ym = yearMonthPrefix >= 10_000_000 ? (yearMonthPrefix / 100) : yearMonthPrefix;
        int startDate = ym * 100 + 1;
        int endDate = ym * 100 + 31;

        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT SUM(" + COL_STEP_COUNT + "), SUM(" + COL_ACTIVE_DURATION_MS + ")"
                        + " FROM " + TABLE_HOURLY_STEPS
                        + " WHERE " + COL_ACTIVE_DURATION_MS + " > 0 AND " + COL_STEP_COUNT + " > 0"
                        + " AND " + COL_DATE + " BETWEEN ? AND ?",
                new String[]{String.valueOf(startDate), String.valueOf(endDate)}
        )) {
            if (cursor.moveToFirst() && !cursor.isNull(0) && !cursor.isNull(1)) {
                long totalSteps = cursor.getLong(0);
                long totalDurationMs = cursor.getLong(1);
                if (totalSteps > 0 && totalDurationMs > 0) {
                    return Math.max(1L, totalDurationMs / totalSteps);
                }
            }
        }
        return -1L;
    }

    /**
     * SPEC §4.2 sanity sweep: zeroes out rows with out-of-range steps or duration.
     * Returns the number of sanitized rows.
     */
    public synchronized int runSanitySweep() {
        SQLiteDatabase db = getWritableDatabase();
        SQLiteStatement stmt = db.compileStatement(
                "UPDATE " + TABLE_HOURLY_STEPS
                        + " SET " + COL_STEP_COUNT + " = 0, " + COL_ACTIVE_DURATION_MS + " = 0"
                        + " WHERE " + COL_STEP_COUNT + " < 0"
                        + " OR " + COL_STEP_COUNT + " > " + MAX_SANE_STEPS
                        + " OR " + COL_ACTIVE_DURATION_MS + " < 0"
                        + " OR " + COL_ACTIVE_DURATION_MS + " > " + MAX_SANE_DURATION_MS
        );
        try {
            return stmt.executeUpdateDelete();
        } finally {
            stmt.close();
        }
    }

    /**
     * SPEC §4.2: prunes past dates (date != todayDateInt) whose 24-hour sum of step_count == 0.
     * Returns the number of deleted rows.
     */
    public synchronized int pruneZeroStepPastDays(int todayDateInt) {
        SQLiteDatabase db = getWritableDatabase();
        SQLiteStatement stmt = db.compileStatement(
                "DELETE FROM " + TABLE_HOURLY_STEPS
                        + " WHERE " + COL_DATE + " != ?"
                        + " AND " + COL_DATE + " IN ("
                        + "SELECT " + COL_DATE + " FROM " + TABLE_HOURLY_STEPS
                        + " WHERE " + COL_DATE + " != ?"
                        + " GROUP BY " + COL_DATE
                        + " HAVING SUM(" + COL_STEP_COUNT + ") <= 0)"
        );
        try {
            stmt.bindLong(1, todayDateInt);
            stmt.bindLong(2, todayDateInt);
            return stmt.executeUpdateDelete();
        } finally {
            stmt.close();
        }
    }

    /**
     * Non-destructive additive restore (SPEC §5.3): preserves all existing local dates untouched,
     * inserting only dates that do not yet exist locally.
     * Returns the number of newly inserted days.
     */
    public synchronized int importAdditiveDays(List<DayData> days) {
        if (days == null || days.isEmpty()) {
            return 0;
        }
        SQLiteDatabase db = getWritableDatabase();
        int importedCount = 0;

        db.beginTransaction();
        try {
            Set<Integer> existingDates = new HashSet<>();
            try (Cursor cursor = db.rawQuery(
                    "SELECT DISTINCT " + COL_DATE + " FROM " + TABLE_HOURLY_STEPS, null
            )) {
                while (cursor.moveToNext()) {
                    existingDates.add(cursor.getInt(0));
                }
            }

            SQLiteStatement stmt = db.compileStatement(
                    "INSERT INTO " + TABLE_HOURLY_STEPS
                            + " (" + COL_DATE + ", " + COL_HOUR + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS + ")"
                            + " VALUES (?, ?, ?, ?)"
            );
            try {
                for (DayData day : days) {
                    if (day == null || existingDates.contains(day.dateInt)) {
                        continue;
                    }
                    for (int h = 0; h < 24; h++) {
                        int safeSteps = Math.max(0, day.steps[h]);
                        long safeDur = Math.max(0L, day.durationMs[h]);
                        stmt.clearBindings();
                        stmt.bindLong(1, day.dateInt);
                        stmt.bindLong(2, h);
                        stmt.bindLong(3, safeSteps);
                        stmt.bindLong(4, safeDur);
                        stmt.executeInsert();
                    }
                    existingDates.add(day.dateInt);
                    importedCount++;
                }
            } finally {
                stmt.close();
            }

            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return importedCount;
    }

    /** Converts "YYYY-MM-DD" to integer YYYYMMDD (e.g. "2026-12-12" -> 20261212). */
    public static int dateKeyToInt(String dateKey) {
        if (dateKey == null || dateKey.length() != 10 || dateKey.charAt(4) != '-' || dateKey.charAt(7) != '-') {
            throw new IllegalArgumentException("Invalid dateKey: " + dateKey);
        }
        int y = Integer.parseInt(dateKey.substring(0, 4));
        int m = Integer.parseInt(dateKey.substring(5, 7));
        int d = Integer.parseInt(dateKey.substring(8, 10));
        return y * 10000 + m * 100 + d;
    }

    /** Converts integer YYYYMMDD to "YYYY-MM-DD" (e.g. 20261212 -> "2026-12-12"). */
    public static String dateIntToKey(int dateInt) {
        int y = dateInt / 10000;
        int m = (dateInt / 100) % 100;
        int d = dateInt % 100;
        return String.format(Locale.US, "%04d-%02d-%02d", y, m, d);
    }
}
