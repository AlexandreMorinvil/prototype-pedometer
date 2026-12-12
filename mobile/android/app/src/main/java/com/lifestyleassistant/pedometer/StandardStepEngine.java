package com.lifestyleassistant.pedometer;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

/**
 * Software Accelerometer — Standard (50 Hz) Step Engine (SPEC §3.3).
 *
 * Consumes {@link HalfWaveLobe} packets from {@link AccelerometerDspFrontEnd} and runs
 * a two-state machine ({@code CONFIRMING} / {@code WALKING}) backed by:
 * - Short-lobe (< 100 ms) glitch merging
 * - 9-factor Rhythm Penalty Scorer
 * - Strength gate (> 8 lobes with strongSampleCount >= 3)
 * - Lag-4 3-axis orientation stability gate (penalty < 35 with high-energy running discount)
 * - Median cadence period estimation (<= 5 outliers > 2M)
 * - Optional post-sleep step extrapolation (<= 2,000 ms after wake)
 *
 * Pure Java — zero Android framework imports.
 */
public class StandardStepEngine implements AccelerometerDspFrontEnd.LobeListener {

    public enum State {
        CONFIRMING,
        WALKING
    }

    public interface StepEmissionListener {
        void onSteps(int steps, long durationMs);
    }

    public static final int BUFFER_CAPACITY = 20;
    public static final long SHORT_LOBE_THRESHOLD_MS = 100L;
    public static final int MIN_STRONG_LOBES = 9; // > 8
    public static final int MAX_ORIENTATION_DRIFT_PENALTY = 35; // reject if >= 35
    public static final int MAX_PERIOD_OUTLIERS = 5;
    public static final int MIN_CONFIRMED_STEPS = 8;
    public static final int PENALTY_LIMIT_NO_PREV2 = 170;
    public static final int PENALTY_LIMIT_WITH_PREV2 = 220;
    public static final int MAX_CONSECUTIVE_MISSES = 4;
    public static final int RETAINED_LOBES_ON_EXIT = 4;
    public static final long MAX_STEP_DURATION_MS = 1_500L;
    public static final long DEFAULT_STEP_DURATION_MS = 600L;
    public static final long MAX_SLEEP_EXTRAPOLATION_DELAY_MS = 2_000L;
    public static final int MAX_EXTRAPOLATED_STEPS = 60;

    private final List<HalfWaveLobe> buffer = new ArrayList<>(BUFFER_CAPACITY + 1);
    private StepEmissionListener listener;

    private State state = State.CONFIRMING;
    private double estimatedPeriodT = 550.0;
    private int consecutiveMisses = 0;
    private int acceptedLobesSinceLastStep = 0;

    // Sleep extrapolation state
    private boolean sleepCorrectionEnabled = true;
    private long lastSleepWakeTimeMs = -1L;
    private long pendingSleepDurationMs = 0L;

    public StandardStepEngine() {
    }

    public StandardStepEngine(StepEmissionListener listener) {
        this.listener = listener;
    }

    public void setStepEmissionListener(StepEmissionListener listener) {
        this.listener = listener;
    }

    public void setSleepCorrectionEnabled(boolean enabled) {
        this.sleepCorrectionEnabled = enabled;
    }

    public boolean isSleepCorrectionEnabled() {
        return sleepCorrectionEnabled;
    }

    /**
     * Records a wake event from progressive sensor sleep so an immediately following confirmed
     * walk (starting within <= 2,000 ms of {@code wakeTimeMs}) can extrapolate missed steps.
     */
    public void notifyWakeFromSleep(long wakeTimeMs, long sleepDurationMs) {
        this.lastSleepWakeTimeMs = wakeTimeMs;
        this.pendingSleepDurationMs = Math.max(0L, sleepDurationMs);
    }

    public State getState() {
        return state;
    }

    public int getBufferSize() {
        return buffer.size();
    }

    public double getEstimatedPeriodT() {
        return estimatedPeriodT;
    }

    public void reset() {
        buffer.clear();
        state = State.CONFIRMING;
        estimatedPeriodT = 550.0;
        consecutiveMisses = 0;
        acceptedLobesSinceLastStep = 0;
        lastSleepWakeTimeMs = -1L;
        pendingSleepDurationMs = 0L;
    }

    @Override
    public void onLobe(HalfWaveLobe newLobe) {
        if (newLobe == null) {
            return;
        }

        // Step 1: Short-lobe (< 100 ms) glitch merging
        boolean mergedIntoExisting = appendWithShortLobeMerge(newLobe);
        if (mergedIntoExisting) {
            // Merged into an existing buffered lobe; wait for the next distinct lobe.
            return;
        }

        if (state == State.CONFIRMING) {
            processConfirmingState();
        } else {
            processWalkingState();
        }
    }

