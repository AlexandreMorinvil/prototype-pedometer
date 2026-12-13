# Pedometer Prototype → Lifestyle Assistant (`habits-tracker`) Integration Notes

> **Source prototype:** `pedometer/` (this repository)  
> **Target codebase:** `habits-tracker/` (Lifestyle Assistant)  
> **Verified on:** Node.js `v22.24.0` (**61/61** unit tests across 13 suites), Android Gradle JVM JUnit (**41/41** unit tests across 7 classes), and Android Emulator `emulator-5554` (AVD `Tablet`, API 36, `x86_64`).

---

## 1. Pure Domain Modules (`public/shared/`)

Copy all five zero-DOM pure ES modules into `habits-tracker/public/shared/`:

| Prototype File | Target Path | Responsibility |
| :--- | :--- | :--- |
| `public/shared/pedometer-metrics.js` | `habits-tracker/public/shared/pedometer-metrics.js` | Exact `SPEC §5.4` formulas: Distance (`m`, `km`, `mi`), 6-tier MET × 5×2 age/sex Calories (`HALF_UP` 1-decimal), Speed (`km/h`, `mph`), `HH:MM:SS` duration, and 4-tier `inferMsPerStep` fallback chain. |
| `public/shared/pedometer-calendar.js` | `habits-tracker/public/shared/pedometer-calendar.js` | `YYYY-MM-DD` ↔ `YYYYMMDD` conversion, 25-point cumulative Day series, Week/Month bar series, 24-hour manual edit proportional duration scaling (`applyHourlyStepEdit`), 49-column CSV export/additive import, and `SPEC §4.2` sanity sweep. |
| `public/shared/pedometer-settings.js` | `habits-tracker/public/shared/pedometer-settings.js` | Defaults, clamping/normalization, and locale auto-init (`pedometerProfile`, `pedometerDisplay`, `pedometerTracking`, plus map tile preference). |
| `public/shared/pedometer-precision.js` | `habits-tracker/public/shared/pedometer-precision.js` | Sparse 1-minute passive step buckets (`[minuteOfDay, steps, activeDurationMs]`), hourly rollup invariant verification, manual-edit divergence detection, 1m/5m/15m/60m binning, and passive walking-bout extraction. |
| `public/shared/pedometer-geo.js` | `habits-tracker/public/shared/pedometer-geo.js` | WGS84 Haversine distance, Douglas-Peucker route simplification, Google Encoded Polyline codec, delta-encoded compact GPS track codec, 1 km / 1 mi split interpolation, segment cadence coloring, and GPX 1.1 XML builder. |

### Zero Impact on Existing `entries` & `habits-tracker/public/shared/activity.js`
- `habits-tracker`'s existing Sleep, Mood, Habits, and Activity (`entries[dateKey].steps`) logic requires **zero modifications** for the Hybrid Precision & GPS Walk features because `minute_buckets`, `walk_sessions`, and `walk_tracks` live in their own SQLite tables and are **never** embedded inside `entries.data_json`.
- For baseline hourly step tracking, update `ACTIVITY_FIELDS` in `habits-tracker/public/shared/activity.js` from `['steps']` to:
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
- Copy the domain unit tests (`tests/metrics.test.mjs`, `tests/calendar.test.mjs`, `tests/precision.test.mjs`, `tests/geo.test.mjs`, `tests/charts.test.mjs`) into `habits-tracker/tests/` so `npm test` covers both passive precision and GPS walk math permanently.

---

## 2. UI Views, Maps, Share & Native Bridge (`public/`)

