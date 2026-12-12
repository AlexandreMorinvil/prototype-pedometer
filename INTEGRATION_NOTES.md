# Pedometer Prototype → Lifestyle Assistant (`habits-tracker`) Integration Notes

> **Source prototype:** `c:\Projects\Prototypes\Pedometer App\pedometer\`  
> **Target codebase:** `C:\Projects\Lifestyle Tracker\habits-tracker\`  
> **Verified on:** Node.js `v22.24.0` (39/39 unit tests), Android Gradle JVM JUnit (28/28 unit tests), and Android Emulator `emulator-5554` (AVD `Tablet`, API 36, `x86_64`).

---

## 1. Pure Domain Modules (`public/shared/`)

Copy the three zero-DOM pure ES modules into `habits-tracker/public/shared/`:

| Prototype File | Target Path | Responsibility |
| :--- | :--- | :--- |
| `public/shared/pedometer-metrics.js` | `habits-tracker/public/shared/pedometer-metrics.js` | Exact `SPEC §5.4` formulas: Distance (`m`, `km`, `mi`), 6-tier MET × 5×2 age/sex Calories (`HALF_UP` 1-decimal), Speed (`km/h`, `mph`), `HH:MM:SS` duration, and 4-tier `inferMsPerStep` fallback chain. |
| `public/shared/pedometer-calendar.js` | `habits-tracker/public/shared/pedometer-calendar.js` | `YYYY-MM-DD` ↔ `YYYYMMDD` conversion, 25-point cumulative Day series, Week/Month bar series, 24-hour manual edit proportional duration scaling (`applyHourlyStepEdit`), 49-column CSV export/additive import, and `SPEC §4.2` sanity sweep. |
| `public/shared/pedometer-settings.js` | `habits-tracker/public/shared/pedometer-settings.js` | Defaults, clamping/normalization, and locale auto-init (`pedometerProfile`, `pedometerDisplay`, `pedometerTracking`). |

### Linking with `habits-tracker/public/shared/activity.js`
- `habits-tracker`'s existing Activity logic already reads `entries[dateKey].steps` (`hasActivityData`, `daySteps`, `weekSummary`, `stepIntensityLevel`, streaks, and personal records).
- Update `ACTIVITY_FIELDS` in `habits-tracker/public/shared/activity.js` from `['steps']` to:
  ```js
  export const ACTIVITY_FIELDS = [
    'steps',
    'activeDurationMs',
    'hourlySteps',
    'hourlyDurationMs',
    'pedometerSource',
  ];
  ```
- In `mergeActivityLog(entries, key, payload)`, preserve `hourlySteps` / `hourlyDurationMs` when a user uses the pedometer's 24-hour editor (`applyHourlyStepEdit`), and when a user enters a quick daily total manually on `#/move/overview`, either clear stale hourly buckets or scale them proportionally so the invariant `steps === sum(hourlySteps)` holds whenever `hourlySteps` is present.
- Reconcile stride length & distance unit preferences: `activityObjectives(settings)` currently reads `settings.objectives.steps.{strideCm, distanceUnit}`, while the pedometer stores biometrics in `settings.pedometerProfile` (`stepLength`, `stepLengthUnit`) and `settings.pedometerDisplay.distanceUnit`. Either sync `objectives.steps.strideCm` / `distanceUnit` on save or let `activityObjectives()` fall back to `pedometerProfile` / `pedometerDisplay` so both views agree.
- Copy the unit tests (`tests/metrics.test.mjs`, `tests/calendar.test.mjs`, `tests/charts.test.mjs`) into `habits-tracker/tests/` so `npm test` covers the pedometer domain permanently.

---

## 2. UI Views, Charts, Share & Native Bridge (`public/js/`)

