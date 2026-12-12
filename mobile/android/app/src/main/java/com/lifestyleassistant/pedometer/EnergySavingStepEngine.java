package com.lifestyleassistant.pedometer;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Deque;
import java.util.List;

/**
 * Software Accelerometer — Energy-Saving (5 Hz) Step Engine (SPEC §3.4).
 *
 * Operates directly on 5 Hz (200 ms) resampled (x, y, z, crtTimeMs) ticks:
 * - Stage 1 (IDLE_GATE): 30-sample (6.0 s) sliding window computing per-axis total variation.
 *   Wakes to Stage 2 and replays all buffered samples when >= 2 axes exceed 24.0 / g_wake.
 *   Signals isIdle() == true when 0 axes exceed threshold for > 30 consecutive ticks.
 * - Stage 2 (CADENCE): 3 per-axis high-pass EMAs (alpha = 0.5, deadband +-0.3 / g_cad,
 *   5 peaks + 5 troughs each) + L1-sum high-pass EMA (alpha = 0.94, 12 zero-crossings).
 *   Evaluates 4-tier (S_sum, S_axis) pass condition; confirms after 3 consecutive passing windows,
 *   tracks +1 step per passing cycle, and returns to Stage 1 after 2 consecutive failing windows.
 *
 * Pure Java — zero Android framework imports.
 */
public class EnergySavingStepEngine implements AccelerometerDspFrontEnd.ResampledTickListener {

    public enum Stage {
        IDLE_GATE,
        CADENCE
    }

    public interface StepEmissionListener {
        void onSteps(int steps, long durationMs);
    }

    public static final int IDLE_WINDOW_SIZE = 30;
    public static final int IDLE_QUIET_TICK_THRESHOLD = 30; // strictly > 30
    public static final int AXIS_EXTREMA_CAPACITY = 5;
    public static final int SUM_CROSSINGS_CAPACITY = 12;
    public static final int REQUIRED_CONFIRM_WINDOWS = 3;
    public static final int FAIL_WINDOWS_TO_RESET = 2;
    public static final long MAX_STEP_DURATION_MS = 1_500L;
    public static final long DEFAULT_STEP_DURATION_MS = 600L;
    public static final long MAX_AVG_SUM_INTERVAL_MS = 800L;
    public static final long GAP_PENALTY_THRESHOLD_MS = 1_400L;
    public static final long MIN_AXIS_PERIOD_MS = 300L;
    public static final long WINDOW_TIMEOUT_MS = 1_600L;
    public static final long MAX_SLEEP_EXTRAPOLATION_DELAY_MS = 3_000L;
    public static final int MAX_EXTRAPOLATED_STEPS = 60;

    private static final class Sample {
        final double x;
        final double y;
        final double z;
        final long timeMs;

        Sample(double x, double y, double z, long timeMs) {
            this.x = x;
            this.y = y;
            this.z = z;
            this.timeMs = timeMs;
        }
    }

    private static final class Extremum {
        final double value;
        final long timeMs;

        Extremum(double value, long timeMs) {
            this.value = value;
            this.timeMs = timeMs;
        }
    }

    private SensitivityTable.Params params;
    private StepEmissionListener listener;
    private Stage stage = Stage.IDLE_GATE;

    // Stage 1: Idle / Wake gate state
    private final List<Sample> idleWindow = new ArrayList<>(IDLE_WINDOW_SIZE);
    private int quietTickCount = 0;
    private boolean idle = false;
    private int lastReplayedCount = 0;

    // Stage 2: 3 per-axis high-pass EMA channels (alpha = 0.5)
    private boolean stage2Initialized = false;
    private final double[] axisLp = new double[3];
    private final int[] axisPolarity = new int[3]; // -1, 0, +1
    private final double[] axisCurrentExtremum = new double[3];
    private final long[] axisCurrentExtremumTime = new long[3];
    private final List<Deque<Extremum>> axisPeaks = new ArrayList<>(3);
    private final List<Deque<Extremum>> axisTroughs = new ArrayList<>(3);