    /**
     * Applies SPEC §3.3 Step 1 short-lobe merging rules.
     *
     * @return true if {@code newLobe} was folded into an existing lobe without adding a new slot.
     */
    private boolean appendWithShortLobeMerge(HalfWaveLobe newLobe) {
        int size = buffer.size();
        if (size >= 1) {
            HalfWaveLobe prev = buffer.get(size - 1);
            if (prev.getDurationMs() < SHORT_LOBE_THRESHOLD_MS) {
                if (size >= 2) {
                    HalfWaveLobe prev2 = buffer.get(size - 2);
                    if (prev.isNegative == prev2.isNegative) {
                        // Prev has same polarity as prev2 -> merge prev into prev2, then append newLobe
                        buffer.set(size - 2, prev2.mergedWith(prev));
                        buffer.remove(size - 1);
                        addToRollingBuffer(newLobe);
                        return false;
                    } else if (prev2.isNegative == newLobe.isNegative) {
                        // Prev is a < 100 ms opposite-polarity micro-spike between two same-polarity lobes
                        buffer.set(size - 2, prev2.mergedWith(newLobe));
                        buffer.remove(size - 1);
                        return true;
                    }
                } else if (prev.isNegative == newLobe.isNegative) {
                    buffer.set(size - 1, prev.mergedWith(newLobe));
                    return true;
                }
            }
        }
        addToRollingBuffer(newLobe);
        return false;
    }

    private void addToRollingBuffer(HalfWaveLobe lobe) {
        if (buffer.size() >= BUFFER_CAPACITY) {
            buffer.remove(0);
        }
        buffer.add(lobe);
    }

    /**
     * Step 2: 9-Factor Rhythm Penalty Scorer (SPEC §3.3).
     */
    public static int computeRhythmPenalty(
            HalfWaveLobe curr,
            HalfWaveLobe prev1,
            HalfWaveLobe prev2,
            double periodT
    ) {
        int penalty = 0;

        // 1. Polarity alternation
        if (curr.isNegative == prev1.isNegative) {
            penalty += 250;
        }

        // 2. Merged lobe flag
        if (curr.isMerged) {
            penalty += 100;
        }

        // 3. Strong sample count
        if (curr.strongSampleCount >= 3) {
            penalty += 0;
        } else if (curr.strongSampleCount == 2) {
            penalty += 10;
        } else if (curr.strongSampleCount == 1) {
            penalty += 30;
        } else {
            penalty += 50;
        }

        // 4. Normalized amplitude
        double absAmp = curr.getAbsAmplitude();
        if (absAmp < 0.3) {
            penalty += 110;
        } else if (absAmp < 0.6) {
            penalty += 40;
        }

        // 5. Lobe duration bounds
        long duration = curr.getDurationMs();
        if (duration < 100L || duration > 900L) {
            penalty += 70;
        } else if (duration < 140L || duration > 700L) {
            penalty += 50;
        }

        // 6. Half-period drift vs T/2
        double halfPeriod = periodT / 2.0;
        long halfDt = curr.peakTimeMs - prev1.peakTimeMs;
        double halfRelDiff = halfPeriod > 0.0 ? Math.abs(halfDt - halfPeriod) / halfPeriod : 1.0;
        if (halfRelDiff > 0.70) {
            penalty += 80;
        } else if (halfRelDiff > 0.50) {
            penalty += 60;
        } else if (halfRelDiff > 0.35) {
            penalty += 40;
        } else if (halfRelDiff > 0.20) {
            penalty += 20;
        }

        // 7 & 8. Full-period drift vs T and 3-axis orientation jump (require prev2)
        if (prev2 != null) {
            long fullDt = curr.peakTimeMs - prev2.peakTimeMs;
            double fullRelDiff = periodT > 0.0 ? Math.abs(fullDt - periodT) / periodT : 1.0;
            if (fullRelDiff > 0.65) {
                penalty += 80;
            } else if (fullRelDiff > 0.45) {
                penalty += 60;
            } else if (fullRelDiff > 0.30) {
                penalty += 40;
            } else if (fullRelDiff > 0.15) {
                penalty += 20;
            }

            int jumpedAxes = 0;
            if (Math.abs(curr.scaledAxisX - prev2.scaledAxisX) > 3.0) jumpedAxes++;
            if (Math.abs(curr.scaledAxisY - prev2.scaledAxisY) > 3.0) jumpedAxes++;
            if (Math.abs(curr.scaledAxisZ - prev2.scaledAxisZ) > 3.0) jumpedAxes++;

            if (jumpedAxes == 1) {
                penalty += 10;
            } else if (jumpedAxes == 2) {
                penalty += 70;
            } else if (jumpedAxes >= 3) {
                penalty += 110;
            }
        }

        // 9. Inter-lobe gap / overlap
        long gap = curr.startTimeMs - prev1.endTimeMs;
        if (gap < 0L) {
            penalty += 100;
        } else if (gap > 250L) {
            penalty += 80;
        } else if (gap > 150L) {
            penalty += 50;
        } else if (gap > 80L) {
            penalty += 20;
        }

        return penalty;
    }