| Prototype Module | Target Integration in `habits-tracker` |
| :--- | :--- |
| `public/vendor/leaflet/` | Copy self-hosted `leaflet.js`, `leaflet.css`, and `LICENSE` into `habits-tracker/public/vendor/leaflet/` (zero CDN dependency, offline-capable). |
| `public/js/charts.js` | Rename to `public/js/pedometer-charts.js` (to avoid clashing with `habits-tracker/public/js/charts.js`). Provides dependency-free interactive SVG Day cumulative (`1h`) + precision (`15m` / `1m`) charts and Week/Month vertical bar charts with edge-safe tooltips. |
| `public/js/walk-map.js` | Copy as `public/js/walk-map.js`. Interactive Leaflet map (Light/Dark CARTO/OSM tiles, cadence-colored polylines, dashed pause connectors, step scrubber marker) + clean offline SVG fallback + mini SVG route thumbnails. |
| `public/js/walk-recorder.js` | Copy as `public/js/walk-recorder.js`. Renders the live **Record Walk** HUD, crash-recovery banner, finish/edit modals, Day View walking-bout strip, Walks tab, and Walk Detail view (scrubber, GPS-vs-Step stride calibration card, splits table, GPX export). |
| `public/js/share.js` | Copy as `public/js/pedometer-share.js`. Renders cropped JPEG summary cards (quality `0.95`) and calls `PedometerPlugin.shareScreenshot` on Android or Web Share / download on desktop. |
| `public/js/native-bridge.js` | Copy as `public/js/pedometer-bridge.js`. Wraps `window.Capacitor.Plugins.Pedometer` + `@capacitor/app` on Android (including sparse 1-min queries, `WalkSessionService` controls, and `shareGpxFile`) and falls back to the Browser Dev + GPS Simulator only when `!Capacitor.isNativePlatform()`. |
| `public/js/sync.js` (reconciliation helpers) | Port `reconcileNativeHistory`, `applyRemoteEntryChangesToNative`, `applyRemoteWalkChangesToNative`, `createLiveStepSyncThrottler`, and `createMinuteBucketsSyncThrottler` into `habits-tracker/public/js/sync.js` (or `pedometer-sync.js`). Mirroring remote walk metadata edits and tombstones via `applyRemoteWalkChangesToNative()` guarantees desktop renames persist in Android SQLite and remotely deleted walks are never resurrected on relaunch. |
| `public/app.css` | Tokens (`--bg`, `--card`, `--text`, `--muted`, `--border`, `--move-accent`, `--cat-activity-bg`, `[data-theme="dark"]`) already match `habits-tracker/public/app.css` 1:1. Extract the pedometer & walk component classes (`.ped-tabs`, `.gran-*`, `.metric-card*`, `.track-toggle-btn`, `.walk-*`, `.hourly-*`, `.mode-radio-*`, `.ped-chart-*`) and append them under a `/* Pedometer & Walks */` section. |

### Optional `habits-tracker` Move Category & Settings Mounting
- **Move Category Routes:**
  - Mount the Pedometer live tracker (START/STOP bar, **Record Walk** button, live today metrics, Day `1h`/`15m`/`1m` precision chart + walking bouts, Week/Month tabs, 5-card chart Y-axis switcher, Edit Steps 24h modal, and Share button) inside **`#/move/overview`** (or **`#/move/pedometer`**).
  - Mount the **Walks** tab as **`#/move/walks`** and Walk Detail view as **`#/move/walks/:id`** alongside `#/move/overview` and `#/move/trends`.
- **Settings Routes:**
  - **`#/settings/move`**: Mount Tracking Mode (filtered by `capabilities.availableModes` with automatic fallback via `recommendedMode`), Software Sensitivity (`10..90` + mode sync), Sensor Sleep, Auto-Start / Auto-Stop (`HH:mm`), OEM `preferStepDetector` toggle, Personal Biometrics (Age, Sex, Weight, Step Length), Display & Map Tile options, and CSV Backup / Additive Restore.
  - **`#/settings/move` — Walk & Location Data (Storage & Privacy Controls):** Include a dedicated section showing current local/server storage footprint (e.g., *"42 walks • 1.8 MB"*), an optional toggle to keep GPS walks **Device-only (do not sync tracks)** if desired, and one-click **"Export all walks (GPX ZIP)"** and **"Purge GPS tracks older than X months (keep summaries)"** maintenance controls for long-term hygiene.
  - **`#/settings/android/permissions`**: Reuse `habits-tracker`'s existing permissions screen by wiring `PedometerPlugin.getPermissionsStatus()`, `requestActivityRecognition()`, `requestNotifications()`, `openExactAlarmSettings()`, `openBatteryOptimizationSettings()`, and adding **one clearly optional row for `Location (Only while recording a walk)`** (`requestLocationPermission()`), so users who only want passive 24/7 step tracking never have to grant location access.
  - **`#/settings/backend`**: Reuse `habits-tracker`'s existing server URL, Bearer token, SSE, and IndexedDB outbox — no separate server configuration needed.