| Prototype Module | Target Integration in `habits-tracker` |
| :--- | :--- |
| `public/js/charts.js` | Rename to `public/js/pedometer-charts.js` (to avoid clashing with `habits-tracker/public/js/charts.js`). Provides dependency-free interactive SVG Day cumulative line chart and Week/Month vertical bar charts with edge-safe tooltips. |
| `public/js/share.js` | Copy as `public/js/pedometer-share.js`. Renders cropped JPEG summary cards (quality `0.95`) and calls `PedometerPlugin.shareScreenshot` on Android or Web Share / download on desktop. |
| `public/js/native-bridge.js` | Copy as `public/js/pedometer-bridge.js`. Wraps `window.Capacitor.Plugins.Pedometer` + `@capacitor/app` on Android and falls back to the Browser Dev Simulator only when `!Capacitor.isNativePlatform()`. |
| `public/js/sync.js` (reconciliation helpers) | Port `reconcileNativeHistory`, `applyRemoteEntryChangesToNative`, and `createLiveStepSyncThrottler` into `habits-tracker/public/js/sync.js` (or `pedometer-sync.js`) so live step ticks throttle to 20-step / 30s checkpoints and remote SSE edits write straight back into native Android SQLite. |
| `public/app.css` | Tokens (`--bg`, `--card`, `--text`, `--muted`, `--border`, `--move-accent`, `--cat-activity-bg`, `[data-theme="dark"]`) already match `habits-tracker/public/app.css` 1:1. Extract only the pedometer-specific component classes (`.ped-tabs`, `.metric-card*`, `.track-toggle-btn`, `.hourly-*`, `.mode-radio-*`, `.ped-chart-*`) and append them under a `/* Pedometer */` section. |

### Route & Settings Mounting
- **Move Category Routes:**
  - Mount the Pedometer live tracker (START/STOP bar, live today metrics, Day/Week/Month tabs, 5-card chart Y-axis switcher, Edit Steps 24h modal, and Share button) inside **`#/move/overview`** (or as a dedicated **`#/move/pedometer`** sibling tab alongside `#/move/overview` and `#/move/trends`).
- **Settings Routes:**
  - **`#/settings/move`**: Mount Tracking Mode (filtered by `capabilities.availableModes` with automatic fallback via `recommendedMode`), Software Sensitivity (`10..90` + mode sync), Sensor Sleep (`sleepEnabled`, `sleepMaxIntervalSec`, `sleepCorrectionEnabled`), Auto-Start / Auto-Stop (`HH:mm`), OEM `preferStepDetector` toggle, Personal Biometrics (Age, Sex, Weight, Step Length), Display options (Distance Unit, First Day of Week, Display Day of Week), and CSV Backup / Additive Restore.
  - **`#/settings/android/permissions`**: Wire `PedometerPlugin.getPermissionsStatus()`, `requestActivityRecognition()`, `requestNotifications()`, `openExactAlarmSettings()`, and `openBatteryOptimizationSettings()` into `habits-tracker/public/shared/permissions.js` and `public/js/permissions.js` alongside the existing Sleep Guard permissions (deduplicating `POST_NOTIFICATIONS`, `SCHEDULE_EXACT_ALARM`, and Battery Optimization rows).
  - **`#/settings/backend`**: Reuse `habits-tracker`'s existing server URL, Bearer token, SSE, and IndexedDB outbox — no separate server configuration needed.

> **Important UI Fallback Guard (verified in Phase 6):** Always resolve `pedometerTracking.trackingMode` against `capabilities.availableModes` when reading normalized settings (as implemented in `pedometer/public/js/app.js:getNormalizedSettings()`). This guarantees that if a user's phone syncs `trackingMode: "hardware"` to a tablet or device lacking `TYPE_STEP_COUNTER`, the secondary device cleanly falls back to `software_normal` in both UI rendering and permission checks without overwriting the phone's synced preference.

---

## 3. Server & Multi-Device Sync Compatibility (`src/server/`)

`habits-tracker/src/server/storage/repository.js` uses the exact same schema and field-level Last-Write-Wins (LWW) engine:
- `entries(date_key, data_json, field_ts_json, rev, updated_at, deleted_at)`
- `settings(section, value_json, field_ts_json, rev, updated_at)`
- `applied_mutations(mutation_id, client_id, applied_at)`

### Zero-Breaking Compatibility Verified
1. **Entries coexist cleanly with Sleep fields:**
   - `patchEntryFields()` merges field-by-field (`steps`, `activeDurationMs`, `hourlySteps`, `hourlyDurationMs`, `pedometerSource`) into `data_json` without touching Sleep fields (`bedtime`, `wake`, `napHours`, `screenInBedPending`, etc.).
   - **Recommended server guard:** In `habits-tracker/src/server/storage/repository.js:patchEntryFields()`, when `hourlySteps` or `hourlyDurationMs` is included in a patch, run `sanitizeHourlyArray` and recompute `steps = sum(hourlySteps)` and `activeDurationMs = sum(hourlyDurationMs)` so corrupt client payloads can never break the invariant.