    // Stage 2: L1-sum high-pass EMA channel (alpha = 0.94 decay)
    private double sumLp = 0.0;
    private int sumPolarity = 0;
    private final Deque<Long> sumCrossings = new ArrayDeque<>(SUM_CROSSINGS_CAPACITY);

    // Stage 2: Window & confirmation state
    private long stage2StartTimeMs = 0L;
    private long lastEvalTimeMs = 0L;
    private long lastStepTimeMs = 0L;
    private int crossingsSinceEval = 0;
    private int consecutivePassWindows = 0;
    private int consecutiveFailWindows = 0;
    private boolean walkingConfirmed = false;
    private int lastSumScore = 0;
    private int lastAxisScore = 0;

    // Sleep extrapolation state
    private boolean sleepCorrectionEnabled = true;
    private long lastSleepWakeTimeMs = -1L;
    private long pendingSleepDurationMs = 0L;

    public EnergySavingStepEngine(int sensitivity, StepEmissionListener listener) {
        this.params = SensitivityTable.forSensitivity(sensitivity);
        this.listener = listener;
        for (int a = 0; a < 3; a++) {
            axisPeaks.add(new ArrayDeque<>(AXIS_EXTREMA_CAPACITY));
            axisTroughs.add(new ArrayDeque<>(AXIS_EXTREMA_CAPACITY));
        }
    }

    public EnergySavingStepEngine() {
        this(SensitivityTable.DEFAULT_SENSITIVITY, null);
    }

    public void setStepEmissionListener(StepEmissionListener listener) {
        this.listener = listener;
    }

    public void setSensitivity(int sensitivity) {
        this.params = SensitivityTable.forSensitivity(sensitivity);
    }

    public SensitivityTable.Params getParams() {
        return params;
    }

    public void setSleepCorrectionEnabled(boolean enabled) {
        this.sleepCorrectionEnabled = enabled;
    }

    public void notifyWakeFromSleep(long wakeTimeMs, long sleepDurationMs) {
        this.lastSleepWakeTimeMs = wakeTimeMs;
        this.pendingSleepDurationMs = Math.max(0L, sleepDurationMs);
    }

    public Stage getStage() {
        return stage;
    }

    public boolean isIdle() {
        return idle;
    }

    public boolean isWalkingConfirmed() {
        return walkingConfirmed;
    }

    public int getLastReplayedCount() {
        return lastReplayedCount;
    }

    public int getLastSumScore() {
        return lastSumScore;
    }

    public int getLastAxisScore() {
        return lastAxisScore;
    }

    public void reset() {
        stage = Stage.IDLE_GATE;
        idleWindow.clear();
        quietTickCount = 0;
        idle = false;
        lastReplayedCount = 0;
        resetStage2State();
        lastSleepWakeTimeMs = -1L;
        pendingSleepDurationMs = 0L;
    }

    private void resetStage2State() {
        stage2Initialized = false;
        for (int a = 0; a < 3; a++) {
            axisLp[a] = 0.0;
            axisPolarity[a] = 0;
            axisCurrentExtremum[a] = 0.0;
            axisCurrentExtremumTime[a] = 0L;
            axisPeaks.get(a).clear();
            axisTroughs.get(a).clear();
        }
        sumLp = 0.0;
        sumPolarity = 0;
        sumCrossings.clear();
        stage2StartTimeMs = 0L;
        lastEvalTimeMs = 0L;
        lastStepTimeMs = 0L;
        crossingsSinceEval = 0;
        consecutivePassWindows = 0;
        consecutiveFailWindows = 0;
        walkingConfirmed = false;
        lastSumScore = 0;
        lastAxisScore = 0;
    }

    /**
     * Exact 4-tier pass condition from SPEC §3.4.
     */
    public static boolean meetsPassCondition(int sSum, int sAxis) {
        return (sSum >= 9 && sAxis >= 16)
                || (sSum >= 8 && sAxis >= 20)
                || (sSum >= 7 && sAxis >= 21)
                || (sSum >= 6 && sAxis >= 30);
    }

