# CONTEXT

## Site map
- `/` (`public/index.html`): Manual task input + `+` button for new entries, spreadsheet-style log viewer (`Date` group header + `task` cells with inline time & `hours`/`minut` duration labels), CSV export (no background tracking)
- `/api/logs` (`api/logs.js`): Cross-platform log sync endpoint (`GET`, `POST`, `DELETE`)
- `desktop/daemon.mjs`: Zero-dependency Win/Mac/Linux background daemon + local UI server (`127.0.0.1:7420`)
- `mobile/`: Event-driven Android (`AccessibilityService`), iOS (`DeviceActivityMonitor` / `AppIntent` / `ReplayKit`), and TS client

## URLs
- GitHub: https://github.com/NewFrontier042826/tracker
- Vercel: https://screen-tracker-gamma.vercel.app

## Status
- Built unified schema (`shared/schema.mjs`), state machine (`shared/tracker-core.mjs`), desktop daemon, mobile services, minimalist UI, and Vercel API.
- Added decoupled late work-log duration calculation (`calcLateWorkLogDuration`, `parseTimeRangeFromText`) in `shared/schema.mjs` and wired it into `public/app.js` (`addManualEntry`, `completeTask`, `updateRecordTaskCell`) with audit fields (`is_late`, `late_min`, `duration_source`, `has_overlap`, `logged_at`).
- Verified `npm test` (`tests/verify.mjs` exit 0, including late-encode, `$DUR_MIN <= 0`, overlap, TZ, and zero-emoji checks).

## Next tasks
- Optional: run `node desktop/daemon.mjs --sync https://screen-tracker-gamma.vercel.app/api/logs` locally or install startup via `node desktop/install-service.mjs --print`.