2. **Settings sections require zero DB migration:**
   - `pedometerProfile`, `pedometerDisplay`, and `pedometerTracking` store directly as new rows in the existing `settings` table alongside `objectives`, `reminders`, etc.
   - Device-local hardware state (`hardware_count`, `hardware_time_ms`, `hardware_initialized`, `sensor_warning`) stays strictly in Android `PedometerPrefs` and is **never** synced to the server.
3. **Optional CSV endpoints:**
   - Port `GET /api/v1/export.csv` and `POST /api/v1/import-csv` from `pedometer/src/server/router.js` into `habits-tracker/src/server/router.js` (keeping the existing Bearer token & CORS middleware) for 49-column `SPEC §5.3` CSV portability.

---

## 4. Capacitor Android Native Merge (`mobile/android/`)

### 4.1 Java Source & Unit Tests
Move the 18 production classes and 5 JVM test classes from `pedometer/mobile/android/app/src/` into `habits-tracker/mobile/android/app/src/`:
- **Package choice:** Either keep them under `com.lifestyleassistant.pedometer` (zero internal refactor; reference full class names in `AndroidManifest.xml` and import `com.lifestyleassistant.pedometer.PedometerPlugin` in `MainActivity.java`) **or** refactor to `com.lifestyleassistant.app.pedometer`.
  - If keeping `com.lifestyleassistant.pedometer`, update `R` imports (`com.lifestyleassistant.app.R`) in `StepTrackingService.java` (for `R.drawable.ic_stat_notify`) and update intent action prefixes if desired.
- **Production classes (`main/java/...`):**
  - Core plugin & storage: `PedometerPlugin.java`, `PedometerDbHelper.java`, `PedometerPrefs.java`, `CapabilityDetector.java`
  - DSP & step engines: `SensitivityTable.java`, `HalfWaveLobe.java`, `AccelerometerDspFrontEnd.java`, `StandardStepEngine.java`, `EnergySavingStepEngine.java`, `HardwareStepProcessor.java`, `HardwareRecoveryHelper.java`, `StepAccumulator.java`
  - Foreground service & reliability: `StepTrackingService.java`, `PedometerAlarmScheduler.java`, `ScheduleAlarmReceiver.java`, `BootReceiver.java`, `PackageReplacedReceiver.java`, `ServiceWatchdogWorker.java`
- **JVM test classes (`test/java/...`):**
  - `AccelerometerDspFrontEndTest.java`, `StandardStepEngineTest.java`, `EnergySavingStepEngineTest.java`, `HardwareStepProcessorTest.java`, `StepAccumulatorTest.java`

### 4.2 `MainActivity.java` Registration
In `habits-tracker/mobile/android/app/src/main/java/com/lifestyleassistant/app/MainActivity.java`:
1. Register `PedometerPlugin.class` before `super.onCreate(savedInstanceState)` alongside `SleepReminderPlugin.class`:
   ```java
   registerPlugin(SleepReminderPlugin.class);
   registerPlugin(PedometerPlugin.class);
   super.onCreate(savedInstanceState);
   ```
2. Call `ensureTrackingInfrastructureAndRecover()` (from `pedometer/.../MainActivity.java`) in `onCreate` and `onResume` so the notification channel, WorkManager watchdog, auto-alarms, and hardware force-stop missed-step recovery run seamlessly on launch/resume.

### 4.3 Gradle Dependencies (`mobile/android/app/build.gradle`)
Add WorkManager to `habits-tracker/mobile/android/app/build.gradle`:
```gradle
implementation "androidx.work:work-runtime:2.9.1"
```
Verify `@capacitor/app` is already in `habits-tracker/mobile/package.json` (used for `appStateChange` / `resume` permission & data refresh).