> **Important UI Fallback Guard:** Always resolve `pedometerTracking.trackingMode` against `capabilities.availableModes` when reading normalized settings (as implemented in `pedometer/public/js/app.js:getNormalizedSettings()`). This guarantees that if a user's phone syncs `trackingMode: "hardware"` to a tablet or device lacking `TYPE_STEP_COUNTER`, the secondary device cleanly falls back to `software_normal` without overwriting the phone's synced preference.

---

## 3. Server SQLite v2 Schema, Sync & Backup Compatibility (`src/server/`)

`habits-tracker/src/server/storage/repository.js` shares the exact same v1 tables (`sync_meta`, `entries`, `settings`, `applied_mutations`) and field-level Last-Write-Wins (LWW) engine.

### Zero-Breaking SQLite v1 → v2 Extension
Add three standalone, lazy-loaded tables in `src/server/storage/db.js` (`CREATE TABLE IF NOT EXISTS`, upgrading `schema_version` `'1' → '2'` idempotently):
1. `minute_buckets(date_key PRIMARY KEY, buckets_json, rev, updated_at, deleted_at)` — sparse non-zero 1-min tuples (`~1.5–2.5 MB/year`).
2. `walk_sessions(id PRIMARY KEY, date_key, started_at, ended_at, meta_json, rev, updated_at, deleted_at)` — lightweight summaries + simplified polyline (`~2–4 KB/walk`), safe to list/sync eagerly.
3. `walk_tracks(session_id PRIMARY KEY REFERENCES walk_sessions(id) ON DELETE CASCADE, encoding, track_blob, point_count, updated_at)` — `delta-v1-gzip` compressed full step-correlated GPS tracks (`node:zlib`), lazy-loaded strictly on walk detail open or GPX export.

### Sync, REST & Backup Rules
1. **Entries coexist cleanly with Sleep & Habit fields:**
   - `patchEntryFields()` merges field-by-field (`steps`, `activeDurationMs`, `hourlySteps`, `hourlyDurationMs`, `pedometerSource`) into `data_json` without touching Sleep/Mood/Habit fields.
   - Never embed minute arrays or GPS tracks inside `entries.data_json` — keeps `/api/v1/sync` well below `MAX_BODY` and preserves 1:1 `habits-tracker` compatibility.
2. **Incremental `/api/v1/sync` & Lazy REST Endpoints (`src/server/sync.js`, `src/server/router.js`):**
   - Extend `/api/v1/sync` mutations with `minuteBuckets.put`, `walk.upsert`, `walk.patchMeta`, and `walk.delete`.
   - Delta pulls return `changes: { entries, settings, walkSessions }` (summaries only) plus `changedMinuteDates: ['YYYY-MM-DD', ...]`, notifying clients which dates have updated 1-minute precision without pushing full minute or track payloads on every poll.
   - Add protected REST endpoints: `GET/PUT /api/v1/precision/:YYYY-MM-DD`, `GET/POST /api/v1/walks`, `GET/PATCH/DELETE /api/v1/walks/:id`, `GET /api/v1/walks/:id/track`, `GET /api/v1/walks/:id.gpx` (`Content-Type: application/gpx+xml`), plus optional 49-column CSV endpoints (`GET /api/v1/export.csv`, `POST /api/v1/import-csv`).
3. **Dual Daily Backup Strategy (`src/server/storage/backup.js`):**
   - Keep `pedometer-YYYY-MM-DD.json` strictly for lean `entries` + `settings` (tiny, human-readable, compatible with `POST /api/v1/import`).
   - Write a companion full-fidelity SQLite snapshot once per day via `VACUUM INTO` + `node:zlib` gzip (`pedometer-YYYY-MM-DD.db.gz`), preserving all `minute_buckets`, `walk_sessions`, and `walk_tracks` cleanly with automatic rotation (`keepBackups`).

---

## 4. Capacitor Android Native Merge (`mobile/android/`)

