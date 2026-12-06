# Distribution production readiness checklist

This checklist separates repository-backed facts from settings that must be verified in the deployed hosting environment. Passing repository tests does not establish that production is configured safely.

## 1. Required topology decision

Choose exactly one supported deployment topology before enabling distribution mutations.

### Option A: Firestore-backed shared persistence (recommended)

Verify all of the following in the deployed service:

- `PACEFLOW_FIRESTORE_ADMIN_ADC=true`, or a valid server-side `FIREBASE_SERVICE_ACCOUNT_JSON` is configured.
- The Cloud Run runtime service account has the required Firestore IAM permission (the repository's `.env.example` documents `roles/datastore.user`).
- The Admin SDK can access the exact Firestore database ID configured in `firebase-applet-config.json`.
- `GET /api/distribution/jobs` reports `storageScope: "firestore_admin"`, `multiInstanceShared: true`, and `concurrencyLockScope: "distributed_firestore"`.
- `singleInstanceRequired` and `multiInstanceBlockedByConfig` are both `false`.

The named database configured by the app must be checked explicitly. Do not assume that its quota or billing treatment matches the default Firestore database.

### Option B: Single-instance local persistence

Use this only when shared Firestore Admin persistence is unavailable and the hosting service is explicitly constrained to one instance.

- Set the Cloud Run maximum instance count to one. The application cannot verify the hosting platform's actual instance cap.
- Do not declare `PACEFLOW_MULTI_INSTANCE=true` or `PACEFLOW_MAX_INSTANCES>1` with local persistence. The application is designed to fail closed for distribution mutations in that mismatch.
- If job history and rollback snapshots must survive container recreation, configure `PACEFLOW_DISTRIBUTION_JOBS_DIR` to a mounted persistent volume and independently verify that the volume survives recreation.
- Treat `ephemeral_tmp` and `in_memory` storage as non-durable. A configured directory is not proof of persistent backing storage.

## 2. Runtime configuration checks

Repository-backed behavior:

- `server.ts` listens on `PORT` (unless it equals `NGINX_PORT`), otherwise `DEFAULT_APP_PORT`, otherwise port `3000`.
- The server binds to `0.0.0.0`.
- When `NODE_ENV=production`, Express serves the built frontend from `dist`; the deployment must therefore build and include the frontend assets.
- Firebase Admin Firestore uses Application Default Credentials when no service-account JSON is supplied. Enabling ADC does not grant IAM permissions; the runtime service identity still needs access.
- The distribution router is mounted under `/api/distribution`; its routes require a Firebase Bearer ID token.

Verify the deployed container command, Node.js runtime compatibility, `NODE_ENV`, port wiring, build output, service identity, environment variables, and database access in the hosting console. These are deployment facts and cannot be proven from this repository alone.

## 3. Read-only post-deploy verification

1. Sign in to PaceFlow normally.
2. In browser DevTools → Network, inspect the authenticated `GET /api/distribution/jobs` response.
3. Review only the top-level `storePersistence` object using the companion runbook: [distribution persistence verification](./distribution-persistence-verification.md).
4. Confirm the reported persistence mode matches the topology selected above.
5. Check server logs for Firestore permission errors, failed job writes, lock acquisition failures, and startup configuration errors.
6. Confirm a real preview can be created and its job can be read back. Do not apply a schedule merely as a diagnostic unless that mutation is separately intended and approved.

Never share Firebase tokens, cookies, authorization headers, service-account JSON, encryption keys, user identifiers, or full job payloads in tickets or chat.

## 4. What repository checks establish

The automated distribution tests cover simulated Firestore persistence, cross-instance lock behavior, stale-lock recovery, topology fail-closed behavior, local-store restart recovery, and storage-loss reporting. The deterministic benchmark measures scheduler execution on GitHub-hosted runners.

These checks do **not** establish:

- Production environment-variable values or Cloud Run maximum instance count.
- Runtime service-account IAM permissions on the configured named database.
- Persistence across actual production container recreation.
- Production CPU/memory limits, Firestore reads/writes, or billing.
- Whether the deployed revision contains the latest `main` commit.

The repository currently contains a distribution benchmark workflow, but no deployment workflow was found under `.github/workflows`. Deployment method and active revision therefore need confirmation in the hosting platform.

## 5. Change-control boundary

This checklist is read-only. Do not change database IDs, IAM roles, instance limits, secrets, persistent volumes, or production deployment revisions as part of verification. Any such operational change requires a separate explicit approval.
