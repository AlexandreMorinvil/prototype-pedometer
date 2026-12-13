package com.lifestyleassistant.pedometer;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.database.sqlite.SQLiteStatement;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.TreeMap;

/**
 * Native Android SQLite v2 store for:
 * 1. {@code hourly_steps} (24 hourly buckets/day — SPEC §5.1)
 * 2. {@code minute_steps} (sparse 1-minute passive step buckets, non-zero only)
 * 3. {@code walk_sessions} (explicit opt-in GPS walk session summaries)
 * 4. {@code walk_points} (crash-safe incremental GPS + step checkpoints)
 */
public class PedometerDbHelper extends SQLiteOpenHelper {

    public static final String DATABASE_NAME = "pedometer.db";
    public static final int DATABASE_VERSION = 2;

    // --- Table: hourly_steps ---
    public static final String TABLE_HOURLY_STEPS = "hourly_steps";
    public static final String COL_DATE = "date";
    public static final String COL_HOUR = "hour";
    public static final String COL_STEP_COUNT = "step_count";
    public static final String COL_ACTIVE_DURATION_MS = "active_duration_ms";

    // --- Table: minute_steps ---
    public static final String TABLE_MINUTE_STEPS = "minute_steps";
    public static final String COL_MINUTE = "minute";

    // --- Table: walk_sessions ---
    public static final String TABLE_WALK_SESSIONS = "walk_sessions";
    public static final String COL_ID = "id";
    public static final String COL_STARTED_AT_MS = "started_at_ms";
    public static final String COL_ENDED_AT_MS = "ended_at_ms";
    public static final String COL_STATUS = "status";
    public static final String COL_TITLE = "title";
    public static final String COL_NOTES = "notes";
    public static final String COL_STEPS = "steps";
    public static final String COL_PAUSED_DURATION_MS = "paused_duration_ms";
    public static final String COL_GPS_DISTANCE_M = "gps_distance_m";
    public static final String COL_STEP_DISTANCE_M = "step_distance_m";
    public static final String COL_AVG_SPEED_MPS = "avg_speed_mps";
    public static final String COL_ELEVATION_GAIN_M = "elevation_gain_m";
    public static final String COL_BBOX_JSON = "bbox_json";
    public static final String COL_POLYLINE = "polyline";
    public static final String COL_SPLITS_JSON = "splits_json";
    public static final String COL_POINT_COUNT = "point_count";
    public static final String COL_UPDATED_AT_MS = "updated_at_ms";
    public static final String COL_DELETED_AT_MS = "deleted_at_ms";

    // --- Table: walk_points ---
    public static final String TABLE_WALK_POINTS = "walk_points";
    public static final String COL_SESSION_ID = "session_id";
    public static final String COL_SEQ = "seq";
    public static final String COL_TS_MS = "ts_ms";
    public static final String COL_LAT_E6 = "lat_e6";
    public static final String COL_LON_E6 = "lon_e6";
    public static final String COL_ALT_M = "alt_m";
    public static final String COL_ACCURACY_M = "accuracy_m";
    public static final String COL_SPEED_MPS = "speed_mps";
    public static final String COL_CUM_STEPS = "cum_steps";
    public static final String COL_SEGMENT_BREAK = "segment_break";

    // Walk session statuses
    public static final String WALK_STATUS_RECORDING = "recording";
    public static final String WALK_STATUS_PAUSED = "paused";
    public static final String WALK_STATUS_COMPLETED = "completed";
    public static final String WALK_STATUS_DISCARDED = "discarded";

    public static final long MAX_SANE_STEPS = 100_000_000L;
    public static final long MAX_SANE_DURATION_MS = 10_000_000_000L;
    public static final int MAX_MINUTE_STEPS = 500;
    public static final long MAX_MINUTE_DURATION_MS = 60_000L;

    private static final String SQL_CREATE_HOURLY_TABLE =
            "CREATE TABLE IF NOT EXISTS " + TABLE_HOURLY_STEPS + " ("
                    + COL_DATE + " INTEGER NOT NULL, "
                    + COL_HOUR + " INTEGER NOT NULL, "
                    + COL_STEP_COUNT + " INTEGER NOT NULL, "
                    + COL_ACTIVE_DURATION_MS + " INTEGER NOT NULL, "
                    + "PRIMARY KEY (" + COL_DATE + ", " + COL_HOUR + ")"
                    + ");";

    private static final String SQL_CREATE_HOURLY_INDEX =
            "CREATE INDEX IF NOT EXISTS idx_hourly_steps_date ON "
                    + TABLE_HOURLY_STEPS + "(" + COL_DATE + ");";

    private static final String SQL_CREATE_MINUTE_TABLE =
            "CREATE TABLE IF NOT EXISTS " + TABLE_MINUTE_STEPS + " ("
                    + COL_DATE + " INTEGER NOT NULL, "
                    + COL_MINUTE + " INTEGER NOT NULL, "
                    + COL_STEP_COUNT + " INTEGER NOT NULL, "
                    + COL_ACTIVE_DURATION_MS + " INTEGER NOT NULL, "
                    + "PRIMARY KEY (" + COL_DATE + ", " + COL_MINUTE + ")"
                    + ");";

