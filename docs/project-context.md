# PaceFlow project context

Internal engineering context, built from repository evidence on 2026-12-17. Each statement is
marked **[confirmed]** (seen in code, config or git history), **[assumed]** (inferred, not
verified) or listed under open questions. Update this file when any of these change.

## What PaceFlow is

- **[confirmed]** "Automated monthly-to-daily growth tracker and situation-aware AI workload
  planner" (`metadata.json`); page title "PaceFlow — Growth & Daily Workload Planner".
- **[confirmed]** Users set monthly targets; PaceFlow breaks them into daily and weekly tasks
  that fit each day's real capacity (class routine, sleep, calendar busy blocks, session
  limits), reminds them through push notifications and alarms, and learns from execution
  history.
- **[confirmed]** English and Bangla UI (`src/i18n/locales/en.ts`, `bn.ts`); class routines,
  exceptions and "universityClasses" are first-class concepts.
- **[assumed]** Primary users are university students and early-career professionals,
  including Bangla speakers, planning study and growth goals. Not stated anywhere explicitly.

## Architecture

- **[confirmed]** One Node.js process (`server.ts`): Express API under `/api/*`, plus the
  React 19 + Vite SPA (Vite middleware in development, static `dist/` in production).
  Health check: `GET /api/health`.
- **[confirmed]** Firebase Auth on the client. User data lives in Firestore under
  `users/{uid}/...`; the browser writes most of it directly under `firestore.rules`
  (ownership, verified email, `hasOnly` field allowlists, see `security_spec.md`).
- **[confirmed]** The server reaches Firestore through the Admin SDK (service-account JSON or
  `PACEFLOW_FIRESTORE_ADMIN_ADC=true`) or, as a fallback, through REST with the caller's ID
  token. The REST fallback cannot do cross-user queries or Admin-only fields.
- **[confirmed]** AI runs only on the server (`server/ai/*`): router, retries, Zod validation,
  telemetry. Gemini is the active provider; `.env.example` says the Anthropic and OpenAI
  adapters are disabled globally. Scheduling output is checked by a deterministic validator
  (`server/scheduling/validator.ts`); AI cannot override hard constraints.
- **[confirmed]** Integrations: Notion (AES-256-GCM encrypted tokens, outbox sync), Google
  Calendar and Tasks (OAuth, encrypted secrets), optional WhatsApp reminder "knocks",
  geofenced place alarms (Google Maps components).
- **[confirmed]** PWA: `public/sw.js`, `public/manifest.webmanifest`; Web Push via VAPID keys.

## Major subsystems

| Area | Code | Notes |
|---|---|---|
| Workspace UI | `src/App.tsx` (2.4k lines), `src/components/*` | Today, Weekly, Monthly, Calendar, alarms, place alarms, class routine, sleep, coach chat, insights, integrations |
| Distribution engine | `server/distribution/*`, `/api/distribution` | Preview → apply → rollback jobs; capacity, conflicts, dependencies, recurrence; Firestore-backed jobs and distributed locks, or single-instance local store |
| Notifications | `server/notifications/*`, `/api/notifications` | Queue per user, 90 s dispatch leases with heartbeats, fenced updates, every send through the per-device delivery ledger (on the unmerged ledger branch) |
| AI | `server/ai/*`, `/api/ai/*` | Planning helpers, batching, coach chat, usage telemetry |
| Integrations | `server/integrations/*`, `/api/notion`, `/api/google` | Encrypted credential storage, sync history |
| Place alarms | `server/placeAlarms/*`, `/api/place-alarms` | Geofence evaluation and actions |

## Background work

- **[confirmed]** `server.ts` runs the due-notification processor every 30 s, but only when
  `shouldRunBackgroundNotificationDispatcher` allows it. In production that requires an
  explicit single-instance acknowledgement and a persistent runtime-cache path. On the
  ledger branch it is also blocked in code until staging evidence is recorded
  (`PRODUCTION_DISPATCH_STAGING_EVIDENCE`).
- **[confirmed]** On `main`, `POST /api/notifications/process-due` runs the same processor
  for **all** users when called with `x-cron-secret`, **or by any signed-in user**, and is
  not tied to the production dispatch gate. The frontend never calls it. Fixed on the
  ledger branch: production accepts only the cron secret (compared in constant time),
  every call obeys the dispatch gate (503 `dispatch_disabled`), and processor errors return 500.

## Deployment

- **[confirmed]** No deployment workflow in `.github/workflows`; CI only validates
  (`application-ci.yml`, `distribution-benchmark.yml`).
- **[assumed]** Hosted as a Google AI Studio applet on Cloud Run: `.env.example` says AI
  Studio injects `GEMINI_API_KEY` and `APP_URL` with "the Cloud Run service URL", and
  `firebase-applet-config.json` / `metadata.json` are AI Studio applet files. The runbook
  (`docs/production-release-runbook.md`) itself says the live platform is unconfirmed.
- **[confirmed]** Release gates: `docs/production-release-runbook.md`,
  `docs/distribution-production-readiness.md`, `docs/notification-staging-verification.md`.

## Verification status (2026-12-17, branch `feat/delivery-ledger-port-phase1`)

Run locally on Windows with the frozen lockfile (`bun install --frozen-lockfile --ignore-scripts`):

- `tsc --noEmit`: pass.
- `vite build`: pass. One 2.6 MB JS chunk (668 kB gzipped); no code splitting yet.
- Distribution tests: 61/61.
- Application tests: 303/303 after Phase 3 (243 before it). The first run on this
  machine had 6 Windows-only failures, all fixed in this branch:
  - the runtime cache called `fsync` on a read-only handle, which Windows rejects with
    EPERM. That paused notification dispatch on Windows dev machines.
  - one test imported a Windows path as an ES module URL.
- `firestore.rules.test.ts` is a list of cases, not an executed test; no rules test runs
  in CI.

## Known gaps and risks

1. On `main`, `process-due` lets any signed-in user trigger global dispatch, including in
   production (fixed on the ledger branch, not merged).
2. On `main`, a timeout or crash mid-send can still cause a duplicate device delivery. The
   ledger branch bounds this to one automatic attempt per device when the outcome is
   ambiguous (a device can then miss the reminder); it is not merged or deployed.
3. Multi-instance dispatch has never been verified against a real Firestore project
   (issue #33); the two-worker staging runner has not been executed.
4. Firestore security rules have no executed tests.
5. Large single-bundle frontend; `src/App.tsx` is 2.4k lines.
6. Open PRs #87 and #13 predate later merged work and need review before closing.

## Open questions (need the owner)

1. Where is production hosted, and how is a release deployed today (AI Studio "Deploy",
   `gcloud run deploy`, other)? Which account can do it?
2. Is production notification dispatch currently enabled
   (`PACEFLOW_NOTIFICATION_DISPATCH_SINGLE_INSTANCE`), and does anything call
   `process-due` with the cron secret?
3. Is there a separate staging Firebase project for the two-worker verification, and which
   credentials should run it?
4. Who are the intended users and what does "done" look like for the product?