### 4.1 Java Source & Unit Tests
Move all **21 production classes** and **7 JVM test classes** from `pedometer/mobile/android/app/src/` into `habits-tracker/mobile/android/app/src/`:
- **Package choice:** Either keep them under `com.lifestyleassistant.pedometer` (zero internal refactor; reference full class names in `AndroidManifest.xml` and import `com.lifestyleassistant.pedometer.PedometerPlugin` in `MainActivity.java`) **or** refactor to `com.lifestyleassistant.app.pedometer`.
  - If keeping `com.lifestyleassistant.pedometer`, update `R` imports (`com.lifestyleassistant.app.R`) in `StepTrackingService.java` and `WalkSessionService.java` (for `R.drawable.ic_stat_notify`).
- **Production classes (`main/java/...` — 21 classes):**
  - Core plugin & SQLite v2 storage: `PedometerPlugin.java`, `PedometerDbHelper.java`, `PedometerPrefs.java`, `CapabilityDetector.java`
  - DSP & passive step engines: `SensitivityTable.java`, `HalfWaveLobe.java`, `AccelerometerDspFrontEnd.java`, `StandardStepEngine.java`, `EnergySavingStepEngine.java`, `HardwareStepProcessor.java`, `HardwareRecoveryHelper.java`, `StepAccumulator.java` (dual-writes `hourly_steps` + sparse `minute_steps`)
  - Explicit GPS Walk engine (zero Play Services): `GpsPointFilter.java`, `WalkSessionMath.java`, `WalkSessionService.java` (AOSP `LocationManager`, `FOREGROUND_SERVICE_TYPE_LOCATION`, step-gated drift suppression, crash recovery)
  - Passive foreground service & reliability: `StepTrackingService.java`, `PedometerAlarmScheduler.java`, `ScheduleAlarmReceiver.java`, `BootReceiver.java`, `PackageReplacedReceiver.java`, `ServiceWatchdogWorker.java`
- **JVM test classes (`test/java/...` — 7 classes, 41 tests):**
  - `AccelerometerDspFrontEndTest.java` (5), `StandardStepEngineTest.java` (6), `EnergySavingStepEngineTest.java` (5), `HardwareStepProcessorTest.java` (6), `StepAccumulatorTest.java` (8), `GpsPointFilterTest.java` (6), `WalkSessionMathTest.java` (5).

### 4.2 `MainActivity.java` Registration & Gradle Dependencies
In `habits-tracker/mobile/android/app/src/main/java/com/lifestyleassistant/app/MainActivity.java`:
1. Register `PedometerPlugin.class` before `super.onCreate(savedInstanceState)` alongside `SleepReminderPlugin.class`:
   ```java
   registerPlugin(SleepReminderPlugin.class);
   registerPlugin(PedometerPlugin.class);
   super.onCreate(savedInstanceState);
   ```
2. Call `ensureTrackingInfrastructureAndRecover()` (from `pedometer/.../MainActivity.java`) in `onCreate` and `onResume` so notification channels (`pedometer_tracking_channel` and `pedometer_walk_session_channel`), WorkManager watchdog, auto-alarms, and hardware force-stop missed-step recovery initialize cleanly.
3. Add WorkManager to `habits-tracker/mobile/android/app/build.gradle`:
   ```gradle
   implementation "androidx.work:work-runtime:2.9.1"
   ```

### 4.3 `AndroidManifest.xml` & Resources Merge
1. **Permissions to add** (deduplicating `INTERNET`, `POST_NOTIFICATIONS`, `SCHEDULE_EXACT_ALARM`, `RECEIVE_BOOT_COMPLETED`, `FOREGROUND_SERVICE`, `REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` already declared by `habits-tracker`):
   ```xml
   <uses-permission android:name="android.permission.ACTIVITY_RECOGNITION" />
   <uses-permission android:name="android.permission.FOREGROUND_SERVICE_HEALTH" />
   <uses-permission android:name="android.permission.HIGH_SAMPLING_RATE_SENSORS" />
   <uses-permission android:name="android.permission.WAKE_LOCK" />

   <!-- Explicit opt-in "Record Walk" GPS sessions ONLY (zero ACCESS_BACKGROUND_LOCATION) -->
   <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />
   <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />
   <uses-permission android:name="android.permission.FOREGROUND_SERVICE_LOCATION" />
   ```
   > **Privacy & Play-policy guardrail:** Never declare `ACCESS_BACKGROUND_LOCATION`. Because `WalkSessionService` is started strictly from the foreground UI when the user taps **Record Walk**, Android allows continuous GPS recording with the screen locked under `While using the app` (`ACCESS_FINE_LOCATION`) + `FOREGROUND_SERVICE_LOCATION`.