    public static boolean isPenaltyAccepted(int penalty, boolean hasPrev2) {
        return penalty <= (hasPrev2 ? PENALTY_LIMIT_WITH_PREV2 : PENALTY_LIMIT_NO_PREV2);
    }

    /**
     * Computes lag-4 3-axis orientation stability drift penalty across the 20-lobe buffer (SPEC §3.3 Step 3).
     * Rejects erratic phone handling when total drift penalty >= 35.
     */
    public static int computeOrientationDriftPenalty(List<HalfWaveLobe> lobes) {
        int totalDrift = 0;
        for (int i = 4; i < lobes.size(); i++) {
            HalfWaveLobe curr = lobes.get(i);
            HalfWaveLobe prev4 = lobes.get(i - 4);

            int exceededAxes = 0;
            if (Math.abs(curr.scaledAxisX - prev4.scaledAxisX) > 3.0) exceededAxes++;
            if (Math.abs(curr.scaledAxisY - prev4.scaledAxisY) > 3.0) exceededAxes++;
            if (Math.abs(curr.scaledAxisZ - prev4.scaledAxisZ) > 3.0) exceededAxes++;

            if (exceededAxes == 0) {
                continue;
            }

            int base;
            if (exceededAxes == 1) {
                base = 3;
            } else if (exceededAxes == 2) {
                base = 6;
            } else {
                base = 10;
            }

            // High-energy running amplitude discount (> 4.0, > 5.0, > 6.0)
            double maxAmp = Math.max(curr.getAbsAmplitude(), prev4.getAbsAmplitude());
            int discount = 0;
            if (maxAmp > 6.0) {
                discount = 3;
            } else if (maxAmp > 5.0) {
                discount = 2;
            } else if (maxAmp > 4.0) {
                discount = 1;
            }

            totalDrift += Math.max(0, base - discount);
        }
        return totalDrift;
    }