    @Override
    public void onTick(double x, double y, double z, long crtTimeMs) {
        if (stage == Stage.IDLE_GATE) {
            processIdleGateTick(x, y, z, crtTimeMs);
        } else {
            processCadenceTick(x, y, z, crtTimeMs, false);
        }
    }

    private void processIdleGateTick(double x, double y, double z, long crtTimeMs) {
        if (idleWindow.size() >= IDLE_WINDOW_SIZE) {
            idleWindow.remove(0);
        }
        idleWindow.add(new Sample(x, y, z, crtTimeMs));

        double vx = 0.0;
        double vy = 0.0;
        double vz = 0.0;
        for (int k = 1; k < idleWindow.size(); k++) {
            Sample prev = idleWindow.get(k - 1);
            Sample curr = idleWindow.get(k);
            vx += Math.abs(curr.x - prev.x);
            vy += Math.abs(curr.y - prev.y);
            vz += Math.abs(curr.z - prev.z);
        }

        double threshold = params.wakeThreshold;
        int activeAxes = 0;
        if (vx > threshold) activeAxes++;
        if (vy > threshold) activeAxes++;
        if (vz > threshold) activeAxes++;

        if (activeAxes >= 2) {
            quietTickCount = 0;
            idle = false;
            stage = Stage.CADENCE;
            resetStage2State();

            List<Sample> replayBuffer = new ArrayList<>(idleWindow);
            idleWindow.clear();
            lastReplayedCount = replayBuffer.size();
            stage2StartTimeMs = replayBuffer.get(0).timeMs;
            lastEvalTimeMs = stage2StartTimeMs;
            lastStepTimeMs = stage2StartTimeMs;

            // Replay all buffered samples into Stage 2 filters without triggering premature fail exits
            for (Sample s : replayBuffer) {
                processCadenceTick(s.x, s.y, s.z, s.timeMs, true);
            }
            // Perform initial window evaluation on the replayed buffer
            Sample lastSample = replayBuffer.get(replayBuffer.size() - 1);
            evaluateCadenceWindow(lastSample.timeMs, true);
            crossingsSinceEval = 0;
            lastEvalTimeMs = lastSample.timeMs;
        } else if (activeAxes == 0) {
            quietTickCount++;
            if (quietTickCount > IDLE_QUIET_TICK_THRESHOLD) {
                idle = true;
            }
        } else {
            quietTickCount = 0;
            idle = false;
        }
    }

    private void processCadenceTick(double x, double y, double z, long timeMs, boolean replaying) {
        double[] raw = {x, y, z};
        double magnitude = Math.abs(x) + Math.abs(y) + Math.abs(z);
        double deadband = params.cadenceThreshold;

        if (!stage2Initialized) {
            for (int a = 0; a < 3; a++) {
                axisLp[a] = raw[a];
            }
            sumLp = magnitude;
            stage2Initialized = true;
            return;
        }

        // 1. Per-axis high-pass EMA (alpha = 0.5)
        for (int a = 0; a < 3; a++) {
            axisLp[a] = 0.5 * axisLp[a] + 0.5 * raw[a];
            double hp = raw[a] - axisLp[a];

            if (hp > deadband) {
                if (axisPolarity[a] == 1) {
                    if (hp > axisCurrentExtremum[a]) {
                        axisCurrentExtremum[a] = hp;
                        axisCurrentExtremumTime[a] = timeMs;
                    }
                } else {
                    if (axisPolarity[a] == -1) {
                        addBounded(axisTroughs.get(a), new Extremum(axisCurrentExtremum[a], axisCurrentExtremumTime[a]), AXIS_EXTREMA_CAPACITY);
                    }
                    axisPolarity[a] = 1;
                    axisCurrentExtremum[a] = hp;
                    axisCurrentExtremumTime[a] = timeMs;
                }
            } else if (hp < -deadband) {
                if (axisPolarity[a] == -1) {
                    if (hp < axisCurrentExtremum[a]) {
                        axisCurrentExtremum[a] = hp;
                        axisCurrentExtremumTime[a] = timeMs;
                    }
                } else {
                    if (axisPolarity[a] == 1) {
                        addBounded(axisPeaks.get(a), new Extremum(axisCurrentExtremum[a], axisCurrentExtremumTime[a]), AXIS_EXTREMA_CAPACITY);
                    }
                    axisPolarity[a] = -1;
                    axisCurrentExtremum[a] = hp;
                    axisCurrentExtremumTime[a] = timeMs;
                }
            }
        }

        // 2. L1-sum high-pass EMA (alpha = 0.94 baseline decay)
        sumLp = 0.94 * sumLp + 0.06 * magnitude;
        double sumHp = magnitude - sumLp;
        if (sumHp > deadband) {
            if (sumPolarity == -1) {
                addBounded(sumCrossings, timeMs, SUM_CROSSINGS_CAPACITY);
                crossingsSinceEval++;
            }
            sumPolarity = 1;
        } else if (sumHp < -deadband) {
            if (sumPolarity == 1) {
                addBounded(sumCrossings, timeMs, SUM_CROSSINGS_CAPACITY);
                crossingsSinceEval++;
            }
            sumPolarity = -1;
        }

        if (replaying) {
            return;
        }

        // Evaluate window every completed full cycle (2 crossings) or on stillness timeout
        if (crossingsSinceEval >= 2 || (timeMs - lastEvalTimeMs) >= WINDOW_TIMEOUT_MS) {
            evaluateCadenceWindow(timeMs, false);
            crossingsSinceEval = 0;
            lastEvalTimeMs = timeMs;
        }
    }

