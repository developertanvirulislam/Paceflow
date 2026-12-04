/**
 * Verification specification for firestore.rules against the "Dirty Dozen" payloads
 * documented in security_spec.md, covering both core PaceFlow entities and Notion
 * integration collections.
 */
export const dirtyDozenCases = [
  { id: 1, name: 'Unauthenticated Read', path: '/users/u1/targets/t1', op: 'get', expected: 'PERMISSION_DENIED' },
  { id: 2, name: 'Cross-User Target Read', path: '/users/u1/targets/t1', op: 'get', authUid: 'u2', expected: 'PERMISSION_DENIED' },
  { id: 3, name: 'Cross-User Outbox List', path: '/users/u1/notionOutbox', op: 'list', authUid: 'u2', expected: 'PERMISSION_DENIED' },
  { id: 4, name: 'Identity Spoofing on Create', path: '/users/u1/notionOutbox/e1', op: 'create', authUid: 'u1', payload: { ownerId: 'u2' }, expected: 'PERMISSION_DENIED' },
  { id: 5, name: 'Shadow Field Injection on Notion Config', path: '/users/u1/integrations/notion', op: 'create', authUid: 'u1', payload: { rawAccessToken: 'ntn_leak' }, expected: 'PERMISSION_DENIED' },
  { id: 6, name: 'ID Poisoning', path: '/users/u1/targets/bad$id!', op: 'create', authUid: 'u1', expected: 'PERMISSION_DENIED' },
  { id: 7, name: 'Unverified Email Write on Secret', path: '/users/u1/notionSecrets/default', op: 'create', authUid: 'u1', emailVerified: false, expected: 'PERMISSION_DENIED' },
  { id: 8, name: 'Timestamp Forgery', path: '/users/u1/tasks/k1', op: 'create', authUid: 'u1', forgedTimestamp: true, expected: 'PERMISSION_DENIED' },
  { id: 9, name: 'Orphaned Task Creation', path: '/users/u1/tasks/k1', op: 'create', authUid: 'u1', payload: { targetId: 'missingTarget' }, expected: 'PERMISSION_DENIED' },
  { id: 10, name: 'Immutable Owner Tampering on Update', path: '/users/u1/notionMappings/m1', op: 'update', authUid: 'u1', payload: { ownerId: 'u2' }, expected: 'PERMISSION_DENIED' },
  { id: 11, name: 'Value Poisoning on priorityOrder Update', path: '/users/u1/tasks/k1', op: 'update', authUid: 'u1', payload: { priorityOrder: -5 }, expected: 'PERMISSION_DENIED' },
  { id: 12, name: 'Global Catch-All Escape', path: '/unknownCollection/doc1', op: 'get', authUid: 'u1', expected: 'PERMISSION_DENIED' },
  { id: 13, name: 'Cross-User Place Alarm Read', path: '/users/u1/placeAlarms/pa1', op: 'get', authUid: 'u2', expected: 'PERMISSION_DENIED' },
  { id: 14, name: 'Place Alarm Coordinate Out of Range', path: '/users/u1/placeAlarms/pa1', op: 'create', authUid: 'u1', payload: { latitude: 120, longitude: 90 }, expected: 'PERMISSION_DENIED' },
  { id: 15, name: 'Place Alarm User Spoofing', path: '/users/u1/placeAlarms/pa1', op: 'create', authUid: 'u1', payload: { userId: 'u2' }, expected: 'PERMISSION_DENIED' },
  { id: 16, name: 'Place Alarm Event Shadow Field Injection (GPS Breadcrumb Blocked)', path: '/users/u1/placeAlarmEvents/ev1', op: 'create', authUid: 'u1', payload: { rawTrail: [{ lat: 23.8, lng: 90.4 }] }, expected: 'PERMISSION_DENIED' },
  { id: 17, name: 'Invalid preferredLanguage Enum on UserProfile Update', path: '/users/u1', op: 'update', authUid: 'u1', payload: { preferredLanguage: 'fr' }, expected: 'PERMISSION_DENIED' },
  { id: 18, name: 'Cross-User ScheduleRevision Delete Blocked', path: '/users/u1/scheduleRevisions/rev1', op: 'delete', authUid: 'u2', expected: 'PERMISSION_DENIED' },
] as const;
