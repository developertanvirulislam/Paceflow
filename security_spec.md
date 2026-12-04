# Security Specification — PaceFlow

## 1. Data Invariants
1. **Strict Ownership**: Every document under `/users/{userId}` and its subcollections (`targets`, `tasks`, `situationLogs`, `integrations`, `notionSecrets`, `notionOutbox`, `notionMappings`, `notionSyncHistory`) belongs strictly to `userId` (`request.auth.uid == userId`). No cross-user reads, lists, writes, or deletes are permitted.
2. **Email Verification**: Every authenticated write requires `request.auth.token.email_verified == true`.
3. **Parent Gate Integrity**: Creating or reading subcollection documents requires the parent `/users/{userId}` profile document to exist (`exists(...)`), and `DailyTask.targetId` must reference an existing `MonthlyTarget` under `/users/{userId}/targets/{targetId}` (or `'general'`).
4. **Immutable Ownership & Timestamps**: `uid` / `ownerId` and `createdAt` are immutable once written; `createdAt` and `updatedAt` must equal `request.time`.
5. **Credential Isolation & Encryption**: Notion access tokens are stored strictly encrypted at rest (AES-256-GCM) inside `/users/{userId}/notionSecrets/{secretId}` (`encryptedToken`, `iv`, `authTag`, `keyVersion`), isolated from `/users/{userId}/integrations/{integrationId}`, and never returned to the browser.
6. **Strict Key & Boundary Enforcement**: Every write enforces `keys().hasAll(...) && keys().hasOnly(...)` on create and `affectedKeys().hasOnly(...)` on update, plus string length caps, regex ID validation (`^[a-zA-Z0-9_\-]+$`), enum constraints (including `preferredLanguage in ['bn', 'en']`), and numeric bounds (including optional `priorityOrder` in `[0, 10000]`). `scheduleRevisions` remains immutable on update while allowing verified-owner deletion during clean schedule resets.

## 2. The "Dirty Dozen" Attack Payloads (All Must Return PERMISSION_DENIED)
1. **Unauthenticated Read**: Read `/users/u1/targets/t1` with `request.auth == null`.
2. **Cross-User Target Read**: User `u2` reads `/users/u1/targets/t1`.
3. **Cross-User List**: User `u2` lists `/users/u1/tasks` or `/users/u1/notionOutbox`.
4. **Identity Spoofing on Create**: User `u1` creates `/users/u1/targets/t1` or `/users/u1/notionOutbox/e1` with `ownerId: "u2"`.
5. **Shadow Field Injection**: User `u1` creates `/users/u1/integrations/notion` with extra field `rawAccessToken: "ntn_secret"` or `isAdmin: true`.
6. **ID Poisoning**: User `u1` creates `/users/u1/targets/bad$id!with*invalid#chars` or >128 chars.
7. **Unverified Email Write**: User `u1` with `email_verified: false` attempts to create `/users/u1` or `/users/u1/notionSecrets/default`.
8. **Timestamp Forgery**: User `u1` creates `/users/u1/tasks/k1` with client-supplied `createdAt` != `request.time`.
9. **Orphaned Task Creation**: User `u1` creates `/users/u1/tasks/k1` with non-existent `targetId: "missingTarget"`.
10. **Immutable Owner Tampering on Update**: User `u1` updates `/users/u1/targets/t1` or `/users/u1/notionMappings/m1` attempting to change `ownerId` or `createdAt`.
11. **Value Poisoning on Update**: User `u1` updates `/users/u1/tasks/k1` setting `priorityOrder: -5`, `/users/u1/targets/t1` setting `totalUnits: -10`, or `/users/u1` setting `preferredLanguage: "fr"`.
12. **Global Catch-All Escape**: Any user reads/writes `/unknownCollection/doc1`.