    private void evaluateCadenceWindow(long nowMs, boolean isInitialReplayEval) {
        int sSum = computeSumRegularityScore(nowMs);
        int sAxis = computeAxisConsistencyScore(nowMs);
        lastSumScore = sSum;
        lastAxisScore = sAxis;

        boolean pass = meetsPassCondition(sSum, sAxis);
        if (pass) {
            consecutiveFailWindows = 0;
            if (!walkingConfirmed) {
                consecutivePassWindows++;
                if (consecutivePassWindows >= REQUIRED_CONFIRM_WINDOWS) {
                    walkingConfirmed = true;
                    int initialSteps = (sSum + 1) / 2 + 3;
                    long avgStepMs = estimateAverageStepMs();
                    long batchDurMs = Math.min(initialSteps * avgStepMs, initialSteps * MAX_STEP_DURATION_MS);

                    // Optional sleep extrapolation (SPEC §3.4: within <= 3,000 ms of wake)
                    if (sleepCorrectionEnabled && pendingSleepDurationMs > 0L && lastSleepWakeTimeMs >= 0L) {
                        long delayAfterWakeMs = stage2StartTimeMs - lastSleepWakeTimeMs;
                        if (delayAfterWakeMs >= 0L && delayAfterWakeMs <= MAX_SLEEP_EXTRAPOLATION_DELAY_MS) {
                            long halfSleepMs = pendingSleepDurationMs / 2L;
                            int extraSteps = (int) Math.min(halfSleepMs / avgStepMs, MAX_EXTRAPOLATED_STEPS);
                            if (extraSteps > 0) {
                                initialSteps += extraSteps;
                                batchDurMs += extraSteps * avgStepMs;
                            }
                        }
                        pendingSleepDurationMs = 0L;
                    }

                    lastStepTimeMs = nowMs;
                    if (listener != null) {
                        listener.onSteps(initialSteps, batchDurMs);
                    }
                }
            } else {
                long cycleDur = nowMs - lastStepTimeMs;
                if (cycleDur <= 0L) {
                    cycleDur = DEFAULT_STEP_DURATION_MS;
                }
                cycleDur = Math.min(cycleDur, MAX_STEP_DURATION_MS);
                lastStepTimeMs = nowMs;
                if (listener != null) {
                    listener.onSteps(1, cycleDur);
                }
            }
        } else {
            consecutivePassWindows = 0;
            if (!isInitialReplayEval) {
                consecutiveFailWindows++;
                if (consecutiveFailWindows >= FAIL_WINDOWS_TO_RESET) {
                    resetStage2State();
                    stage = Stage.IDLE_GATE;
                    quietTickCount = 0;
                    idle = false;
                }
            }
        }
    }