    private static final String SQL_CREATE_MINUTE_INDEX =
            "CREATE INDEX IF NOT EXISTS idx_minute_steps_date ON "
                    + TABLE_MINUTE_STEPS + "(" + COL_DATE + ");";

    private static final String SQL_CREATE_WALK_SESSIONS_TABLE =
            "CREATE TABLE IF NOT EXISTS " + TABLE_WALK_SESSIONS + " ("
                    + COL_ID + " TEXT PRIMARY KEY, "
                    + COL_DATE + " INTEGER NOT NULL, "
                    + COL_STARTED_AT_MS + " INTEGER NOT NULL, "
                    + COL_ENDED_AT_MS + " INTEGER, "
                    + COL_STATUS + " TEXT NOT NULL, "
                    + COL_TITLE + " TEXT NOT NULL DEFAULT '', "
                    + COL_NOTES + " TEXT NOT NULL DEFAULT '', "
                    + COL_STEPS + " INTEGER NOT NULL DEFAULT 0, "
                    + COL_ACTIVE_DURATION_MS + " INTEGER NOT NULL DEFAULT 0, "
                    + COL_PAUSED_DURATION_MS + " INTEGER NOT NULL DEFAULT 0, "
                    + COL_GPS_DISTANCE_M + " REAL NOT NULL DEFAULT 0, "
                    + COL_STEP_DISTANCE_M + " REAL NOT NULL DEFAULT 0, "
                    + COL_AVG_SPEED_MPS + " REAL NOT NULL DEFAULT 0, "
                    + COL_ELEVATION_GAIN_M + " REAL NOT NULL DEFAULT 0, "
                    + COL_BBOX_JSON + " TEXT, "
                    + COL_POLYLINE + " TEXT, "
                    + COL_SPLITS_JSON + " TEXT, "
                    + COL_POINT_COUNT + " INTEGER NOT NULL DEFAULT 0, "
                    + COL_UPDATED_AT_MS + " INTEGER NOT NULL, "
                    + COL_DELETED_AT_MS + " INTEGER"
                    + ");";

    private static final String SQL_CREATE_WALK_SESSIONS_DATE_INDEX =
            "CREATE INDEX IF NOT EXISTS idx_walk_sessions_date ON "
                    + TABLE_WALK_SESSIONS + "(" + COL_DATE + ");";

    private static final String SQL_CREATE_WALK_SESSIONS_STATUS_INDEX =
            "CREATE INDEX IF NOT EXISTS idx_walk_sessions_status ON "
                    + TABLE_WALK_SESSIONS + "(" + COL_STATUS + ");";

    private static final String SQL_CREATE_WALK_POINTS_TABLE =
            "CREATE TABLE IF NOT EXISTS " + TABLE_WALK_POINTS + " ("
                    + COL_SESSION_ID + " TEXT NOT NULL, "
                    + COL_SEQ + " INTEGER NOT NULL, "
                    + COL_TS_MS + " INTEGER NOT NULL, "
                    + COL_LAT_E6 + " INTEGER NOT NULL, "
                    + COL_LON_E6 + " INTEGER NOT NULL, "
                    + COL_ALT_M + " REAL, "
                    + COL_ACCURACY_M + " REAL NOT NULL, "
                    + COL_SPEED_MPS + " REAL NOT NULL, "
                    + COL_CUM_STEPS + " INTEGER NOT NULL, "
                    + COL_SEGMENT_BREAK + " INTEGER NOT NULL DEFAULT 0, "
                    + "PRIMARY KEY (" + COL_SESSION_ID + ", " + COL_SEQ + ")"
                    + ");";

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

    /** Sparse 1-minute passive step bucket (minuteOfDay in 0..1439). */
    public static final class MinuteBucket {
        public final int minute;
        public final int steps;
        public final long durationMs;

        public MinuteBucket(int minute, int steps, long durationMs) {
            this.minute = minute;
            this.steps = steps;
            this.durationMs = durationMs;
        }
    }

    /** Explicit GPS walk session record stored in {@code walk_sessions}. */
    public static final class WalkSessionRecord {
        public final String id;
        public final int dateInt;
        public final long startedAtMs;
        public final Long endedAtMs;
        public final String status;
        public final String title;
        public final String notes;
        public final int steps;
        public final long activeDurationMs;
        public final long pausedDurationMs;
        public final double gpsDistanceM;
        public final double stepDistanceM;
        public final double avgSpeedMps;
        public final double elevationGainM;
        public final String bboxJson;
        public final String polyline;
        public final String splitsJson;
        public final int pointCount;
        public final long updatedAtMs;
        public final Long deletedAtMs;

