package com.lifestyleassistant.pedometer;

/**
 * Pure Java sensitivity gain and threshold lookup table (SPEC §3.2.1).
 * Zero Android framework imports so it runs directly under JVM JUnit tests.
 */
public final class SensitivityTable {

    public static final int MIN_SENSITIVITY = 10;
    public static final int MAX_SENSITIVITY = 90;
    public static final int DEFAULT_SENSITIVITY = 50;

    public static final double BASE_SHAKE_THRESHOLD = 0.7;
    public static final double BASE_ZERO_CROSS_DEADBAND = 0.07;
    public static final double BASE_WAKE_THRESHOLD = 24.0;
    public static final double BASE_CADENCE_THRESHOLD = 0.3;

    private static final double[] STANDARD_GAINS = {
            0.3, 0.4, 0.6, 0.8, 1.0, 1.2, 1.5, 2.0, 3.0
    };

    private static final double[] WAKE_GAINS = {
            0.6, 0.7, 0.8, 0.9, 1.0, 1.2, 1.5, 2.0, 3.0
    };

    private static final double[] CADENCE_GAINS = {
            0.5, 0.6, 0.8, 0.9, 1.0, 1.2, 1.5, 2.0, 3.0
    };

    private static final Params[] TABLE = new Params[9];

    static {
        for (int i = 0; i < 9; i++) {
            int stored = (i + 1) * 10;
            TABLE[i] = new Params(stored, i, STANDARD_GAINS[i], WAKE_GAINS[i], CADENCE_GAINS[i]);
        }
    }

    /** Immutable parameter set for one sensitivity level. */
    public static final class Params {
        public final int storedValue;
        public final int uiIndex;
        public final double standardGain;
        public final double shakeThreshold;
        public final double zeroCrossDeadband;
        public final double wakeGain;
        public final double wakeThreshold;
        public final double cadenceGain;
        public final double cadenceThreshold;

        Params(int storedValue, int uiIndex, double standardGain, double wakeGain, double cadenceGain) {
            this.storedValue = storedValue;
            this.uiIndex = uiIndex;
            this.standardGain = standardGain;
            this.shakeThreshold = BASE_SHAKE_THRESHOLD / standardGain;
            this.zeroCrossDeadband = BASE_ZERO_CROSS_DEADBAND / standardGain;
            this.wakeGain = wakeGain;
            this.wakeThreshold = BASE_WAKE_THRESHOLD / wakeGain;
            this.cadenceGain = cadenceGain;
            this.cadenceThreshold = BASE_CADENCE_THRESHOLD / cadenceGain;
        }
    }

    private SensitivityTable() {
    }

    /** Clamps and snaps an arbitrary integer to the nearest valid stored value in {10..90 step 10}. */
    public static int normalizeSensitivity(int storedValue) {
        int clamped = Math.max(MIN_SENSITIVITY, Math.min(MAX_SENSITIVITY, storedValue));
        return ((clamped + 5) / 10) * 10;
    }

    /** Converts a UI slider index (0..8) to a stored sensitivity value (10..90). */
    public static int fromSliderIndex(int sliderIndex) {
        int clamped = Math.max(0, Math.min(8, sliderIndex));
        return (clamped + 1) * 10;
    }

    /** Converts a stored sensitivity value (10..90) to a UI slider index (0..8). */
    public static int toSliderIndex(int storedValue) {
        return (normalizeSensitivity(storedValue) / 10) - 1;
    }

    /** Looks up the exact Table 3.2.1 parameters for a stored sensitivity value. */
    public static Params forSensitivity(int storedValue) {
        return TABLE[toSliderIndex(storedValue)];
    }
}
