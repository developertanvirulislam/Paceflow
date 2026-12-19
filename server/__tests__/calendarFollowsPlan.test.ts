import assert from 'node:assert/strict';
import test from 'node:test';
import type { GoogleOAuthAdapter } from '../integrations/google/googleTypes.ts';
import { InMemoryGoogleAuthStore } from '../integrations/google/googleAuthStore.ts';
import { GoogleWorkspaceService } from '../integrations/google/googleService.ts';
import type { DailyTask, GoogleCalendarEvent } from '../../src/types.ts';
import { buildCalendarFollowPlan } from '../../src/utils/calendarConflicts.ts';

const TODAY = '2026-12-19';
const task = (id: string, dayDate: string, scheduledTime: string, extra: Partial<DailyTask> = {}) =>
  ({ id, title: id, dayDate, scheduledTime, estimatedMinutes: 60, status: 'pending', isDone: false, ...extra }) as DailyTask;
const event = (
  id: string,
  taskId: string | undefined,
  dayDate: string,
  startTime: string,
  extra: Partial<GoogleCalendarEvent> = {}
) =>
  ({
    id,
    summary: `[PaceFlow] ${taskId}`,
    dayDate,
    startTime,
    durationMinutes: 60,
    paceflowTaskId: taskId,
    ...extra,
  }) as GoogleCalendarEvent;
const plan = (tasks: DailyTask[], events: GoogleCalendarEvent[]) =>
  buildCalendarFollowPlan({ tasks, events, todayDate: TODAY, ownerId: 'u1' }).map(
    (a) => `${a.action} ${a.eventId ?? a.taskId}`
  );

test('a new plan adds its tasks, moves changed ones and removes what it replaced', () => {
  assert.deepEqual(
    plan(
      [task('new', '2026-12-20', '09:00'), task('moved', '2026-12-21', '10:00'), task('same', '2026-12-21', '12:00')],
      [
        event('e-old', 'old', '2026-12-20', '09:00'),
        event('e-moved', 'moved', '2026-12-20', '10:00'),
        event('e-same', 'same', '2026-12-21', '12:00'),
      ]
    ),
    ['delete e-old', 'create new', 'update e-moved']
  );
});

test('other events, past days and entries of another PaceFlow account are never touched', () => {
  assert.deepEqual(
    plan(
      [],
      [
        event('e-dentist', undefined, '2026-12-20', '09:00'),
        event('e-yesterday', 'gone', '2026-12-18', '09:00'),
        event('e-other', 'theirs', '2026-12-20', '09:00', { paceflowOwnerId: 'u2' }),
      ]
    ),
    []
  );
});

test('done work keeps its entry, cancelled work and doubled entries lose theirs', () => {
  assert.deepEqual(
    plan(
      [
        task('done', TODAY, '08:00', { isDone: true, status: 'done' }),
        task('cancelled', '2026-12-20', '08:00', { status: 'cancelled' }),
        task('twice', '2026-12-20', '10:00'),
      ],
      [
        event('e-done', 'done', TODAY, '07:00'),
        event('e-cancelled', 'cancelled', '2026-12-20', '08:00'),
        event('e-twice-1', 'twice', '2026-12-20', '10:00'),
        event('e-twice-2', 'twice', '2026-12-20', '10:00'),
      ]
    ),
    ['delete e-cancelled', 'delete e-twice-2']
  );
});

test('31 days are added; a task that moved further away takes its entry along', () => {
  assert.deepEqual(
    plan(
      [task('last', '2027-01-18', '09:00'), task('beyond', '2027-01-19', '09:00'), task('far', '2027-02-10', '09:00')],
      [event('e-far', 'far', '2026-12-25', '09:00')]
    ),
    ['create last', 'update e-far']
  );
});

const authUser = { uid: 'u1', email: 'u1@paceflow.test' } as never;
const scopes = [
  'openid',
  'email',
  ...Array.from({ length: 19 }, (_, i) => `https://www.googleapis.com/auth/calendar.extra${i}`),
  'https://www.googleapis.com/auth/calendar',
  'https://www.googleapis.com/auth/tasks',
];

async function connectedService(googleApiFetch: GoogleOAuthAdapter['googleApiFetch']) {
  const store = new InMemoryGoogleAuthStore();
  const service = new GoogleWorkspaceService(store, {
    inspectAccessToken: async () => ({ email: 'u1@paceflow.test', scopes, expiresInSeconds: 3600 }),
    googleApiFetch,
  } as unknown as GoogleOAuthAdapter);
  await service.storeSessionAccessToken(authUser, { accessToken: 'ya29.test' });
  return { store, service };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

test('the saved Google connection lists only the permissions the app uses', async () => {
  const { store } = await connectedService(async () => json({}));
  const expected = ['https://www.googleapis.com/auth/calendar', 'https://www.googleapis.com/auth/tasks'];
  assert.deepEqual((await store.getSecret(authUser))?.scopes, expected);
  assert.deepEqual((await store.getConfig(authUser))?.scopes, expected);
});

test('all pages of calendar events are read, with the owner of PaceFlow entries', async () => {
  const raw = (id: string) => ({
    id,
    start: { dateTime: '2026-12-20T09:00:00+06:00' },
    end: { dateTime: '2026-12-20T10:00:00+06:00' },
    extendedProperties: { private: { paceflowTaskId: id, paceflowOwnerId: 'u1' } },
  });
  const { service } = await connectedService(async (url) =>
    url.includes('pageToken=p2') ? json({ items: [raw('b')] }) : json({ items: [raw('a')], nextPageToken: 'p2' })
  );
  const { events } = await service.listEvents(authUser, { timeMin: 'x', timeMax: 'y' });
  assert.deepEqual(
    events.map((e) => [e.id, e.paceflowOwnerId]),
    [
      ['a', 'u1'],
      ['b', 'u1'],
    ]
  );
});

test('an entry the user already deleted does not stop the rest; other refusals do', async () => {
  const bodies: string[] = [];
  let deleteStatus = 410;
  const { service } = await connectedService(async (_url, _token, init) => {
    if (init?.method === 'DELETE') return json({ error: { message: 'no' } }, deleteStatus);
    bodies.push(String(init?.body));
    return json({ id: 'made' });
  });
  const actions = [
    { action: 'delete' as const, eventId: 'gone' },
    { action: 'create' as const, taskId: 't1', title: 'Read', dayDate: '2026-12-20', startTime: '09:00' },
  ];
  assert.equal((await service.syncCalendarActions(authUser, { actions })).syncedCount, 2);
  assert.deepEqual(JSON.parse(bodies[0]).extendedProperties.private, {
    paceflowOwnerId: 'u1',
    paceflowTaskId: 't1',
  });
  deleteStatus = 403;
  await assert.rejects(service.syncCalendarActions(authUser, { actions }));
  assert.equal(bodies.length, 1);
});
