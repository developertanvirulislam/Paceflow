# Verify distribution job persistence in a deployed environment

This runbook verifies the persistence and concurrency mode actually used by a running PaceFlow backend. Source configuration and CI tests do not prove which environment variables, credentials, IAM permissions, or instance count are active in production.

## Read-only check

1. Sign in to the deployed PaceFlow application normally.
2. Open the browser developer tools and select **Network**.
3. Open the distribution job history view (or refresh it if already open).
4. Find the authenticated request to `GET /api/distribution/jobs` (it may include `?limit=...`).
5. Inspect the JSON response's top-level `storePersistence` object.
6. Share only that object with the engineering team. Do not copy request headers, cookies, Firebase ID tokens, authorization values, job contents, or user identifiers.

The endpoint is behind Firebase authentication. Do not make it public or disable its auth middleware to perform this check.

## Interpret the result

### Shared Firestore persistence (required for multi-instance operation)

The expected combination is:

- `storageScope: "firestore_admin"`
- `isEphemeralStorage: false`
- `multiInstanceShared: true`
- `concurrencyLockScope: "distributed_firestore"`
- `singleInstanceRequired: false`
- `multiInstanceBlockedByConfig: false`

This confirms the running process reports a Firestore-backed shared job store and distributed Firestore lock. It does not independently prove that the service identity has every required permission for all future writes; successful real job operations and server logs remain useful corroboration.

### Single-instance local persistence

A local store may report `multiInstanceShared: false`, `singleInstanceRequired: true`, and a single-instance lock scope. This is only an acceptable topology if the hosting service is actually constrained to one instance.

Pay attention to `storageScope`:

- `ephemeral_tmp`: job records can be lost when the container is recreated. This is not suitable for durable production job history.
- `configured_directory`: the application is using `PACEFLOW_DISTRIBUTION_JOBS_DIR`. Verify independently that the path is on storage that survives container recreation; a configured path alone does not prove the host volume is persistent.
- `in_memory`: records are process-local and are lost on restart.

If the environment declares multiple instances while shared Firestore persistence and locking are not active, `multiInstanceBlockedByConfig` should be true and distribution preview requests should be rejected by the topology safety check.

## Additional diagnostic fields

- `durableMode`: whether the store reports durable persistence.
- `restartedWithPersistedJobs` and `persistedJobCountOnBoot`: whether persisted jobs were recovered during startup.
- `corruptFilesSkipped`: local job files skipped during recovery.
- `writeErrorCount` and `lastWriteAtIso`: write-health indicators for the store implementation.
- `staleLockTtlMs`: distributed lock stale-lock expiry configuration, when applicable.

A zero persisted-job count is not by itself a failure; the service may simply have no prior jobs.

## Firestore database and hosting checks

The current persistence implementation obtains the Firestore database ID from the applet configuration when creating the Admin Firestore client. Verify the deployed applet configuration and IAM permissions for that exact database in the cloud console. A named Firestore database must not be assumed to receive the default database's free-quota treatment.

Do not change database IDs, migrate databases, alter instance limits, grant IAM roles, or deploy configuration as part of this read-only verification. Those are separate operational changes requiring explicit approval.

## Current endpoint behavior

The route is `GET /api/distribution/jobs`, mounted under `/api/distribution`, and protected by Firebase auth. It returns the signed-in user's jobs plus a sanitized `storePersistence` diagnostic object. The diagnostic response is intended for operational verification; treat the whole response as private because it also contains user job data.