2. **Data Access Attribution (API 30+):**
   ```xml
   <attribution
       android:tag="com.lifestyleassistant.app.step_counter_tag"
       android:label="@string/step_counter_tag" />
   ```
   *(Match `CapabilityDetector.ATTRIBUTION_TAG` to the declared tag and add `<string name="step_counter_tag">Step Counter</string>` to `res/values/strings.xml`.)*
3. **Services & Receivers inside `<application>`:**
   - Add `StepTrackingService` (`android:exported="false"`, `android:foregroundServiceType="health"`).
   - Add `WalkSessionService` (`android:exported="false"`, `android:foregroundServiceType="location"`).
   - Add `ScheduleAlarmReceiver` (`exported="false"` with `ALARM_AUTO_START`, `ALARM_AUTO_STOP`, `ALARM_HOUR_TICK`, `ALARM_SLEEP_WAKE`).
   - Either add `BootReceiver` + `PackageReplacedReceiver` (`exported="false"`) or invoke their pedometer restore hooks directly from `habits-tracker`'s existing `SleepReminderBootReceiver`.
4. **Notification Icon & `FileProvider`:**
   - Copy `pedometer/mobile/android/app/src/main/res/drawable/ic_stat_notify.xml` into `habits-tracker/mobile/android/app/src/main/res/drawable/`.
   - `habits-tracker/mobile/android/app/src/main/res/xml/file_paths.xml` already declares `<cache-path name="my_cache_images" path="." />` with authority `${applicationId}.fileprovider`, which exposes both `<cacheDir>/image/share.jpg` and `<cacheDir>/gpx/*.gpx` without extra changes.
5. **Debug-only Cleartext Allowlist (Optional for `adb reverse` QA):**
   - Copy `src/debug/AndroidManifest.xml` and `src/debug/res/xml/network_security_config.xml` (allowing cleartext strictly to `localhost`, `127.0.0.1`, and `10.0.2.2` in debug builds only, keeping release builds HTTPS-only).

---

## 5. Verification Summary (Automated Suites & Android Emulator QA)

### 5.1 Automated Verification Gates

| Suite | Result | Evidence / Coverage |
| :--- | :---: | :--- |
| Node.js domain, storage, sync & API (`npm.cmd test`) | **PASS** | **61/61 tests** across 13 suites (`metrics`, `calendar`, `precision`, `geo`, `charts`, `storage`, `sync`, `walks-api`, `client-sync` including SQLite v2 migration, GPX 1.1 export, `VACUUM INTO` `.db.gz` backup, Browser GPS Simulator, and `applyRemoteWalkChangesToNative`). |
| Android JVM unit suite (`.\gradlew.bat testDebugUnitTest`) | **PASS** | **41/41 tests** across 7 classes (`AccelerometerDspFrontEndTest`: 5, `EnergySavingStepEngineTest`: 5, `GpsPointFilterTest`: 6, `HardwareStepProcessorTest`: 6, `StandardStepEngineTest`: 6, `StepAccumulatorTest`: 8, `WalkSessionMathTest`: 5). |
| Capacitor sync & Debug APK (`cap:sync` + `assembleDebug`) | **PASS** | Clean sync of all web + Leaflet vendor assets into `mobile/android/app/src/main/assets/public/` and clean APK build. |

### 5.2 Hybrid Precision & GPS Walk Emulator QA (`emulator-5554`, API 36)

> **Emulator GPS Injection Note (API 36 `ranchu` GNSS):** On Android 36 `google_apis_playstore` (`x86_64`) emulators, `adb emu geo fix` may report `0` GNSS location deliveries to `LocationManager`. Deterministic GPS testing on API 36 works cleanly via `adb shell appops set com.android.shell android:mock_location allow` + `adb shell cmd location providers add-test-provider gps --supportsAltitude --supportsSpeed --supportsBearing` + `set-test-provider-location gps --location <lat>,<lon> --accuracy <m>` alongside 25 Hz emulator-console accelerometer pulses (`sensor set acceleration`).

