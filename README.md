# Pedometer

Offline-first pedometer with multi-mode Android step tracking, interactive SVG charts, and zero-dependency Node.js + SQLite multi-device sync.

## Features

- **Offline-first web & PWA UI** (`public/`):
  - Day (25-point cumulative line), Week, and Month (bar) interactive SVG charts with edge-safe tooltips.
  - Five switchable metrics: Steps, Calories (6-tier MET + age/sex factor table), Distance (`m` / `km` / `mi`), Active Duration (`HH:MM:SS`), and Average Speed (`km/h` / `mph`).
  - 24-hour manual step editor with proportional duration scaling, JPEG summary card sharing, and 49-column CSV export / additive import.
  - Browser Dev Simulator when running outside Capacitor Android.
- **Zero-dependency sync backend** (`server.js`, `src/server/`):
  - Built on Node.js 22+ native `node:sqlite` (WAL mode) with field-level Last-Write-Wins (LWW) conflict resolution, idempotent mutation replay, Server-Sent Events (SSE) live push, and rotating daily JSON backups.
  - Optional `Authorization: Bearer <API_TOKEN>` protection.
- **Native Capacitor 7 Android app** (`mobile/`):
  - Three tracking modes: Hardware Step Sensor (`TYPE_STEP_COUNTER` / `TYPE_STEP_DETECTOR`), Standard Software DSP (50 Hz accelerometer), and Energy-Saving Software DSP (5 Hz accelerometer) with automatic capability fallback.
  - Foreground health service (`StepTrackingService`), native WAL SQLite store (`PedometerDbHelper`), WorkManager watchdog, boot/package-update recovery, scheduled auto-start/stop alarms, and `FileProvider` JPEG sharing.

## Prerequisites

- **Web & Sync Server**
  - **Node.js `>= 22.5.0`** (uses built-in `node:sqlite`; verified on Node.js `v22.24.0`).
  - Zero npm dependencies required for the root server and web app.
- **Android Build & Deployment (optional)**
  - **JDK 17 or 21** (`JAVA_HOME` configured, or Android Studio JBR installed).
  - **Android SDK** (`compileSdk` / `targetSdk` 35, `minSdk` 23) and **ADB Platform-Tools** (`ANDROID_HOME` or `ANDROID_SDK_ROOT`).
  - npm (for `mobile/` Capacitor dependencies).

## Quick Start (Web + Sync Server)

```bash
# Start the server on http://localhost:4322
npm start
```

On Windows, you can also double-click `start.bat` to open `http://localhost:4322` and start the server.

> **Windows PowerShell note:** If script execution is restricted on your system, invoke npm via `npm.cmd` (for example `npm.cmd test` or `npm.cmd start`).

## Configuration

Copy `.env.example` to `.env` and review the settings:

| Variable | Default | Description |
| :--- | :--- | :--- |
| `HOST` | `0.0.0.0` | Network interface to bind. Use `127.0.0.1` for local-only access. |
| `PORT` | `4322` | HTTP port. |
| `API_TOKEN` | *(empty)* | Optional Bearer token required on `/api/v1/*` endpoints (except `/api/v1/health`). Strongly recommended whenever `HOST=0.0.0.0`. |
| `CORS_ORIGINS` | *(empty)* | Comma-separated additional allowed origins (`localhost`, `127.0.0.1`, `capacitor://localhost`, `ionic://localhost`, and `*.ts.net` are allowed by default). |
| `DATA_DIR` | `./data` | Directory for the SQLite database and daily JSON backups. |
| `DB_FILE` | `<DATA_DIR>/pedometer.db` | Explicit SQLite database file path. |
| `KEEP_BACKUPS` | `30` | Number of daily JSON backups retained in `<DATA_DIR>/backups`. |
| `MAX_BODY` | `10485760` | Maximum request payload size in bytes (10 MiB). |

`server.js` reads environment variables directly without external dotenv packages. To load a `.env` file with Node.js 22+:

