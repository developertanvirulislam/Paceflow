# PaceFlow engineering roadmap

Living, prioritized plan. Context and evidence: [project-context.md](./project-context.md).
Status as of 2026-12-17.

## P0: delivery safety (ships as one change set)

The per-device ledger phases must ship and deploy together. Production notification dispatch
stays disabled until the integration is complete and the two-worker staging verification
has passed.

1. **Ledger foundation (Phase 1, done on `feat/delivery-ledger-port-phase1`)**: shared
   ledger port; Firestore Admin and in-memory stores; dispatch generation and cycle ID;
   cycle-fenced claim, renew and terminal updates.
2. **Sender outcome classification (Phase 2)**: `delivered`, permanent or retryable
   `rejected`, and `unknown` (timeout, network or unclassified error). No
   `Promise.race`-based timeouts.
3. **Scheduler integration (Phase 3)**: initialize device records after claim, claim each
   device before sending, record outcomes under the lease, deactivate a subscription only
   after a committed permanent rejection, and derive job status from the ledger summary.
   Legacy jobs and non-ledger-claimed cycles get no automatic resend. REST mode fails closed.
4. **Production dispatch hard gate**: production cannot dispatch (background interval or
   `process-due`) until a reviewed change records the staging evidence; `process-due` no
   longer lets any signed-in user trigger global dispatch.
5. **Concurrency and recovery tests**: two-worker races, crash with an in-flight attempt,
   timeout followed by a late response, partial delivery, and stale workers after a
   snooze, on the in-memory and Firestore stores.

## P1: verification and release

6. **Firestore emulator tests in CI** (free on GitHub Actions): executed security-rules
   tests (`firestore.rules.test.ts` is only a case list today) and ledger transactions
   under real contention.
7. **Two-worker staging verification** (`docs/notification-staging-verification.md`).
   Blocked: needs a staging Firebase project and credentials.
8. **Production release** with notification dispatch disabled: health, sign-in, Firestore
   access, distribution preview, notification settings. Blocked: needs hosting access.

## P2: product quality

9. Review and close or update stale PRs #87 and #13.
10. Split the 2.6 MB frontend bundle: lazy-load heavy views (maps, charts, distribution).
11. Developer README: setup, scripts, environment, release process.
12. Wider review: AI endpoint limits and validation, error handling, `src/App.tsx` size.

## Blockers needing the owner

| Blocker | Needed for | What is needed |
|---|---|---|
| Hosting access | Production and staging deploys | Confirm the platform (AI Studio / Cloud Run?) and give this machine or session a way to deploy, or deploy from the release instructions yourself. |
| Staging Firebase project | Two-worker verification (#7) | A staging project ID and database, plus credentials available to the runner via ADC or a service-account file outside the repo. |
| GitHub automation | PRs and merges | `gh` is not installed and no API token is configured here. Pushing via Git Credential Manager may work; PR creation may need `gh auth login` by you, or a signed-in browser. |
| Java | Running the Firestore emulator locally | Optional; CI can run the emulator instead. |

## Decisions

- 2026-12-17: Ledger phases 1–3 stay on one branch and merge together, so `main` never holds
  a partly integrated ledger that someone could deploy.
- 2026-12-17: Production dispatch is blocked in code, not only by environment flags,
  until staging evidence is recorded.