| # | Scenario | Result | Evidence Observed on `emulator-5554` |
| :-: | :--- | :---: | :--- |
| **1** | **Zero-GPS Passive Baseline** | **PASS** | `ACCESS_FINE_LOCATION=false`, `ACCESS_BACKGROUND_LOCATION` absent. `StepTrackingService` ran with `isForeground=true`, `foregroundId=5101`, `types=0x00000100` (`health` ONLY); `dumpsys location` showed **0 active listeners**. 20s @ 1.8 Hz synthetic walk recorded 35 steps (`20` flushed in `hourly_steps` and sparse `minute_steps`, exact 1:1 parity, `user_version = 2`); Day view `1h` / `15m` (61 slots) / `1m` (sparse active bars) and passive Walking Bout (`14:50–14:51 • 35 steps • 108 spm`) rendered accurately. |
| **2** | **Location Permission & Foreground Walk Start** | **PASS** | Tapping **Record Walk** showed in-app location rationale (`"While using the app"`), prompted Android's foreground-only `Precise` + `While using the app` dialog (no background location). `WalkSessionService` started cleanly with `isForeground=true`, `foregroundId=5102`, `types=0x00000008` (`FOREGROUND_SERVICE_TYPE_LOCATION`), `pedometer_walk_session_channel`, `actions=2` (Pause/Stop); `dumpsys location` showed `HIGH_ACCURACY` GPS listener; zero `SecurityException` in `logcat`. |
| **3** | **Simultaneous GPS + Steps Walk** | **PASS** | 20-point GPS path + simultaneous 1.8 Hz walking persisted 20 fixes live to `walk_points`, rendered 21 Leaflet overlay paths, recorded `126.98 m` → `141.08 m` GPS distance, and incremented daily total cleanly (`35 → 180` steps, `hourlySumSteps == minuteSumSteps == 180`, zero double-counting). |
| **4** | **Step-Gated Stationary Drift Suppression** | **PASS** | With `dSteps = 0` at the settled anchor, 5 injected GPS fixes jittering ±6 m were **100% suppressed** by `GpsPointFilter`: `gps_distance_m` stayed locked at `160.057 m` and `pointCountTotal` remained `22` (`0.00 m` drift creep, zero spiderweb). |
| **5** | **Pause / Resume Gap Integrity** | **PASS** | Tapped **Pause** (`paused_duration_ms = 4,536 ms`), jumped GPS 300 m north while paused, tapped **Resume**, and walked 5 more points (`~28.2 m`). Verified `segment_break = 1` persisted at `seq 22`, 1 dashed pause connector rendered on Leaflet, and final `gps_distance_m` was **`188.27 m`** (`160.06 m + 28.21 m` — 300 m paused jump completely excluded). |
| **6** | **Finish, Detail Map, Scrubber & GPX Share** | **PASS** | Saved `"Emulator Park Loop"` (`status = completed`, `27` points, `164` steps, `polyline` & `bbox_json` populated). `WalkSessionService` stopped completely and `dumpsys location` logged `gps provider -registration` (**0 active listeners**). Detail view verified: step scrubber updated live readout (`Step 71 → Step 141`), **Clean SVG** rendered `walk-offline-svg` (`48` lines, `2` paths, `5` markers), Dark mode toggled cleanly, GPS-vs-Step stride calibration card rendered, and **Export GPX** generated `cache/gpx/walk-2026-12-13-95e5e7e1.gpx` (`5,288` bytes, valid GPX 1.1 with `<pedometer:steps>`) and launched `ChooserActivity` via `FileProvider` with zero `FileUriExposedException`. |
| **7** | **Crash / Process-Death Recovery** | **PASS** | Started 2nd walk, recorded 5 GPS points (`28.22 m`), killed app via `adb shell am force-stop com.lifestyleassistant.pedometer`, relaunched. Recovery banner appeared immediately (`"Unfinished walk from 02:59 PM • 0.02 mi • 19 steps"`); tapping **Finish & Save** saved `"Recovered Stroll"` with all **5 points preserved** (`32` total points across both walks, zero data loss). |
| **8** | **Bidirectional Multi-Device Sync & Backups** | **PASS** | Synced Android → local Node server (`http://localhost:4322` via `adb reverse`): both walks (`serverRev 33`), all 9 sparse minute buckets (`220` steps), lazy `/api/v1/walks/:id/track` (`27` pts, `delta-v1-gzip`), and server `/api/v1/walks/:id.gpx` (`5,288` B, `application/gpx+xml`) verified. `data/backups/` created both lean `pedometer-2026-12-13.json` (`3,177` B) and full compressed `pedometer-2026-12-13.db.gz` (`5,272` B). Caught and fixed a native persistence gap (`applyRemoteWalkChangesToNative` in `sync.js` + `app.js`): remote `PATCH /api/v1/walks/:id` now updates **both** the Android UI **and** Android native SQLite `walk_sessions` automatically via live SSE (`"Emulator Park Loop (Verified SSE)"`), with zero `logcat` errors. |