        public WalkSessionRecord(
                String id,
                int dateInt,
                long startedAtMs,
                Long endedAtMs,
                String status,
                String title,
                String notes,
                int steps,
                long activeDurationMs,
                long pausedDurationMs,
                double gpsDistanceM,
                double stepDistanceM,
                double avgSpeedMps,
                double elevationGainM,
                String bboxJson,
                String polyline,
                String splitsJson,
                int pointCount,
                long updatedAtMs,
                Long deletedAtMs
        ) {
            this.id = id;
            this.dateInt = dateInt;
            this.startedAtMs = startedAtMs;
            this.endedAtMs = endedAtMs;
            this.status = status;
            this.title = title != null ? title : "";
            this.notes = notes != null ? notes : "";
            this.steps = Math.max(0, steps);
            this.activeDurationMs = Math.max(0L, activeDurationMs);
            this.pausedDurationMs = Math.max(0L, pausedDurationMs);
            this.gpsDistanceM = Math.max(0.0, gpsDistanceM);
            this.stepDistanceM = Math.max(0.0, stepDistanceM);
            this.avgSpeedMps = Math.max(0.0, avgSpeedMps);
            this.elevationGainM = Math.max(0.0, elevationGainM);
            this.bboxJson = bboxJson;
            this.polyline = polyline;
            this.splitsJson = splitsJson;
            this.pointCount = Math.max(0, pointCount);
            this.updatedAtMs = updatedAtMs;
            this.deletedAtMs = deletedAtMs;
        }
    }

    /** Filtered GPS + step checkpoint persisted in {@code walk_points}. */
    public static final class WalkPointRecord {
        public final String sessionId;
        public final int seq;
        public final long tsMs;
        public final int latE6;
        public final int lonE6;
        public final Double altM;
        public final float accuracyM;
        public final float speedMps;
        public final int cumSteps;
        public final boolean segmentBreak;

        public WalkPointRecord(
                String sessionId,
                int seq,
                long tsMs,
                int latE6,
                int lonE6,
                Double altM,
                float accuracyM,
                float speedMps,
                int cumSteps,
                boolean segmentBreak
        ) {
            this.sessionId = sessionId;
            this.seq = seq;
            this.tsMs = tsMs;
            this.latE6 = latE6;
            this.lonE6 = lonE6;
            this.altM = altM;
            this.accuracyM = accuracyM;
            this.speedMps = speedMps;
            this.cumSteps = Math.max(0, cumSteps);
            this.segmentBreak = segmentBreak;
        }

        public double getLat() {
            return latE6 / 1_000_000.0;
        }

        public double getLon() {
            return lonE6 / 1_000_000.0;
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
        createSchemaV2(db);
    }

    @Override
    public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
        // Non-destructive v1 -> v2 upgrade: preserves all existing hourly_steps rows.
        createSchemaV2(db);
    }

    private static void createSchemaV2(SQLiteDatabase db) {
        db.execSQL(SQL_CREATE_HOURLY_TABLE);
        db.execSQL(SQL_CREATE_HOURLY_INDEX);
        db.execSQL(SQL_CREATE_MINUTE_TABLE);
        db.execSQL(SQL_CREATE_MINUTE_INDEX);
        db.execSQL(SQL_CREATE_WALK_SESSIONS_TABLE);
        db.execSQL(SQL_CREATE_WALK_SESSIONS_DATE_INDEX);
        db.execSQL(SQL_CREATE_WALK_SESSIONS_STATUS_INDEX);
        db.execSQL(SQL_CREATE_WALK_POINTS_TABLE);
    }