    private int computeSumRegularityScore(long nowMs) {
        if (sumCrossings.size() < 2) {
            return 0;
        }
        Long[] times = sumCrossings.toArray(new Long[0]);
        int n = times.length;
        long totalSpan = times[n - 1] - times[0];
        if (totalSpan <= 0L) {
            return 0;
        }
        double avgInterval = (double) totalSpan / (n - 1);
        if (avgInterval > MAX_AVG_SUM_INTERVAL_MS) {
            return 0;
        }

        int score = 0;
        for (int i = 1; i < n; i++) {
            long dt = times[i] - times[i - 1];
            if (dt >= GAP_PENALTY_THRESHOLD_MS) {
                score -= 3;
            } else if (dt >= 150L && dt <= 1_000L
                    && Math.abs(dt - avgInterval) <= Math.max(250.0, 0.55 * avgInterval)) {
                score++;
            }
        }

        // Penalize staleness since the most recent crossing
        long staleness = nowMs - times[n - 1];
        if (staleness >= GAP_PENALTY_THRESHOLD_MS) {
            score -= 6;
        }

        return Math.max(0, score);
    }

    private int computeAxisConsistencyScore(long nowMs) {
        int totalScore = 0;
        double gCad = params.cadenceGain;

        for (int a = 0; a < 3; a++) {
            Deque<Extremum> peakDeque = axisPeaks.get(a);
            Deque<Extremum> troughDeque = axisTroughs.get(a);
            if (peakDeque.size() < 2 || troughDeque.size() < 2) {
                continue;
            }

            Extremum[] peaks = peakDeque.toArray(new Extremum[0]);
            Extremum[] troughs = troughDeque.toArray(new Extremum[0]);

            long latestTime = Math.max(peaks[peaks.length - 1].timeMs, troughs[troughs.length - 1].timeMs);
            if ((nowMs - latestTime) >= 2_000L) {
                continue;
            }

            double avgPeakPeriod = (double) (peaks[peaks.length - 1].timeMs - peaks[0].timeMs) / (peaks.length - 1);
            if (avgPeakPeriod <= MIN_AXIS_PERIOD_MS) {
                continue;
            }

            int axisPoints = 0;
            for (int i = 1; i < peaks.length; i++) {
                long dt = peaks[i].timeMs - peaks[i - 1].timeMs;
                if (dt > MIN_AXIS_PERIOD_MS && dt <= GAP_PENALTY_THRESHOLD_MS) {
                    axisPoints++;
                }
            }
            for (int i = 1; i < troughs.length; i++) {
                long dt = troughs[i].timeMs - troughs[i - 1].timeMs;
                if (dt > MIN_AXIS_PERIOD_MS && dt <= GAP_PENALTY_THRESHOLD_MS) {
                    axisPoints++;
                }
            }

            double peakSum = 0.0;
            for (Extremum p : peaks) peakSum += p.value;
            double troughSum = 0.0;
            for (Extremum t : troughs) troughSum += t.value;
            double avgSwing = ((peakSum / peaks.length) - (troughSum / troughs.length)) * gCad;

            if (avgSwing >= 2.0) {
                axisPoints += 6;
            } else if (avgSwing >= 1.2) {
                axisPoints += 4;
            } else if (avgSwing >= 0.6) {
                axisPoints += 2;
            }

            totalScore += axisPoints;
        }
        return totalScore;
    }

    private long estimateAverageStepMs() {
        if (sumCrossings.size() < 2) {
            return DEFAULT_STEP_DURATION_MS;
        }
        Long[] times = sumCrossings.toArray(new Long[0]);
        long span = times[times.length - 1] - times[0];
        if (span <= 0L) {
            return DEFAULT_STEP_DURATION_MS;
        }
        long avgCrossingMs = span / (times.length - 1);
        long stepMs = avgCrossingMs * 2L;
        return Math.max(300L, Math.min(stepMs, MAX_STEP_DURATION_MS));
    }

    private static <T> void addBounded(Deque<T> deque, T item, int capacity) {
        if (deque.size() >= capacity) {
            deque.removeFirst();
        }
        deque.addLast(item);
    }
}