*(Baseline Phase 6 checks — Software Standard 50 Hz vs. Energy-Saving 5 Hz, pocket-bump rejection, 24h manual Edit Steps, Share JPEG, CSV export, exact-alarm & battery-optimization intents — also remain verified and regression-free.)*

---

## 6. Physical Android Device Verification Checklist (Pre-Release)

Because the Android Emulator (`Goldfish HAL`) exposes only a 3-axis accelerometer and lacks a hardware step sensor hub and real GNSS radio, execute these checks on a physical Android phone (API 33–36) before production release:

1. **Idle Battery & Zero-WakeLock Check (24h Passive Hardware Mode):**
   - Run passive pedometer with sparse 1-minute buckets enabled (no GPS walk recorded) with `ACTIVITY_RECOGNITION` granted (auto-selects **Hardware Step Sensor**).
   - Confirm via `adb shell dumpsys sensorservice | grep -i step`, `adb shell dumpsys power | grep -i Pedometer`, and `adb shell dumpsys location | grep -i pedometer`: **zero `PARTIAL_WAKE_LOCK`** and **zero active location requests** in Hardware mode.
   - Verify sparse `minute_steps` stays compact (~80–150 rows/day with zero empty minutes).
2. **100-Step Pocket Walking Trial & Force-Stop / Reboot Recovery (`SPEC §4.2`):**
   - Lock the screen, walk 100 counted steps in pocket → verify reported delta is within **±3 steps**.
   - Force-stop the app mid-day, walk 50 steps, relaunch → verify `HardwareRecoveryHelper` credits missed delta cleanly; reboot device → verify `BootReceiver` resets hardware baseline with zero spikes.
3. **Real Outdoor Pocket Walk (1–2 km, Screen Locked):**
   - Start a GPS walk from the foreground UI (`While using the app` permission only), lock the screen immediately, place phone in pocket, and walk 1–2 km including a 30-second crosswalk stop.
   - Verify `WalkSessionService` stays alive with screen off, crosswalk stop produces zero GPS spiderweb thanks to step-gating, recorded GPS distance matches a reference map within ±2–3%, `gpsDistanceM / steps` yields a realistic personal stride length, and tapping **Stop** clears the GNSS status bar icon within 1–2 seconds.
4. **Offline Walk + Later Sync:**
   - Enable Airplane Mode (leaving GPS radio on), record a short walk, confirm the Offline SVG map (`walk-offline-svg`) renders immediately, then reconnect Wi-Fi and verify the walk summary + compact track sync cleanly to the server.
5. **Screen-Off OEM Schedule & Status Bar Polish:**
   - Test Auto-Stop (+2 min) and Auto-Start (+4 min) with screen locked after granting `SCHEDULE_EXACT_ALARM`, and verify **Prefer Step Detector** on OEMs known to batch-stall `TYPE_STEP_COUNTER`.
   - On API 35+ light mode, optionally set `WindowInsetsControllerCompat.setAppearanceLightStatusBars(!isDark)` when toggling theme so status bar icons stay high-contrast.