### 4.4 `AndroidManifest.xml` & Resources Merge
1. **Permissions to add** (deduplicating `INTERNET`, `POST_NOTIFICATIONS`, `SCHEDULE_EXACT_ALARM`, `RECEIVE_BOOT_COMPLETED`, `FOREGROUND_SERVICE`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` which `habits-tracker` already declares):
   ```xml
   <uses-permission android:name="android.permission.ACTIVITY_RECOGNITION" />
   <uses-permission android:name="android.permission.FOREGROUND_SERVICE_HEALTH" />
   <uses-permission android:name="android.permission.HIGH_SAMPLING_RATE_SENSORS" />
   <uses-permission android:name="android.permission.WAKE_LOCK" />
   ```
2. **Data Access Attribution (API 30+):**
   ```xml
   <attribution
       android:tag="com.lifestyleassistant.app.step_counter_tag"
       android:label="@string/step_counter_tag" />
   ```
   *(Update `CapabilityDetector.ATTRIBUTION_TAG` to match the declared `<attribution android:tag>` string, and add `<string name="step_counter_tag">Step Counter</string>` to `res/values/strings.xml`.)*
3. **Service & Receivers inside `<application>`:**
   - Add `StepTrackingService` (`android:exported="false"`, `android:foregroundServiceType="health"`).
   - Add `ScheduleAlarmReceiver` (`exported="false"` with `ALARM_AUTO_START`, `ALARM_AUTO_STOP`, `ALARM_HOUR_TICK`, `ALARM_SLEEP_WAKE`).
   - Either add `BootReceiver` + `PackageReplacedReceiver` (`exported="false"`) or invoke their pedometer restore hooks directly from `habits-tracker`'s existing `SleepReminderBootReceiver` so both Sleep Guard and Pedometer restore in one boot handoff.
4. **Notification Icon & `FileProvider`:**
   - Copy `pedometer/mobile/android/app/src/main/res/drawable/ic_stat_notify.xml` into `habits-tracker/mobile/android/app/src/main/res/drawable/`.
   - `habits-tracker/mobile/android/app/src/main/res/xml/file_paths.xml` already declares `<cache-path name="my_cache_images" path="." />` with authority `${applicationId}.fileprovider`, which already exposes `<cacheDir>/image/share.jpg` without changes.
5. **Debug-only Cleartext Allowlist (Optional for `adb reverse` QA):**
   - Copy `src/debug/AndroidManifest.xml` and `src/debug/res/xml/network_security_config.xml` (allowing cleartext strictly to `localhost`, `127.0.0.1`, and `10.0.2.2` in debug builds only, keeping release builds HTTPS-only).
   - Note on Windows PowerShell execution policy: run `deploy-android.ps1` via `powershell -ExecutionPolicy Bypass -File .\deploy-android.ps1` when scripts are restricted.

---

## 5. Phase 6 Verification Summary (Emulator & Automated Suites)

| Check | Result | Evidence / Notes |
| :--- | :---: | :--- |
| Node.js unit suite (`npm.cmd test`) | **PASS** | 39/39 tests across 10 suites (metrics, calendar, charts, storage, sync, SSE, client outbox & native reconciliation). |
| Android JVM unit suite (`testDebugUnitTest`) | **PASS** | 28/28 tests across 6 classes (`AccelerometerDspFrontEnd`, `StandardStepEngine`, `EnergySavingStepEngine`, `HardwareStepProcessor`, `StepAccumulator`, `ExampleUnitTest`). |
| Software auto-fallback & API 36 Health FGS | **PASS** | Emulator lacks `TYPE_STEP_COUNTER`; auto-selected `software_normal`. `StepTrackingService` started with `isForeground=true`, `types=0x00000100` (`FOREGROUND_SERVICE_TYPE_HEALTH`), silent ongoing notification (`pedometer_tracking_channel`, `IMPORTANCE_LOW`), zero crashes even before `POST_NOTIFICATIONS` was granted. |
| Synthetic walking — Standard (50 Hz) | **PASS** | 16s @ 1.8 Hz waveform (`~28.8` theoretical steps) → recorded **27 steps** (`15,120 ms`), persisted to WAL SQLite (`pedometer.db`), updated notification (`20 steps • 00:00:11`). |
| Pocket-bump noise rejection | **PASS** | 2 brief impulse bumps → **0 false steps** added (remained at 27). |
| Synthetic walking — Energy-Saving (5 Hz) | **PASS** | Switched via Settings to `software_saving`; 18s @ 1.8 Hz (`~32.4` theoretical steps) → **27 → 60 steps (+33 steps, +18,296 ms)**. |
| UI tabs, 5 metric cards & edge-safe tooltips | **PASS** | Day/Week/Month tabs, `<`/`>` nav, all 5 metric cards switching Y-axis, right-edge tooltip clamped inside SVG bounds and toggled off on second tap, Light/Dark mode parity verified via screenshots. |
| 24-hour Edit Steps (past day & active today) | **PASS** | Past date (`2026-12-11`): Revert Changes, Clear All, and Save (4,300 steps, proportional duration inferred). Today (`2026-12-12`): future hours disabled (`h23Disabled=true`), Save (560 steps) immediately reloaded `StepTrackingService` without overwriting. |
| Share (`FileProvider` JPEG) & CSV export | **PASS** | Created `<cacheDir>/image/share.jpg` (88,466 bytes) and opened Android `ChooserActivity` with `"I walked 4,860 steps"` and zero `FileUriExposedException`. CSV export verified at 49 columns/row. |
| Live bidirectional sync (`adb reverse tcp:4322`) | **PASS** | Android → Node server pushed both days (`Rev 9`, `Synced`). Remote client edit on `2026-12-10` (+3,200 steps, `Rev 10`) pushed via live SSE to Android → UI auto-updated (`4,860 → 8,060` Week total) and Native SQLite updated (`3200` steps, `1,920,000 ms`, hour 10) with zero user interaction. |
| Exact-alarm & battery-optimization intents | **PASS** | Auto-Start blocked when `canScheduleExactAlarms() == false` and navigated cleanly to Android Alarms & Reminders (`SpaActivity`); Battery exemption launched `RequestIgnoreBatteryOptimizations`. Zero `FATAL`, `SecurityException`, or `SQLiteDatabaseLocked` errors in `logcat`. |

---

## 6. Known Physical-Device Checks Remaining

Because the Android Emulator (`Goldfish HAL`) exposes only a 3-axis accelerometer and lacks a hardware step sensor hub, execute these final checks on a physical Android phone (API 33–36) with `TYPE_STEP_COUNTER` before production release:

1. **100-Step Pocket Walking Trial (Hardware Mode):**
   - Grant `ACTIVITY_RECOGNITION`, verify app auto-selects **Hardware Step Sensor** mode, lock the screen, and walk 100 counted steps with the phone in pocket.
   - Verify reported delta is within **±3 steps** and active duration reflects walking time cleanly.
2. **Zero CPU WakeLock & Sensor Hub Verification:**
   - While Hardware mode is active with screen off, run:
     - `adb shell dumpsys sensorservice | grep -i step` → confirm `TYPE_STEP_COUNTER` (or `TYPE_STEP_DETECTOR` if `preferStepDetector` is enabled) is registered.
     - `adb shell dumpsys power | grep -i Pedometer` → confirm **zero** `PARTIAL_WAKE_LOCK` held by `com.lifestyleassistant.*` in Hardware mode (WakeLock is strictly software-mode only).
3. **Force-Stop & Reboot Recovery (`SPEC §4.2`):**
   - Walk 50 steps, force-stop the app (`adb shell am force-stop ...`), walk 50 more steps, relaunch app → verify `HardwareRecoveryHelper` credits the missed hardware delta (capped at `20,000`) to the current hour using the monthly average `ms/step` (fallback `600 ms/step`) and restarts `StepTrackingService`.
   - Reboot the device → verify `BootReceiver` resets the hardware baseline (`hardware_initialized = false`) and restarts tracking cleanly with zero negative or giant step spikes.
4. **Screen-Off OEM Accelerometer & Auto-Start/Stop Schedule Trial:**
   - Test Auto-Stop (+2 min) and Auto-Start (+4 min) with screen locked after granting `SCHEDULE_EXACT_ALARM`.
   - On OEMs known to batch-stall `TYPE_STEP_COUNTER` (Realme, Huawei, Xiaomi, Motorola), verify toggling **Prefer Step Detector** switches to `TYPE_STEP_DETECTOR` cleanly.
5. **Android 15/16 Edge-to-Edge Status Bar Polish (Optional):**
   - In light mode on API 35+, consider setting `WindowInsetsControllerCompat.setAppearanceLightStatusBars(!isDark)` when toggling Light/Dark theme so status bar clock/battery icons remain high-contrast against the light header bar.