    private void processConfirmingState() {
        if (buffer.size() < BUFFER_CAPACITY) {
            return;
        }

        // Gate 1: Strength gate (> 8 lobes with strongSampleCount >= 3)
        int strongLobes = 0;
        for (HalfWaveLobe lobe : buffer) {
            if (lobe.strongSampleCount >= 3) {
                strongLobes++;
            }
        }
        if (strongLobes < MIN_STRONG_LOBES) {
            buffer.remove(0);
            return;
        }

        // Gate 2: Orientation stability gate (lag-4 axis drift penalty < 35)
        int driftPenalty = computeOrientationDriftPenalty(buffer);
        if (driftPenalty >= MAX_ORIENTATION_DRIFT_PENALTY) {
            buffer.remove(0);
            return;
        }

        // Gate 3: Cadence period estimation (median M of 19 intervals, <= 5 intervals > 2M, T = 2M)
        long[] intervals = new long[BUFFER_CAPACITY - 1];
        for (int k = 0; k < intervals.length; k++) {
            intervals[k] = buffer.get(k + 1).peakTimeMs - buffer.get(k).peakTimeMs;
        }
        long[] sorted = intervals.clone();
        Arrays.sort(sorted);
        long medianM = sorted[intervals.length / 2];
        if (medianM < 100L || medianM > 1_500L) {
            buffer.remove(0);
            return;
        }

        int outliers = 0;
        for (long dt : intervals) {
            if (dt > 2L * medianM) {
                outliers++;
            }
        }
        if (outliers > MAX_PERIOD_OUTLIERS) {
            buffer.remove(0);
            return;
        }

        double candidateT = 2.0 * medianM;

        // Gate 4: Rhythm validation across buffered lobes (each validated full-step pair = 1 step)
        int passingLobes = 0;
        long totalClampedDurationMs = 0L;
        int pairAccumulator = 0;
        long pendingHalfDurationMs = 0L;

        for (int i = 1; i < BUFFER_CAPACITY; i++) {
            HalfWaveLobe curr = buffer.get(i);
            HalfWaveLobe prev1 = buffer.get(i - 1);
            HalfWaveLobe prev2 = (i >= 2) ? buffer.get(i - 2) : null;

            int penalty = computeRhythmPenalty(curr, prev1, prev2, candidateT);
            if (isPenaltyAccepted(penalty, prev2 != null)) {
                passingLobes++;
                long halfDt = Math.max(0L, curr.peakTimeMs - prev1.peakTimeMs);
                if (pairAccumulator == 0) {
                    pendingHalfDurationMs = halfDt;
                    pairAccumulator = 1;
                } else {
                    long stepDur = Math.min(pendingHalfDurationMs + halfDt, MAX_STEP_DURATION_MS);
                    totalClampedDurationMs += stepDur;
                    pairAccumulator = 0;
                    pendingHalfDurationMs = 0L;
                }
            }
        }

        // 19 alternating transitions across 20 lobes = up to 10 full steps
        int confirmedSteps = (passingLobes + 1) / 2;
        if (pairAccumulator == 1 && confirmedSteps * 2 == passingLobes + 1) {
            // Final odd passing lobe closes the 10th full step
            long lastStepDur = Math.min(pendingHalfDurationMs * 2L, MAX_STEP_DURATION_MS);
            totalClampedDurationMs += lastStepDur;
        }

        if (confirmedSteps < MIN_CONFIRMED_STEPS) {
            buffer.remove(0);
            return;
        }

        // Confirmed walking!
        estimatedPeriodT = candidateT;
        consecutiveMisses = 0;
        acceptedLobesSinceLastStep = 0;
        state = State.WALKING;

        int stepsToEmit = confirmedSteps;
        long durationToEmit = totalClampedDurationMs;

        // Optional sleep extrapolation (SPEC §3.3 Step 3)
        if (sleepCorrectionEnabled && pendingSleepDurationMs > 0L && lastSleepWakeTimeMs >= 0L) {
            long walkStartMs = buffer.get(0).startTimeMs;
            long delayAfterWakeMs = walkStartMs - lastSleepWakeTimeMs;
            if (delayAfterWakeMs >= 0L && delayAfterWakeMs <= MAX_SLEEP_EXTRAPOLATION_DELAY_MS) {
                long avgMsPerStep = confirmedSteps > 0 && totalClampedDurationMs > 0
                        ? Math.max(250L, Math.min(totalClampedDurationMs / confirmedSteps, MAX_STEP_DURATION_MS))
                        : DEFAULT_STEP_DURATION_MS;
                long halfSleepMs = pendingSleepDurationMs / 2L;
                int extraSteps = (int) Math.min(halfSleepMs / avgMsPerStep, MAX_EXTRAPOLATED_STEPS);
                if (extraSteps > 0) {
                    stepsToEmit += extraSteps;
                    durationToEmit += extraSteps * avgMsPerStep;
                }
            }
            pendingSleepDurationMs = 0L;
        }

        if (listener != null) {
            listener.onSteps(stepsToEmit, durationToEmit);
        }
    }

    private void processWalkingState() {
        int size = buffer.size();
        if (size < 2) {
            return;
        }

        HalfWaveLobe curr = buffer.get(size - 1);
        HalfWaveLobe prev1 = buffer.get(size - 2);
        HalfWaveLobe prev2 = (size >= 3) ? buffer.get(size - 3) : null;

        int penalty = computeRhythmPenalty(curr, prev1, prev2, estimatedPeriodT);
        if (isPenaltyAccepted(penalty, prev2 != null)) {
            consecutiveMisses = 0;

            // Smooth stride period T dynamically
            if (prev2 != null) {
                long measuredT = curr.peakTimeMs - prev2.peakTimeMs;
                if (measuredT >= 200L && measuredT <= 2_000L) {
                    estimatedPeriodT = 0.8 * estimatedPeriodT + 0.2 * measuredT;
                }
            }

            acceptedLobesSinceLastStep++;
            if (acceptedLobesSinceLastStep >= 2) {
                acceptedLobesSinceLastStep = 0;
                long stepDurMs;
                if (prev2 != null) {
                    stepDurMs = curr.peakTimeMs - prev2.peakTimeMs;
                } else {
                    stepDurMs = Math.round(estimatedPeriodT);
                }
                stepDurMs = Math.max(0L, Math.min(stepDurMs, MAX_STEP_DURATION_MS));
                if (listener != null) {
                    listener.onSteps(1, stepDurMs);
                }
            }
        } else {
            consecutiveMisses++;
            if (consecutiveMisses >= MAX_CONSECUTIVE_MISSES) {
                // Drop oldest 16 lobes (retaining newest 4) and return to CONFIRMING
                while (buffer.size() > RETAINED_LOBES_ON_EXIT) {
                    buffer.remove(0);
                }
                consecutiveMisses = 0;
                acceptedLobesSinceLastStep = 0;
                state = State.CONFIRMING;
            }
        }
    }
}