    // -------------------------------------------------------------------------
    // Hourly Steps (v1 — preserved intact)
    // -------------------------------------------------------------------------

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
            addHourlyDeltaInTx(db, dateInt, hour, safeSteps, safeDur);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /**
     * Atomically persists both an hourly delta and a sparse 1-minute delta in a single transaction.
     */
    public synchronized void addHourlyAndMinuteDelta(
            int dateInt,
            int hour,
            long hourlyDeltaSteps,
            long hourlyDeltaDurationMs,
            int minuteOfDay,
            long minuteDeltaSteps,
            long minuteDeltaDurationMs
    ) {
        if (hour < 0 || hour > 23) {
            throw new IllegalArgumentException("hour must be in 0..23, got " + hour);
        }
        if (minuteOfDay < 0 || minuteOfDay > 1439) {
            throw new IllegalArgumentException("minuteOfDay must be in 0..1439, got " + minuteOfDay);
        }
        long safeHSteps = Math.max(0L, hourlyDeltaSteps);
        long safeHDur = Math.max(0L, hourlyDeltaDurationMs);
        long safeMSteps = Math.max(0L, minuteDeltaSteps);
        long safeMDur = Math.max(0L, minuteDeltaDurationMs);

        if (safeHSteps == 0L && safeHDur == 0L && safeMSteps == 0L && safeMDur == 0L) {
            return;
        }

        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            if (safeHSteps > 0L || safeHDur > 0L) {
                addHourlyDeltaInTx(db, dateInt, hour, safeHSteps, safeHDur);
            }
            if (safeMSteps > 0L) {
                addMinuteDeltaInTx(db, dateInt, minuteOfDay, safeMSteps, safeMDur);
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    private static void addHourlyDeltaInTx(
            SQLiteDatabase db,
            int dateInt,
            int hour,
            long safeSteps,
            long safeDur
    ) {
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
    }

    private static void addMinuteDeltaInTx(
            SQLiteDatabase db,
            int dateInt,
            int minuteOfDay,
            long safeSteps,
            long safeDur
    ) {
        db.execSQL(
                "INSERT OR IGNORE INTO " + TABLE_MINUTE_STEPS
                        + " (" + COL_DATE + ", " + COL_MINUTE + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS + ")"
                        + " VALUES (?, ?, 0, 0)",
                new Object[]{dateInt, minuteOfDay}
        );
        db.execSQL(
                "UPDATE " + TABLE_MINUTE_STEPS
                        + " SET " + COL_STEP_COUNT + " = " + COL_STEP_COUNT + " + ?, "
                        + COL_ACTIVE_DURATION_MS + " = " + COL_ACTIVE_DURATION_MS + " + ?"
                        + " WHERE " + COL_DATE + " = ? AND " + COL_MINUTE + " = ?",
                new Object[]{safeSteps, safeDur, dateInt, minuteOfDay}
        );
    }

    // -------------------------------------------------------------------------
    // Sparse 1-Minute Steps (v2)
    // -------------------------------------------------------------------------

    /**
     * Atomically adds positive step and duration deltas to sparse {@code minute_steps}
     * for {@code (dateInt, minuteOfDay)}. Skips empty writes so idle minutes consume zero rows.
     */
    public synchronized void addMinuteDelta(int dateInt, int minuteOfDay, long deltaSteps, long deltaDurationMs) {
        if (minuteOfDay < 0 || minuteOfDay > 1439) {
            throw new IllegalArgumentException("minuteOfDay must be in 0..1439, got " + minuteOfDay);
        }
        long safeSteps = Math.max(0L, deltaSteps);
        long safeDur = Math.max(0L, deltaDurationMs);
        if (safeSteps == 0L && safeDur == 0L) {
            return;
        }
        // Sparse storage invariant: never create a row with 0 steps
        if (safeSteps == 0L) {
            return;
        }

        SQLiteDatabase db = getWritableDatabase();
        db.beginTransaction();
        try {
            addMinuteDeltaInTx(db, dateInt, minuteOfDay, safeSteps, safeDur);
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
    }

    /**
     * Returns all non-zero sparse minute buckets for {@code dateInt}, ordered ascending by minute.
     */
    public synchronized List<MinuteBucket> getDayMinuteBuckets(int dateInt) {
        List<MinuteBucket> result = new ArrayList<>();
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT " + COL_MINUTE + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS
                        + " FROM " + TABLE_MINUTE_STEPS
                        + " WHERE " + COL_DATE + " = ? AND " + COL_STEP_COUNT + " > 0"
                        + " ORDER BY " + COL_MINUTE + " ASC",
                new String[]{String.valueOf(dateInt)}
        )) {
            while (cursor.moveToNext()) {
                int minute = cursor.getInt(0);
                if (minute < 0 || minute > 1439) {
                    continue;
                }
                long rawSteps = cursor.getLong(1);
                long rawDur = cursor.getLong(2);
                int steps = rawSteps <= 0L ? 0 : (int) Math.min(MAX_MINUTE_STEPS, rawSteps);
                if (steps <= 0) {
                    continue;
                }
                long dur = Math.max(0L, Math.min(MAX_MINUTE_DURATION_MS, rawDur));
                result.add(new MinuteBucket(minute, steps, dur));
            }
        }
        return result;
    }

    /**
     * Atomically replaces all sparse minute buckets for {@code dateInt} (used for sync reconciliation).
     * Deduplicates minutes, drops zero-step entries, and clamps values to per-minute sanity caps.
     */
    public synchronized int replaceDayMinuteBuckets(int dateInt, List<MinuteBucket> buckets) {
        Map<Integer, long[]> merged = new TreeMap<>();
        if (buckets != null) {
            for (MinuteBucket b : buckets) {
                if (b == null || b.minute < 0 || b.minute > 1439 || b.steps <= 0) {
                    continue;
                }
                long[] acc = merged.get(b.minute);
                if (acc == null) {
                    acc = new long[]{0L, 0L};
                    merged.put(b.minute, acc);
                }
                acc[0] += Math.max(0, b.steps);
                acc[1] += Math.max(0L, b.durationMs);
            }
        }

        SQLiteDatabase db = getWritableDatabase();
        int inserted = 0;
        db.beginTransaction();
        try {
            db.delete(TABLE_MINUTE_STEPS, COL_DATE + " = ?", new String[]{String.valueOf(dateInt)});
            if (!merged.isEmpty()) {
                SQLiteStatement stmt = db.compileStatement(
                        "INSERT INTO " + TABLE_MINUTE_STEPS
                                + " (" + COL_DATE + ", " + COL_MINUTE + ", " + COL_STEP_COUNT + ", " + COL_ACTIVE_DURATION_MS + ")"
                                + " VALUES (?, ?, ?, ?)"
                );
                try {
                    for (Map.Entry<Integer, long[]> entry : merged.entrySet()) {
                        long clampedSteps = Math.min(MAX_MINUTE_STEPS, entry.getValue()[0]);
                        if (clampedSteps <= 0L) {
                            continue;
                        }
                        long clampedDur = Math.max(0L, Math.min(MAX_MINUTE_DURATION_MS, entry.getValue()[1]));
                        stmt.clearBindings();
                        stmt.bindLong(1, dateInt);
                        stmt.bindLong(2, entry.getKey());
                        stmt.bindLong(3, clampedSteps);
                        stmt.bindLong(4, clampedDur);
                        stmt.executeInsert();
                        inserted++;
                    }
                } finally {
                    stmt.close();
                }
            }
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return inserted;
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
     * SPEC §4.2 sanity sweep: zeroes out corrupt hourly rows and deletes corrupt/zero minute rows.
     * Returns the number of sanitized hourly rows.
     */
    public synchronized int runSanitySweep() {
        SQLiteDatabase db = getWritableDatabase();
        int hourlyUpdated;
        SQLiteStatement stmt = db.compileStatement(
                "UPDATE " + TABLE_HOURLY_STEPS
                        + " SET " + COL_STEP_COUNT + " = 0, " + COL_ACTIVE_DURATION_MS + " = 0"
                        + " WHERE " + COL_STEP_COUNT + " < 0"
                        + " OR " + COL_STEP_COUNT + " > " + MAX_SANE_STEPS
                        + " OR " + COL_ACTIVE_DURATION_MS + " < 0"
                        + " OR " + COL_ACTIVE_DURATION_MS + " > " + MAX_SANE_DURATION_MS
        );
        try {
            hourlyUpdated = stmt.executeUpdateDelete();
        } finally {
            stmt.close();
        }

        // Remove invalid/empty rows in minute_steps
        db.delete(
                TABLE_MINUTE_STEPS,
                COL_MINUTE + " < 0 OR " + COL_MINUTE + " > 1439 OR " + COL_STEP_COUNT + " <= 0"
                        + " OR " + COL_STEP_COUNT + " > " + MAX_SANE_STEPS
                        + " OR " + COL_ACTIVE_DURATION_MS + " < 0",
                null
        );
        return hourlyUpdated;
    }

    /**
     * SPEC §4.2: prunes past dates (date != todayDateInt) whose 24-hour sum of step_count == 0,
     * plus any empty past rows in {@code minute_steps}.
     * Returns the number of deleted hourly rows.
     */
    public synchronized int pruneZeroStepPastDays(int todayDateInt) {
        SQLiteDatabase db = getWritableDatabase();
        int deletedHourly;
        db.beginTransaction();
        try {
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
                deletedHourly = stmt.executeUpdateDelete();
            } finally {
                stmt.close();
            }

            // Also prune any empty past rows in minute_steps if any exist
            db.delete(
                    TABLE_MINUTE_STEPS,
                    COL_DATE + " != ? AND " + COL_STEP_COUNT + " <= 0",
                    new String[]{String.valueOf(todayDateInt)}
            );
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return deletedHourly;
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

    // -------------------------------------------------------------------------
    // Explicit GPS Walk Sessions & Points CRUD (v2)
    // -------------------------------------------------------------------------

    public synchronized void insertWalkSession(WalkSessionRecord session) {
        if (session == null || session.id == null || session.id.isEmpty()) {
            throw new IllegalArgumentException("WalkSessionRecord with non-empty id is required");
        }
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put(COL_ID, session.id);
        cv.put(COL_DATE, session.dateInt);
        cv.put(COL_STARTED_AT_MS, session.startedAtMs);
        if (session.endedAtMs != null) {
            cv.put(COL_ENDED_AT_MS, session.endedAtMs);
        } else {
            cv.putNull(COL_ENDED_AT_MS);
        }
        cv.put(COL_STATUS, session.status);
        cv.put(COL_TITLE, session.title);
        cv.put(COL_NOTES, session.notes);
        cv.put(COL_STEPS, session.steps);
        cv.put(COL_ACTIVE_DURATION_MS, session.activeDurationMs);
        cv.put(COL_PAUSED_DURATION_MS, session.pausedDurationMs);
        cv.put(COL_GPS_DISTANCE_M, session.gpsDistanceM);
        cv.put(COL_STEP_DISTANCE_M, session.stepDistanceM);
        cv.put(COL_AVG_SPEED_MPS, session.avgSpeedMps);
        cv.put(COL_ELEVATION_GAIN_M, session.elevationGainM);
        if (session.bboxJson != null) {
            cv.put(COL_BBOX_JSON, session.bboxJson);
        } else {
            cv.putNull(COL_BBOX_JSON);
        }
        if (session.polyline != null) {
            cv.put(COL_POLYLINE, session.polyline);
        } else {
            cv.putNull(COL_POLYLINE);
        }
        if (session.splitsJson != null) {
            cv.put(COL_SPLITS_JSON, session.splitsJson);
        } else {
            cv.putNull(COL_SPLITS_JSON);
        }
        cv.put(COL_POINT_COUNT, session.pointCount);
        cv.put(COL_UPDATED_AT_MS, session.updatedAtMs);
        if (session.deletedAtMs != null) {
            cv.put(COL_DELETED_AT_MS, session.deletedAtMs);
        } else {
            cv.putNull(COL_DELETED_AT_MS);
        }
        db.insertWithOnConflict(TABLE_WALK_SESSIONS, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public synchronized void appendWalkPoint(WalkPointRecord point) {
        if (point == null || point.sessionId == null || point.sessionId.isEmpty()) {
            throw new IllegalArgumentException("WalkPointRecord with non-empty sessionId is required");
        }
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put(COL_SESSION_ID, point.sessionId);
        cv.put(COL_SEQ, point.seq);
        cv.put(COL_TS_MS, point.tsMs);
        cv.put(COL_LAT_E6, point.latE6);
        cv.put(COL_LON_E6, point.lonE6);
        if (point.altM != null && !Double.isNaN(point.altM) && !Double.isInfinite(point.altM)) {
            cv.put(COL_ALT_M, point.altM);
        } else {
            cv.putNull(COL_ALT_M);
        }
        cv.put(COL_ACCURACY_M, point.accuracyM);
        cv.put(COL_SPEED_MPS, point.speedMps);
        cv.put(COL_CUM_STEPS, point.cumSteps);
        cv.put(COL_SEGMENT_BREAK, point.segmentBreak ? 1 : 0);
        db.insertWithOnConflict(TABLE_WALK_POINTS, null, cv, SQLiteDatabase.CONFLICT_REPLACE);
    }

    public synchronized void updateWalkSessionProgress(
            String id,
            String status,
            int steps,
            long activeDurationMs,
            long pausedDurationMs,
            double gpsDistanceM,
            double stepDistanceM,
            double avgSpeedMps,
            double elevationGainM,
            int pointCount,
            long updatedAtMs
    ) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put(COL_STATUS, status);
        cv.put(COL_STEPS, Math.max(0, steps));
        cv.put(COL_ACTIVE_DURATION_MS, Math.max(0L, activeDurationMs));
        cv.put(COL_PAUSED_DURATION_MS, Math.max(0L, pausedDurationMs));
        cv.put(COL_GPS_DISTANCE_M, Math.max(0.0, gpsDistanceM));
        cv.put(COL_STEP_DISTANCE_M, Math.max(0.0, stepDistanceM));
        cv.put(COL_AVG_SPEED_MPS, Math.max(0.0, avgSpeedMps));
        cv.put(COL_ELEVATION_GAIN_M, Math.max(0.0, elevationGainM));
        cv.put(COL_POINT_COUNT, Math.max(0, pointCount));
        cv.put(COL_UPDATED_AT_MS, updatedAtMs);
        db.update(TABLE_WALK_SESSIONS, cv, COL_ID + " = ?", new String[]{id});
    }

    public synchronized void updateWalkSessionStatus(String id, String status, long updatedAtMs) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put(COL_STATUS, status);
        cv.put(COL_UPDATED_AT_MS, updatedAtMs);
        db.update(TABLE_WALK_SESSIONS, cv, COL_ID + " = ?", new String[]{id});
    }

    public synchronized void finalizeWalkSession(
            String id,
            String status,
            long endedAtMs,
            String title,
            String notes,
            int steps,
            long activeDurationMs,
            long pausedDurationMs,
            double gpsDistanceM,
            double stepDistanceM,
            double avgSpeedMps,
            double elevationGainM,
            String bboxJson,
            String polyline,
            String splitsJson,
            int pointCount,
            long updatedAtMs
    ) {
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        cv.put(COL_STATUS, status);
        cv.put(COL_ENDED_AT_MS, endedAtMs);
        if (title != null) {
            cv.put(COL_TITLE, title);
        }
        if (notes != null) {
            cv.put(COL_NOTES, notes);
        }
        cv.put(COL_STEPS, Math.max(0, steps));
        cv.put(COL_ACTIVE_DURATION_MS, Math.max(0L, activeDurationMs));
        cv.put(COL_PAUSED_DURATION_MS, Math.max(0L, pausedDurationMs));
        cv.put(COL_GPS_DISTANCE_M, Math.max(0.0, gpsDistanceM));
        cv.put(COL_STEP_DISTANCE_M, Math.max(0.0, stepDistanceM));
        cv.put(COL_AVG_SPEED_MPS, Math.max(0.0, avgSpeedMps));
        cv.put(COL_ELEVATION_GAIN_M, Math.max(0.0, elevationGainM));
        if (bboxJson != null) {
            cv.put(COL_BBOX_JSON, bboxJson);
        } else {
            cv.putNull(COL_BBOX_JSON);
        }
        if (polyline != null) {
            cv.put(COL_POLYLINE, polyline);
        } else {
            cv.putNull(COL_POLYLINE);
        }
        if (splitsJson != null) {
            cv.put(COL_SPLITS_JSON, splitsJson);
        } else {
            cv.putNull(COL_SPLITS_JSON);
        }
        cv.put(COL_POINT_COUNT, Math.max(0, pointCount));
        cv.put(COL_UPDATED_AT_MS, updatedAtMs);
        db.update(TABLE_WALK_SESSIONS, cv, COL_ID + " = ?", new String[]{id});
    }

    public synchronized WalkSessionRecord getWalkSession(String id) {
        if (id == null || id.isEmpty()) {
            return null;
        }
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT * FROM " + TABLE_WALK_SESSIONS + " WHERE " + COL_ID + " = ? LIMIT 1",
                new String[]{id}
        )) {
            if (cursor.moveToFirst()) {
                return readWalkSessionRow(cursor);
            }
        }
        return null;
    }

    /**
     * Returns the most recent unfinished walk session ({@code status IN ('recording', 'paused')}),
     * used for live queries and crash/process-death recovery.
     */
    public synchronized WalkSessionRecord getActiveWalkSession() {
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT * FROM " + TABLE_WALK_SESSIONS
                        + " WHERE " + COL_STATUS + " IN (?, ?) AND " + COL_DELETED_AT_MS + " IS NULL"
                        + " ORDER BY " + COL_STARTED_AT_MS + " DESC LIMIT 1",
                new String[]{WALK_STATUS_RECORDING, WALK_STATUS_PAUSED}
        )) {
            if (cursor.moveToFirst()) {
                return readWalkSessionRow(cursor);
            }
        }
        return null;
    }

