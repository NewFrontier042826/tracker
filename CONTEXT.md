# CONTEXT

## Site map
- `/` (`public/index.html`): Ultra-minimalist 4-column log viewer (`TASK`, `DATE`, `START`, `DUR`), browser auto-capture, CSV export
- `/api/logs` (`api/logs.js`): Cross-platform log sync endpoint (`GET`, `POST`, `DELETE`)
- `desktop/daemon.mjs`: Zero-dependency Win/Mac/Linux background daemon + local UI server (`127.0.0.1:7420`)
- `mobile/`: Event-driven Android (`AccessibilityService`), iOS (`DeviceActivityMonitor` / `AppIntent` / `ReplayKit`), and TS client

## URLs
- GitHub: https://github.com/NewFrontier042826/tracker
- Vercel: pending

## Status
- Implemented unified schema (`shared/schema.mjs`, `shared/tracker-core.mjs`), desktop probes/daemon, mobile background services, serverless API, and minimalist UI.
- Verified with `node tests/verify.mjs` (schema, TrackerCore, Windows live probe `warmProbeMs` ~10-46ms, RSS ~59MB, HTTP + Vercel handler roundtrip).

## Next tasks
- Run `vercel --prod` and update live Vercel URL above.