```bash
node --env-file=.env server.js
```

## Running Tests

### Node.js Unit & Integration Tests (39 tests)

```bash
npm test
```

### Android JVM Unit Tests

```bash
cd mobile/android
./gradlew testDebugUnitTest        # macOS / Linux
.\gradlew.bat testDebugUnitTest    # Windows
```

## Android Setup, Build & Deployment

1. Install Capacitor dependencies and sync web assets:

   ```bash
   cd mobile
   npm ci
   npm run cap:sync
   ```

2. Build a debug APK:

   ```bash
   cd mobile/android
   ./gradlew assembleDebug          # macOS / Linux
   .\gradlew.bat assembleDebug      # Windows
   ```

3. **Windows one-step deploy scripts** (from the repo root or `mobile/`):
   - `deploy-android.bat` — syncs web assets, builds the debug APK, and installs/launches on a connected device or emulator.
   - `deploy-usb.bat` — deploys strictly to a USB-connected physical device (`-UsbOnly`).
   - `mobile/deploy-android.ps1` supports `-UsbOnly`, `-Wait`, `-ReversePort` (runs `adb reverse tcp:4322 tcp:4322` for local sync over USB), `-CleanInstall`, `-Release`, `-BuildOnly`, `-SkipSync`, and `-SkipBuild`.

### Signed Release Builds

Release builds require a local signing config (gitignored):

1. Generate a keystore inside `mobile/android/`:
   ```bash
   keytool -genkey -v -keystore release-keystore.jks -alias pedometer -keyalg RSA -keysize 2048 -validity 10000
   ```
2. Copy `mobile/android/keystore.properties.example` to `mobile/android/keystore.properties` and fill in your credentials.
3. Build or deploy:
   ```bash
   cd mobile
   npm run deploy:android:release
   ```

Debug builds include a debug-only `network_security_config.xml` allowing cleartext HTTP strictly to `localhost`, `127.0.0.1`, and `10.0.2.2` for emulator/`adb reverse` testing. Release builds require HTTPS.

## API Overview

All endpoints live under `/api/v1/` (protected by `Authorization: Bearer <API_TOKEN>` when `API_TOKEN` is set, except `/api/v1/health`):

- `GET /api/v1/health` — Server status, version, auth status, and current revision.
- `GET /api/v1/events` — Server-Sent Events stream broadcasting revision updates.
- `POST /api/v1/sync` — Atomic batch mutation apply + incremental delta pull (`sinceRev`).
- `GET /api/v1/entries` / `GET|PATCH|DELETE /api/v1/entries/:YYYY-MM-DD` — Entry CRUD.
- `GET|PATCH /api/v1/settings` — Settings CRUD.
- `GET /api/v1/export` / `POST /api/v1/import` — Full JSON document export and merge/replace import.
- `GET /api/v1/export.csv` / `POST /api/v1/import-csv` — 49-column walk history CSV export and additive restore.

## Repository Structure

```text
.
├── server.js                 # Node.js server entrypoint
├── src/server/               # HTTP router, SSE hub, LWW sync engine, SQLite repository & backups
├── public/                   # Offline-first web UI, SVG charts, IndexedDB sync client & native bridge
│   └── shared/               # Pure domain modules (metrics, calendar/CSV, settings) shared by web & server
├── tests/                    # Node.js test suite (node:test)
├── mobile/                   # Capacitor 7 project & Android native implementation
│   └── android/              # Native Java DSP/step engines, foreground service, SQLite & JUnit tests
├── INTEGRATION_NOTES.md      # Notes for merging into the Lifestyle Assistant app
├── start.bat                 # Windows server quick-launch script
├── deploy-android.bat        # Windows ADB deploy wrapper
└── deploy-usb.bat            # Windows USB-only ADB deploy wrapper
```

## License

This project is licensed under the [MIT License](LICENSE). Default Capacitor Android launcher and splash screen assets are provided by `@capacitor/android` under the MIT License.