    /**
     * Lists non-deleted completed walk sessions in {@code [startDateInt, endDateInt]} (inclusive).
     * Pass {@code startDateInt <= 0} or {@code endDateInt <= 0} to leave that bound open.
     */
    public synchronized List<WalkSessionRecord> getWalkSessions(int startDateInt, int endDateInt) {
        List<WalkSessionRecord> list = new ArrayList<>();
        StringBuilder sql = new StringBuilder();
        List<String> args = new ArrayList<>();
        sql.append("SELECT * FROM ").append(TABLE_WALK_SESSIONS)
                .append(" WHERE ").append(COL_STATUS).append(" = ?")
                .append(" AND ").append(COL_DELETED_AT_MS).append(" IS NULL");
        args.add(WALK_STATUS_COMPLETED);

        if (startDateInt > 0) {
            sql.append(" AND ").append(COL_DATE).append(" >= ?");
            args.add(String.valueOf(startDateInt));
        }
        if (endDateInt > 0) {
            sql.append(" AND ").append(COL_DATE).append(" <= ?");
            args.add(String.valueOf(endDateInt));
        }
        sql.append(" ORDER BY ").append(COL_STARTED_AT_MS).append(" DESC");

        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(sql.toString(), args.toArray(new String[0]))) {
            while (cursor.moveToNext()) {
                list.add(readWalkSessionRow(cursor));
            }
        }
        return list;
    }

    public synchronized List<WalkPointRecord> getWalkPoints(String sessionId) {
        List<WalkPointRecord> points = new ArrayList<>();
        if (sessionId == null || sessionId.isEmpty()) {
            return points;
        }
        SQLiteDatabase db = getReadableDatabase();
        try (Cursor cursor = db.rawQuery(
                "SELECT " + COL_SESSION_ID + ", " + COL_SEQ + ", " + COL_TS_MS + ", "
                        + COL_LAT_E6 + ", " + COL_LON_E6 + ", " + COL_ALT_M + ", "
                        + COL_ACCURACY_M + ", " + COL_SPEED_MPS + ", " + COL_CUM_STEPS + ", "
                        + COL_SEGMENT_BREAK
                        + " FROM " + TABLE_WALK_POINTS
                        + " WHERE " + COL_SESSION_ID + " = ?"
                        + " ORDER BY " + COL_SEQ + " ASC",
                new String[]{sessionId}
        )) {
            while (cursor.moveToNext()) {
                Double altM = cursor.isNull(5) ? null : cursor.getDouble(5);
                points.add(new WalkPointRecord(
                        cursor.getString(0),
                        cursor.getInt(1),
                        cursor.getLong(2),
                        cursor.getInt(3),
                        cursor.getInt(4),
                        altM,
                        cursor.getFloat(6),
                        cursor.getFloat(7),
                        cursor.getInt(8),
                        cursor.getInt(9) != 0
                ));
            }
        }
        return points;
    }

    public synchronized boolean updateWalkMeta(String id, String title, String notes, long updatedAtMs) {
        if (id == null || id.isEmpty()) {
            return false;
        }
        SQLiteDatabase db = getWritableDatabase();
        ContentValues cv = new ContentValues();
        if (title != null) {
            cv.put(COL_TITLE, title);
        }
        if (notes != null) {
            cv.put(COL_NOTES, notes);
        }
        cv.put(COL_UPDATED_AT_MS, updatedAtMs);
        int rows = db.update(
                TABLE_WALK_SESSIONS,
                cv,
                COL_ID + " = ? AND " + COL_DELETED_AT_MS + " IS NULL",
                new String[]{id}
        );
        return rows > 0;
    }

    public synchronized boolean softDeleteWalkSession(String id, long nowMs) {
        if (id == null || id.isEmpty()) {
            return false;
        }
        SQLiteDatabase db = getWritableDatabase();
        int rows;
        db.beginTransaction();
        try {
            ContentValues cv = new ContentValues();
            cv.put(COL_DELETED_AT_MS, nowMs);
            cv.put(COL_UPDATED_AT_MS, nowMs);
            rows = db.update(TABLE_WALK_SESSIONS, cv, COL_ID + " = ?", new String[]{id});
            db.delete(TABLE_WALK_POINTS, COL_SESSION_ID + " = ?", new String[]{id});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return rows > 0;
    }

    public synchronized boolean discardWalkSession(String id, long nowMs) {
        if (id == null || id.isEmpty()) {
            return false;
        }
        SQLiteDatabase db = getWritableDatabase();
        int rows;
        db.beginTransaction();
        try {
            ContentValues cv = new ContentValues();
            cv.put(COL_STATUS, WALK_STATUS_DISCARDED);
            cv.put(COL_ENDED_AT_MS, nowMs);
            cv.put(COL_DELETED_AT_MS, nowMs);
            cv.put(COL_UPDATED_AT_MS, nowMs);
            rows = db.update(TABLE_WALK_SESSIONS, cv, COL_ID + " = ?", new String[]{id});
            db.delete(TABLE_WALK_POINTS, COL_SESSION_ID + " = ?", new String[]{id});
            db.setTransactionSuccessful();
        } finally {
            db.endTransaction();
        }
        return rows > 0;
    }

    private static WalkSessionRecord readWalkSessionRow(Cursor c) {
        int idxId = c.getColumnIndexOrThrow(COL_ID);
        int idxDate = c.getColumnIndexOrThrow(COL_DATE);
        int idxStarted = c.getColumnIndexOrThrow(COL_STARTED_AT_MS);
        int idxEnded = c.getColumnIndexOrThrow(COL_ENDED_AT_MS);
        int idxStatus = c.getColumnIndexOrThrow(COL_STATUS);
        int idxTitle = c.getColumnIndexOrThrow(COL_TITLE);
        int idxNotes = c.getColumnIndexOrThrow(COL_NOTES);
        int idxSteps = c.getColumnIndexOrThrow(COL_STEPS);
        int idxActiveDur = c.getColumnIndexOrThrow(COL_ACTIVE_DURATION_MS);
        int idxPausedDur = c.getColumnIndexOrThrow(COL_PAUSED_DURATION_MS);
        int idxGpsDist = c.getColumnIndexOrThrow(COL_GPS_DISTANCE_M);
        int idxStepDist = c.getColumnIndexOrThrow(COL_STEP_DISTANCE_M);
        int idxAvgSpeed = c.getColumnIndexOrThrow(COL_AVG_SPEED_MPS);
        int idxElevGain = c.getColumnIndexOrThrow(COL_ELEVATION_GAIN_M);
        int idxBbox = c.getColumnIndexOrThrow(COL_BBOX_JSON);
        int idxPolyline = c.getColumnIndexOrThrow(COL_POLYLINE);
        int idxSplits = c.getColumnIndexOrThrow(COL_SPLITS_JSON);
        int idxPointCount = c.getColumnIndexOrThrow(COL_POINT_COUNT);
        int idxUpdated = c.getColumnIndexOrThrow(COL_UPDATED_AT_MS);
        int idxDeleted = c.getColumnIndexOrThrow(COL_DELETED_AT_MS);

        return new WalkSessionRecord(
                c.getString(idxId),
                c.getInt(idxDate),
                c.getLong(idxStarted),
                c.isNull(idxEnded) ? null : c.getLong(idxEnded),
                c.getString(idxStatus),
                c.isNull(idxTitle) ? "" : c.getString(idxTitle),
                c.isNull(idxNotes) ? "" : c.getString(idxNotes),
                c.getInt(idxSteps),
                c.getLong(idxActiveDur),
                c.getLong(idxPausedDur),
                c.getDouble(idxGpsDist),
                c.getDouble(idxStepDist),
                c.getDouble(idxAvgSpeed),
                c.getDouble(idxElevGain),
                c.isNull(idxBbox) ? null : c.getString(idxBbox),
                c.isNull(idxPolyline) ? null : c.getString(idxPolyline),
                c.isNull(idxSplits) ? null : c.getString(idxSplits),
                c.getInt(idxPointCount),
                c.getLong(idxUpdated),
                c.isNull(idxDeleted) ? null : c.getLong(idxDeleted)
        );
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
