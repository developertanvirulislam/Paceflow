import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import {
  decryptNotionToken,
  encryptNotionToken,
} from '../integrations/notion/notionAuth.ts';
import { InMemoryNotionStore } from '../integrations/notion/notionStore.ts';
import {
  type AuthenticatedFirebaseUser,
  type NotionApiAdapter,
  type NotionDatabaseRef,
  NotionIntegrationError,
  type NotionPageSummary,
} from '../integrations/notion/notionTypes.ts';
import { createNotionRouter } from '../routes/notionRoutes.ts';

interface MockNotionWorld {
  rootPageId: string;
  pages: Map<
    string,
    {
      id: string;
      parentId: string;
      parentType: 'workspace' | 'page_id' | 'data_source_id';
      title: string;
      properties: Record<string, unknown>;
      inTrash: boolean;
      url: string;
      childrenIds: string[];
    }
  >;
  databases: Map<
    string,
    {
      databaseId: string;
      dataSourceId: string;
      parentPageId: string;
      title: string;
      properties: Record<string, unknown>;
      url: string;
      rowIds: string[];
    }
  >;
  failMode: 'none' | '503_once' | '429_once' | 'down';
  failCount: number;
  pageCreates: number;
  pageUpdates: number;
}

function createMockWorld(): MockNotionWorld {
  const rootId = '11111111-1111-1111-1111-111111111111';
  const pages: MockNotionWorld['pages'] = new Map();
  pages.set(rootId, {
    id: rootId,
    parentId: 'workspace',
    parentType: 'workspace',
    title: 'Personal HQ',
    properties: { title: { title: [{ text: { content: 'Personal HQ' } }] } },
    inTrash: false,
    url: `https://notion.so/${rootId.replace(/-/g, '')}`,
    childrenIds: [],
  });
  return {
    rootPageId: rootId,
    pages,
    databases: new Map(),
    failMode: 'none',
    failCount: 0,
    pageCreates: 0,
    pageUpdates: 0,
  };
}

function readTitleFromProps(props: Record<string, unknown>): string {
  for (const val of Object.values(props)) {
    const obj = val as { title?: Array<{ text?: { content?: string } }> };
    if (Array.isArray(obj?.title)) {
      return obj.title.map((t) => t.text?.content || '').join('');
    }
  }
  return 'Untitled';
}

function readRichTextFromProps(props: Record<string, unknown>, key: string): string {
  const obj = props[key] as { rich_text?: Array<{ text?: { content?: string } }> } | undefined;
  if (!obj || !Array.isArray(obj.rich_text)) return '';
  return obj.rich_text.map((r) => r.text?.content || '').join('');
}

function createMockNotionAdapter(world: MockNotionWorld, token: string): NotionApiAdapter {
  let seq = 100;
  const nextUuid = () => {
    seq += 1;
    const hex = String(seq).padStart(12, '0');
    return `aaaaaaaa-bbbb-cccc-dddd-${hex}`;
  };

  const checkTransientFailure = () => {
    if (world.failMode === 'down') {
      throw new NotionIntegrationError({
        message: 'Notion API temporarily unavailable (503)',
        code: 'notion_unavailable',
        statusCode: 503,
        retryable: true,
      });
    }
    if (world.failMode === '503_once' && world.failCount === 0) {
      world.failCount += 1;
      throw new NotionIntegrationError({
        message: 'Transient 503 from Notion',
        code: 'notion_unavailable',
        statusCode: 503,
        retryable: true,
      });
    }
    if (world.failMode === '429_once' && world.failCount === 0) {
      world.failCount += 1;
      throw new NotionIntegrationError({
        message: 'Notion API rate limit exceeded',
        code: 'rate_limit',
        statusCode: 429,
        retryable: true,
        retryAfterMs: 1200,
      });
    }
  };

  const assertValidToken = () => {
    if (token !== 'ntn_valid_test_token_12345' && token !== 'ntn_rotated_test_token_67890') {
      throw new NotionIntegrationError({
        message: 'Notion token is invalid or revoked.',
        code: 'unauthorized',
        statusCode: 401,
        retryable: false,
      });
    }
  };

  return {
    async validateToken() {
      assertValidToken();
      return {
        botId: 'bot_paceflow_test',
        workspaceName: 'Test Growth Workspace',
      };
    },
    async listAccessiblePages(): Promise<NotionPageSummary[]> {
      assertValidToken();
      return Array.from(world.pages.values())
        .filter((p) => !p.inTrash && p.parentType !== 'data_source_id')
        .map((p) => ({
          id: p.id,
          title: p.title,
          url: p.url,
          parentType: p.parentType,
        }));
    },
    async listChildPagesAndDatabases(parentPageId: string) {
      assertValidToken();
      const pages: NotionPageSummary[] = [];
      const databases: Array<{ id: string; title: string; url?: string }> = [];
      for (const p of world.pages.values()) {
        if (!p.inTrash && p.parentId === parentPageId && p.parentType === 'page_id') {
          pages.push({ id: p.id, title: p.title, url: p.url });
        }
      }
      for (const db of world.databases.values()) {
        if (db.parentPageId === parentPageId) {
          databases.push({ id: db.databaseId, title: db.title, url: db.url });
        }
      }
      return { pages, databases };
    },
    async retrievePage(pageId: string) {
      assertValidToken();
      const page = world.pages.get(pageId);
      if (!page) {
        throw new NotionIntegrationError({
          message: `Could not find page ${pageId}`,
          code: 'not_found',
          statusCode: 404,
        });
      }
      return { id: page.id, title: page.title, url: page.url, archived: page.inTrash };
    },
    async createPage(params) {
      assertValidToken();
      const id = nextUuid();
      const title = params.title;
      const page = {
        id,
        parentId: params.parentPageId || world.rootPageId,
        parentType: 'page_id' as const,
        title,
        properties: { title: { title: [{ text: { content: title } }] } },
        inTrash: false,
        url: `https://notion.so/${id.replace(/-/g, '')}`,
        childrenIds: [],
      };
      world.pages.set(id, page);
      return { id, title, url: page.url };
    },
    async retrieveDatabase(databaseId: string): Promise<NotionDatabaseRef> {
      assertValidToken();
      const db = world.databases.get(databaseId);
      if (!db) {
        throw new NotionIntegrationError({
          message: `Database ${databaseId} not found`,
          code: 'not_found',
          statusCode: 404,
        });
      }
      return {
        databaseId: db.databaseId,
        dataSourceId: db.dataSourceId,
        title: db.title,
        url: db.url,
      };
    },
    async createDatabase(params): Promise<NotionDatabaseRef> {
      assertValidToken();
      const databaseId = nextUuid();
      const dataSourceId = nextUuid();
      const url = `https://notion.so/${databaseId.replace(/-/g, '')}`;
      world.databases.set(databaseId, {
        databaseId,
        dataSourceId,
        parentPageId: params.parentPageId,
        title: params.title,
        properties: params.properties,
        url,
        rowIds: [],
      });
      return { databaseId, dataSourceId, title: params.title, url };
    },
    async queryDataSourceByPaceFlowId(params) {
      assertValidToken();
      checkTransientFailure();
      const db = Array.from(world.databases.values()).find(
        (d) => d.dataSourceId === params.dataSourceId
      );
      if (!db) return null;
      for (const rowId of db.rowIds) {
        const p = world.pages.get(rowId);
        if (!p || p.inTrash) continue;
        if (readRichTextFromProps(p.properties, params.propertyName || 'paceflow_id') === params.paceflowId) {
          return { id: p.id, title: p.title, url: p.url };
        }
      }
      return null;
    },
    async queryDataSourceByTitle(params) {
      assertValidToken();
      const db = Array.from(world.databases.values()).find(
        (d) => d.dataSourceId === params.dataSourceId
      );
      if (!db) return null;
      for (const rowId of db.rowIds) {
        const p = world.pages.get(rowId);
        if (!p || p.inTrash) continue;
        if (p.title === params.titleValue) {
          return { id: p.id, title: p.title, url: p.url };
        }
      }
      return null;
    },
    async createDatabaseRow(params) {
      assertValidToken();
      checkTransientFailure();
      world.pageCreates += 1;
      const id = nextUuid();
      const title = readTitleFromProps(params.properties);
      const db = Array.from(world.databases.values()).find(
        (d) => d.dataSourceId === params.dataSourceId
      );
      const page = {
        id,
        parentId: params.dataSourceId,
        parentType: 'data_source_id' as const,
        title,
        properties: structuredClone(params.properties),
        inTrash: false,
        url: `https://notion.so/${id.replace(/-/g, '')}`,
        childrenIds: [],
      };
      world.pages.set(id, page);
      db?.rowIds.push(id);
      return { id, title, url: page.url };
    },
    async updatePage(params) {
      assertValidToken();
      checkTransientFailure();
      world.pageUpdates += 1;
      const existing = world.pages.get(params.pageId);
      if (!existing) {
        throw new NotionIntegrationError({
          message: `Could not find page ${params.pageId}`,
          code: 'not_found',
          statusCode: 404,
        });
      }
      if (params.properties) {
        existing.properties = { ...existing.properties, ...structuredClone(params.properties) };
        existing.title = readTitleFromProps(existing.properties);
      }
      if (params.inTrash !== undefined) {
        existing.inTrash = params.inTrash;
      }
      return { id: existing.id, title: existing.title, url: existing.url };
    },
  };
}

async function startTestApp() {
  const store = new InMemoryNotionStore();
  const worlds = new Map<string, MockNotionWorld>();
  worlds.set('shared', createMockWorld());

  const app = express();
  app.use(express.json());
  app.use(
    '/api/integrations/notion',
    createNotionRouter({
      store,
      clientFactory: (token) => createMockNotionAdapter(worlds.get('shared')!, token),
      tokenVerifier: async (idToken): Promise<AuthenticatedFirebaseUser> => {
        if (idToken === 'token-user-a') {
          return { uid: 'userA', email: 'a@example.com', emailVerified: true, idToken };
        }
        if (idToken === 'token-user-b') {
          return { uid: 'userB', email: 'b@example.com', emailVerified: true, idToken };
        }
        throw new NotionIntegrationError({
          message: 'Invalid token',
          code: 'unauthorized',
          statusCode: 401,
        });
      },
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  assert(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}/api/integrations/notion`;

  return {
    baseUrl,
    store,
    world: worlds.get('shared')!,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function apiReq(
  baseUrl: string,
  pathSuffix: string,
  opts: { method?: string; token?: string; body?: unknown }
) {
  const res = await fetch(`${baseUrl}${pathSuffix}`, {
    method: opts.method || 'GET',
    headers: {
      'Content-Type': 'application/json',
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

test('Notion Integration: Auth, User Isolation, Encryption, One-Way Sync, Outbox Retries & Reconnect', async () => {
  const env = await startTestApp();
  const keyHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const prevKey = process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  process.env.NOTION_TOKEN_ENCRYPTION_KEY = keyHex;

  try {
    // 1. Authentication required on protected Notion endpoints
    const noAuth = await apiReq(env.baseUrl, '/status', {});
    assert.equal(noAuth.status, 401);
    const badAuth = await apiReq(env.baseUrl, '/status', { token: 'invalid-jwt' });
    assert.equal(badAuth.status, 401);

    // 3. Encryption and decryption of Notion token (AES-256-GCM)
    const encrypted = encryptNotionToken('ntn_secret_roundtrip_abc', keyHex);
    assert.notEqual(encrypted.encryptedToken, 'ntn_secret_roundtrip_abc');
    assert.equal(decryptNotionToken(encrypted, keyHex), 'ntn_secret_roundtrip_abc');
    assert.throws(() =>
      decryptNotionToken({ ...encrypted, authTag: Buffer.from('badtag0000000000').toString('base64') }, keyHex)
    );

    // 4. Invalid Notion token connection rejected cleanly without saving credentials
    const badConnect = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_revoked_invalid_token' },
    });
    assert.equal(badConnect.status, 401);

    // Seed User A and User B entities in PaceFlow store
    env.store.seedUserEntity('userA', {
      targets: [
        {
          id: 'tgt_a_1',
          ownerId: 'userA',
          monthKey: '2026-11',
          title: 'Launch Fabricode Autumn Capsule',
          category: 'business',
          unitLabel: 'pieces',
          totalUnits: 10,
          completedUnits: 4,
          priority: 'high',
          paused: false,
          notes: 'Focus on fabric sourcing',
        },
      ],
      tasks: [
        {
          id: 'tsk_a_1',
          ownerId: 'userA',
          targetId: 'tgt_a_1',
          monthKey: '2026-11',
          dayDate: '2026-11-17',
          title: 'Finalize Fabricode Supplier Sheet',
          category: 'business',
          plannedUnits: 2,
          completedUnits: 0,
          unitLabel: 'pieces',
          estimatedMinutes: 45,
          timeBlock: 'morning',
          scheduledTime: '09:00',
          isDone: false,
          aiRationale: 'Unblocks production schedule',
        },
      ],
      logs: [
        {
          id: 'log_a_1',
          ownerId: 'userA',
          dayDate: '2026-11-17',
          energyLevel: 'high',
          availableMinutes: 240,
          situationNote: 'Deep work morning available',
          strategySummary: 'Prioritize Fabricode supplier sheet first.',
          weeklyPacingNote: 'Stay at 2 pieces/day',
          entryType: 'ai_plan',
        },
        {
          id: 'jrn_a_1',
          ownerId: 'userA',
          dayDate: '2026-11-17',
          energyLevel: 'balanced',
          availableMinutes: 180,
          situationNote: 'Supplier confirmed sample delivery',
          strategySummary: 'Daily progress reflection logged.',
          weeklyPacingNote: '',
          entryType: 'journal',
          journalNote: 'Supplier confirmed sample delivery for Friday.',
          tags: ['fabricode', 'sourcing'],
        },
      ],
    });

    env.store.seedUserEntity('userB', {
      targets: [
        {
          id: 'tgt_b_1',
          ownerId: 'userB',
          monthKey: '2026-11',
          title: 'User B Private Goal',
          category: 'reading',
          unitLabel: 'pages',
          totalUnits: 100,
          completedUnits: 10,
          priority: 'medium',
          paused: false,
          notes: '',
        },
      ],
    });

    // Connect User A validly
    const connectA = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        notionToken: 'ntn_valid_test_token_12345',
        // Attempting to spoof uid in body must be completely ignored
        uid: 'userB',
        userId: 'userB',
      },
    });
    assert.equal(connectA.status, 200);
    const statusA = connectA.json.status as Record<string, unknown>;
    assert.equal(statusA.connected, true);
    assert.equal(statusA.parentPageTitle, 'My Growth OS');
    // Encrypted or raw token must NEVER leak in API status response
    const serializedStatus = JSON.stringify(statusA);
    assert.equal(serializedStatus.includes('ntn_valid_test_token_12345'), false);
    assert.equal(serializedStatus.includes('encryptedToken'), false);

    // Check all 8 databases provisioned + Milestones empty + Fabricode & Tara separate pages
    const databases = statusA.databases as Record<string, { databaseId: string; dataSourceId: string }>;
    for (const key of [
      'goals',
      'tasks',
      'milestones',
      'knowledgeBase',
      'businessProjects',
      'weeklyReviews',
      'monthlyReviews',
      'planningHistory',
    ]) {
      assert.ok(databases[key]?.databaseId, `Missing database ${key}`);
    }
    const milestonesDb = env.world.databases.get(databases.milestones.databaseId)!;
    assert.equal(milestonesDb.rowIds.length, 0, 'Milestones must never invent synthetic rows from MonthlyTargets');

    const bizPages = statusA.businessPages as { fabricode?: { pageId: string }; tara?: { pageId: string } };
    assert.ok(bizPages.fabricode?.pageId);
    assert.ok(bizPages.tara?.pageId);
    assert.notEqual(bizPages.fabricode!.pageId, bizPages.tara!.pageId);

    // 2. User isolation: User B remains disconnected and sees zero User A data
    const statusB = await apiReq(env.baseUrl, '/status', { token: 'token-user-b' });
    assert.equal(statusB.status, 200);
    assert.equal((statusB.json.status as Record<string, unknown>).connected, false);
    assert.equal((statusB.json.status as Record<string, unknown>).workspaceName, '');

    // 5, 6, 7. Full Sync: Goal created, Task created with Goal relation link, Planning History both types synced
    const sync1 = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: { mode: 'full' },
    });
    assert.equal(sync1.status, 200);
    assert.equal(sync1.json.syncedCount, 4); // 1 goal + 1 task + 2 logs (ai_plan & journal)
    assert.equal(sync1.json.failedCount, 0);

    const authUserA: AuthenticatedFirebaseUser = {
      uid: 'userA',
      emailVerified: true,
      idToken: 'token-user-a',
    };
    const goalMapping = await env.store.getMapping(authUserA, 'goal', 'tgt_a_1');
    const taskMapping = await env.store.getMapping(authUserA, 'task', 'tsk_a_1');
    assert.ok(goalMapping?.notionPageId);
    assert.ok(taskMapping?.notionPageId);

    const notionGoalPage = env.world.pages.get(goalMapping.notionPageId)!;
    const notionTaskPage = env.world.pages.get(taskMapping.notionPageId)!;
    assert.equal(notionGoalPage.title, 'Launch Fabricode Autumn Capsule');
    assert.equal(readRichTextFromProps(notionGoalPage.properties, 'paceflow_id'), 'tgt_a_1');
    assert.deepEqual(notionGoalPage.properties['entity_type'], { select: { name: 'goal' } });
    assert.deepEqual(notionGoalPage.properties['sync_status'], { select: { name: 'synced' } });
    assert.ok((notionGoalPage.properties['last_synced_at'] as { date?: { start?: string } })?.date?.start);

    assert.equal(readRichTextFromProps(notionTaskPage.properties, 'paceflow_id'), 'tsk_a_1');
    assert.deepEqual(notionTaskPage.properties['entity_type'], { select: { name: 'task' } });
    assert.deepEqual(notionTaskPage.properties['sync_status'], { select: { name: 'synced' } });
    assert.deepEqual(notionTaskPage.properties['Goal'], {
      relation: [{ id: goalMapping.notionPageId }],
    });
    assert.equal(
      ((notionGoalPage.properties['Progress %'] as { number: number }).number),
      0.4
    );

    // 8. Duplicate prevention after repeated full resyncs & updates
    const countBeforeRepeat = env.world.pages.size;
    // Update Goal and Task in PaceFlow
    env.store.seedUserEntity('userA', {
      targets: [
        {
          id: 'tgt_a_1',
          ownerId: 'userA',
          monthKey: '2026-11',
          title: 'Launch Fabricode Autumn Capsule',
          category: 'business',
          unitLabel: 'pieces',
          totalUnits: 10,
          completedUnits: 6,
          priority: 'high',
          paused: false,
          notes: 'Updated notes',
        },
      ],
    });
    const sync2 = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: { mode: 'full' },
    });
    assert.equal(sync2.status, 200);
    assert.equal(env.world.pages.size, countBeforeRepeat, 'No duplicate Notion pages created on resync');
    assert.equal(
      ((env.world.pages.get(goalMapping.notionPageId)!.properties['Progress %'] as { number: number }).number),
      0.6
    );

    // 12. One-way sync enforcement: Manual Notion-side mutation does not affect PaceFlow and gets overwritten on next sync
    (notionGoalPage.properties['Name'] as { title: Array<{ text: { content: string } }> }).title = [
      { text: { content: 'Tampered Title In Notion' } },
    ];
    notionGoalPage.title = 'Tampered Title In Notion';
    const paceflowTargetBefore = await env.store.getTarget(authUserA, 'tgt_a_1');
    assert.equal(paceflowTargetBefore?.title, 'Launch Fabricode Autumn Capsule');

    await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        mode: 'incremental',
        events: [{ entityType: 'goal', entityId: 'tgt_a_1', action: 'upsert' }],
      },
    });
    assert.equal(
      env.world.pages.get(goalMapping.notionPageId)!.title,
      'Launch Fabricode Autumn Capsule'
    );

    // 9. Outbox retry after temporary Notion 503 failure
    env.world.failMode = '503_once';
    env.world.failCount = 0;
    const syncFail = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        mode: 'incremental',
        events: [{ entityType: 'task', entityId: 'tsk_a_1', action: 'upsert' }],
      },
    });
    assert.equal(syncFail.status, 200);
    assert.equal(syncFail.json.failedCount, 1);
    const outboxAfter503 = await env.store.listOutboxEvents(authUserA);
    assert.equal(
      outboxAfter503.some((e) => e.entityId === 'tsk_a_1' && e.status === 'retrying'),
      true
    );

    env.world.failMode = 'none';
    const retryRes = await apiReq(env.baseUrl, '/retry', {
      method: 'POST',
      token: 'token-user-a',
      body: {},
    });
    assert.equal(retryRes.status, 200);
    assert.equal(retryRes.json.syncedCount, 1);
    assert.equal(retryRes.json.failedCount, 0);

    // 10. Rate-limit (HTTP 429) Retry-After handling
    env.world.failMode = '429_once';
    env.world.failCount = 0;
    const rateLimitedRes = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        mode: 'incremental',
        events: [{ entityType: 'goal', entityId: 'tgt_a_1', action: 'upsert' }],
      },
    });
    assert.equal(rateLimitedRes.status, 200);
    assert.equal(rateLimitedRes.json.failedCount, 1);
    const outboxAfter429 = await env.store.listOutboxEvents(authUserA);
    const retrying429 = outboxAfter429.find(
      (e) => e.entityId === 'tgt_a_1' && e.status === 'retrying'
    );
    assert.ok(retrying429?.nextRetryAt);

    // 11. Notion unavailable does not block PaceFlow or throw unhandled HTTP 500 on outbox sync attempt
    env.world.failMode = 'down';
    const downRes = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        mode: 'incremental',
        events: [{ entityType: 'task', entityId: 'tsk_a_1', action: 'upsert' }],
      },
    });
    assert.equal(downRes.status, 200);
    assert.equal(downRes.json.failedCount, 1);
    env.world.failMode = 'none';

    // 13. Disconnect and reconnect behavior preserves Fabricode, Tara, & Knowledge Base without duplicates
    const kbDbIdBefore = databases.knowledgeBase.databaseId;
    const fabricodeIdBefore = bizPages.fabricode!.pageId;
    const taraIdBefore = bizPages.tara!.pageId;

    const discRes = await apiReq(env.baseUrl, '/disconnect', {
      method: 'POST',
      token: 'token-user-a',
      body: {},
    });
    assert.equal(discRes.status, 200);
    assert.equal((discRes.json.status as Record<string, unknown>).connected, false);
    assert.equal(await env.store.getSecret(authUserA), null);
    assert.ok(env.world.pages.get(fabricodeIdBefore));
    assert.ok(env.world.pages.get(taraIdBefore));

    const reconnectRes = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_rotated_test_token_67890' },
    });
    assert.equal(reconnectRes.status, 200);
    const reconStatus = reconnectRes.json.status as Record<string, unknown>;
    const reconDbs = reconStatus.databases as Record<string, { databaseId: string }>;
    const reconBiz = reconStatus.businessPages as { fabricode?: { pageId: string }; tara?: { pageId: string } };
    assert.equal(reconDbs.knowledgeBase.databaseId, kbDbIdBefore);
    assert.equal(reconBiz.fabricode?.pageId, fabricodeIdBefore);
    assert.equal(reconBiz.tara?.pageId, taraIdBefore);

    // 13b. Deleting a PaceFlow record must NOT delete or trash the mirrored Notion page
    const archiveRes = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        mode: 'incremental',
        events: [{ entityType: 'task', entityId: 'tsk_a_1', action: 'archive' }],
      },
    });
    assert.equal(archiveRes.status, 200);
    const preservedTaskPage = env.world.pages.get(taskMapping.notionPageId)!;
    assert.equal(preservedTaskPage.inTrash, false, 'Notion page must NOT be trashed/deleted automatically');
    assert.deepEqual(preservedTaskPage.properties['sync_status'], {
      select: { name: 'source_deleted' },
    });

    // 14. Firestore rules and security test spec presence verification
    const rulesContent = fs.readFileSync(path.resolve('firestore.rules'), 'utf8');
    assert.equal(rulesContent.includes('notionSecrets'), true);
    assert.equal(rulesContent.includes('notionOutbox'), true);
    assert.equal(rulesContent.includes('notionMappings'), true);
    assert.equal(rulesContent.includes('notionSyncHistory'), true);
    assert.equal(fs.existsSync(path.resolve('firestore.rules.test.ts')), true);
  } finally {
    if (prevKey === undefined) delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
    else process.env.NOTION_TOKEN_ENCRYPTION_KEY = prevKey;
    await env.close();
  }
});

test('Sync History Endpoint: Success, Failed, Pending, Filtering, Pagination, Isolation & Single-Event Retry', async () => {
  const env = await startTestApp();
  const keyHex = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
  const prevKey = process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  process.env.NOTION_TOKEN_ENCRYPTION_KEY = keyHex;

  try {
    const authUserA: AuthenticatedFirebaseUser = {
      uid: 'userA',
      emailVerified: true,
      idToken: 'token-user-a',
    };

    env.store.seedUserEntity('userA', {
      targets: [
        {
          id: 'goal_1',
          ownerId: 'userA',
          monthKey: '2026-11',
          title: 'Ship PaceFlow Sync History',
          category: 'business',
          unitLabel: 'milestones',
          totalUnits: 5,
          completedUnits: 2,
          priority: 'high',
          paused: false,
          notes: '',
        },
      ],
      tasks: [
        {
          id: 'task_1',
          ownerId: 'userA',
          targetId: 'goal_1',
          monthKey: '2026-11',
          dayDate: '2026-11-17',
          title: 'Verify Failed Task Retry',
          category: 'business',
          plannedUnits: 1,
          completedUnits: 0,
          unitLabel: 'check',
          estimatedMinutes: 30,
          timeBlock: 'morning',
          isDone: false,
          aiRationale: 'Ensure reliable recovery',
        },
      ],
      logs: [
        {
          id: 'log_1',
          ownerId: 'userA',
          dayDate: '2026-11-17',
          energyLevel: 'high',
          availableMinutes: 180,
          situationNote: 'Focused sprint',
          strategySummary: 'Complete Notion audit before lunch.',
          weeklyPacingNote: '',
          entryType: 'ai_plan',
        },
      ],
    });

    await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_valid_test_token_12345' },
    });

    // 1. Successful event confirmed by Notion
    const okSync = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        mode: 'incremental',
        events: [{ entityType: 'goal', entityId: 'goal_1', action: 'upsert' }],
      },
    });
    assert.equal(okSync.status, 200);
    assert.equal(okSync.json.syncedCount, 1);

    // 2. Failed event (simulate Notion outage across 5 attempts or permanent error)
    await env.store.upsertOutboxEvent(authUserA, {
      id: 'evt_task_task_1_failed',
      entityType: 'task',
      entityId: 'task_1',
      action: 'upsert',
      payloadVersion: 1,
      idempotencyKey: 'task:task_1:upsert:v1',
      status: 'failed',
      attempts: 5,
      lastError: 'Notion API temporarily unavailable (503) with Bearer ntn_valid_test_token_12345',
    });

    // 3. Pending event queued in outbox (0 attempts yet)
    await env.store.upsertOutboxEvent(authUserA, {
      id: 'evt_log_log_1_pending',
      entityType: 'situationLog',
      entityId: 'log_1',
      action: 'upsert',
      payloadVersion: 1,
      idempotencyKey: 'situationLog:log_1:upsert:v1',
      status: 'pending',
      attempts: 0,
    });

    // 4. Fetch all events via /sync-history
    const histAll = await apiReq(env.baseUrl, '/sync-history?limit=10', {
      token: 'token-user-a',
    });
    assert.equal(histAll.status, 200);
    const serialized = JSON.stringify(histAll.json);
    assert.equal(serialized.includes('ntn_valid_test_token_12345'), false, 'Credentials must never leak');

    const summary = histAll.json.summary as Record<string, number>;
    assert.equal(summary.totalEvents, 3);
    assert.equal(summary.confirmedSuccessCount, 1);
    assert.equal(summary.confirmedRecordsCount, 1);
    assert.equal(summary.totalAttempts, 6); // 1 from goal_1 + 5 from task_1 + 0 from log_1
    assert.equal(summary.failedCount, 1);
    assert.equal(summary.pendingCount, 1);

    const events = histAll.json.events as Array<Record<string, unknown>>;
    assert.equal(events.length, 3);

    const goalEvt = events.find((e) => e.entityId === 'goal_1')!;
    assert.equal(goalEvt.entityTypeLabel, 'Goal');
    assert.equal(goalEvt.entityName, 'Ship PaceFlow Sync History');
    assert.equal(goalEvt.status, 'success');
    assert.equal(goalEvt.notionConfirmed, true);
    assert.equal(goalEvt.retryEligible, false);

    const failedTaskEvt = events.find((e) => e.entityId === 'task_1')!;
    assert.equal(failedTaskEvt.entityTypeLabel, 'Task');
    assert.equal(failedTaskEvt.entityName, 'Verify Failed Task Retry');
    assert.equal(failedTaskEvt.status, 'failed');
    assert.equal(failedTaskEvt.notionConfirmed, false);
    assert.equal(failedTaskEvt.retryEligible, true);
    assert.equal(String(failedTaskEvt.errorMessage).includes('ntn_valid_test_token'), false);
    assert.equal(String(failedTaskEvt.errorMessage).includes('503'), true);

    const pendingLogEvt = events.find((e) => e.entityId === 'log_1')!;
    assert.equal(pendingLogEvt.entityTypeLabel, 'Planning History');
    assert.equal(String(pendingLogEvt.entityName).startsWith('AI Plan · 2026-11-17'), true);
    assert.equal(pendingLogEvt.status, 'pending');
    assert.equal(pendingLogEvt.notionConfirmed, false);
    assert.equal(pendingLogEvt.retryEligible, false);

    // 5. Filter by status & entityType + pagination
    const failedOnly = await apiReq(env.baseUrl, '/sync-history?status=failed&entityType=task', {
      token: 'token-user-a',
    });
    assert.equal(failedOnly.status, 200);
    assert.equal((failedOnly.json.events as unknown[]).length, 1);

    const page1 = await apiReq(env.baseUrl, '/sync-history?page=1&limit=2', {
      token: 'token-user-a',
    });
    assert.equal((page1.json.events as unknown[]).length, 2);
    assert.equal((page1.json.pagination as Record<string, unknown>).totalPages, 2);
    assert.equal((page1.json.pagination as Record<string, unknown>).hasNextPage, true);

    const page2 = await apiReq(env.baseUrl, '/sync-history?page=2&limit=2', {
      token: 'token-user-a',
    });
    assert.equal((page2.json.events as unknown[]).length, 1);
    assert.equal((page2.json.pagination as Record<string, unknown>).hasPrevPage, true);

    // 6. User B isolation: sees 0 events and cannot retry User A's event
    const histB = await apiReq(env.baseUrl, '/sync-history', { token: 'token-user-b' });
    assert.equal(histB.status, 200);
    assert.equal((histB.json.events as unknown[]).length, 0);

    await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-b',
      body: { notionToken: 'ntn_valid_test_token_12345' },
    });
    const crossRetry = await apiReq(env.baseUrl, '/retry', {
      method: 'POST',
      token: 'token-user-b',
      body: { eventId: 'evt_task_task_1_failed' },
    });
    assert.equal(crossRetry.status, 404);

    // 7. Single-event retry succeeds in-place without duplicating outbox records
    const outboxCountBefore = (await env.store.listOutboxEvents(authUserA)).length;
    const retryOne = await apiReq(env.baseUrl, '/retry', {
      method: 'POST',
      token: 'token-user-a',
      body: { eventId: 'evt_task_task_1_failed' },
    });
    assert.equal(retryOne.status, 200);
    assert.equal(retryOne.json.syncedCount, 1);
    assert.equal(retryOne.json.retriedEventId, 'evt_task_task_1_failed');
    assert.equal(retryOne.json.retriedEventStatus, 'synced');

    const outboxCountAfter = (await env.store.listOutboxEvents(authUserA)).length;
    assert.equal(outboxCountAfter, outboxCountBefore, 'Retry must reuse existing outbox event without creating duplicates');

    const histAfterRetry = await apiReq(env.baseUrl, '/sync-history', { token: 'token-user-a' });
    const postSummary = histAfterRetry.json.summary as Record<string, number>;
    assert.equal(postSummary.confirmedSuccessCount, 2);
    assert.equal(postSummary.failedCount, 0);
    assert.equal(postSummary.pendingCount, 1); // log_1 still pending (not touched by single-event retry)
  } finally {
    if (prevKey === undefined) delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
    else process.env.NOTION_TOKEN_ENCRYPTION_KEY = prevKey;
    await env.close();
  }
});

test('Notion Connection Validation: Missing/undefined fields, NOTION_ENCRYPTION_KEY alias, optional DB IDs, env inspection & 401/403 errors', async () => {
  const { OfficialNotionClientAdapter } = await import('../integrations/notion/notionClient.ts');
  const { inspectNotionEnvConfig } = await import('../integrations/notion/notionValidation.ts');

  const env = await startTestApp();
  const keyHex = '11223344556677889900aabbccddeeff11223344556677889900aabbccddeeff';
  const prevTokenKey = process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  const prevAliasKey = process.env.NOTION_ENCRYPTION_KEY;
  const prevNodeEnv = process.env.NODE_ENV;
  const prevParentEnv = process.env.NOTION_PARENT_PAGE_ID;
  const prevGoalsDbEnv = process.env.NOTION_GOALS_DB_ID;

  delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  process.env.NOTION_ENCRYPTION_KEY = keyHex;

  try {
    // 1. NOTION_ENCRYPTION_KEY alias works identically for AES-256-GCM encryption/decryption
    const encAlias = encryptNotionToken('ntn_alias_roundtrip_1234');
    assert.equal(decryptNotionToken(encAlias), 'ntn_alias_roundtrip_1234');

    // 2. Production mode without encryption key throws NOTION_CONFIGURATION_MISSING with missingFields
    delete process.env.NOTION_ENCRYPTION_KEY;
    process.env.NODE_ENV = 'production';
    assert.throws(
      () => encryptNotionToken('ntn_valid_test_token_12345'),
      (err: unknown) =>
        err instanceof NotionIntegrationError &&
        err.code === 'NOTION_CONFIGURATION_MISSING' &&
        Array.isArray(err.missingFields) &&
        err.missingFields.includes('NOTION_ENCRYPTION_KEY')
    );
    process.env.NODE_ENV = prevNodeEnv;
    process.env.NOTION_ENCRYPTION_KEY = keyHex;

    // 3. OfficialNotionClientAdapter guards undefined/empty token cleanly without raw SDK error
    assert.throws(
      () => new OfficialNotionClientAdapter(undefined as unknown as string),
      (err: unknown) =>
        err instanceof NotionIntegrationError &&
        err.code === 'NOTION_VALIDATION_ERROR' &&
        err.missingFields?.includes('notionToken')
    );

    // 4. Empty body or mismatched key ({ token }) returns structured 400 NOTION_VALIDATION_ERROR (never "expected string, received undefined")
    const emptyConnect = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: {},
    });
    assert.equal(emptyConnect.status, 400);
    assert.equal(emptyConnect.json.success, false);
    assert.equal(emptyConnect.json.code, 'NOTION_VALIDATION_ERROR');
    assert.deepEqual(emptyConnect.json.missingFields, ['notionToken']);
    assert.equal(String(emptyConnect.json.error).includes('expected string, received undefined'), false);

    const wrongKeyConnect = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { token: 'ntn_valid_test_token_12345', parentPageId: '' },
    });
    assert.equal(wrongKeyConnect.status, 400);
    assert.equal(wrongKeyConnect.json.code, 'NOTION_VALIDATION_ERROR');
    assert.deepEqual(wrongKeyConnect.json.missingFields, ['notionToken']);

    // 5. Invalid parentPageId UUID format returns NOTION_VALIDATION_ERROR, while blank optional parentPageId auto-provisions
    const badParentConnect = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_valid_test_token_12345', parentPageId: 'not-a-uuid' },
    });
    assert.equal(badParentConnect.status, 400);
    assert.equal(badParentConnect.json.code, 'NOTION_VALIDATION_ERROR');

    // Blank optional parentPageId & omitted optional databaseIds succeed when autoProvision is true
    const blankOptionalConnect = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        notionToken: 'ntn_valid_test_token_12345',
        parentPageId: '',
        databaseIds: { goalsDbId: '', tasksDbId: undefined },
      },
    });
    assert.equal(blankOptionalConnect.status, 200);
    assert.equal(blankOptionalConnect.json.success, true);

    // Invalid optional database ID fails cleanly
    const badOptionalDb = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: {
        notionToken: 'ntn_valid_test_token_12345',
        databaseIds: { goalsDbId: 'bad-uuid-format' },
      },
    });
    assert.equal(badOptionalDb.status, 400);
    assert.equal(badOptionalDb.json.code, 'NOTION_VALIDATION_ERROR');

    // 6. autoProvision: false with zero accessible pages & missing parentPageId reports missingFields: ['parentPageId']
    const savedPages = Array.from(env.world.pages.entries());
    env.world.pages.clear();
    const noPagesRes = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-b',
      body: {
        notionToken: 'ntn_valid_test_token_12345',
        autoProvision: false,
      },
    });
    assert.equal(noPagesRes.status, 400);
    assert.equal(noPagesRes.json.code, 'NOTION_VALIDATION_ERROR');
    assert.deepEqual(noPagesRes.json.missingFields, ['parentPageId']);
    for (const [k, v] of savedPages) env.world.pages.set(k, v);

    // 7. inspectNotionEnvConfig does not require optional DB IDs, but flags malformed UUID env vars
    delete process.env.NOTION_PARENT_PAGE_ID;
    delete process.env.NOTION_GOALS_DB_ID;
    const cleanEnvCfg = inspectNotionEnvConfig();
    assert.equal(cleanEnvCfg.invalidEnvFields.length, 0);
    assert.equal(cleanEnvCfg.encryptionKeyConfigured, true);

    process.env.NOTION_GOALS_DB_ID = 'malformed-db-id';
    const badEnvCfg = inspectNotionEnvConfig();
    assert.equal(badEnvCfg.invalidEnvFields.length, 1);
    assert.equal(badEnvCfg.invalidEnvFields[0].field, 'NOTION_GOALS_DB_ID');

    const badEnvConnect = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_valid_test_token_12345' },
    });
    assert.equal(badEnvConnect.status, 400);
    assert.equal(badEnvConnect.json.code, 'NOTION_CONFIGURATION_MISSING');
    assert.deepEqual(badEnvConnect.json.missingFields, ['NOTION_GOALS_DB_ID']);
    delete process.env.NOTION_GOALS_DB_ID;

    // 8. Notion 401 unauthorized and 403 forbidden error handling
    const unauthorizedRes = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_wrong_or_revoked_token' },
    });
    assert.equal(unauthorizedRes.status, 401);
    assert.equal(unauthorizedRes.json.code, 'unauthorized');

    const { classifyNotionError, withNotionRetry } = await import(
      '../integrations/notion/notionRetry.ts'
    );
    const classified403 = classifyNotionError({ status: 403, message: 'Restricted resource' });
    assert.equal(classified403.statusCode, 403);
    assert.equal(classified403.retryable, false);
    await assert.rejects(
      () => withNotionRetry(async () => { throw { status: 403, message: 'Restricted resource' }; }),
      (err: unknown) =>
        Boolean(err && typeof err === 'object' && (err as { statusCode?: number; code?: string }).statusCode === 403 && (err as { code?: string }).code === 'forbidden')
    );
  } finally {
    if (prevTokenKey === undefined) delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
    else process.env.NOTION_TOKEN_ENCRYPTION_KEY = prevTokenKey;
    if (prevAliasKey === undefined) delete process.env.NOTION_ENCRYPTION_KEY;
    else process.env.NOTION_ENCRYPTION_KEY = prevAliasKey;
    if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevNodeEnv;
    if (prevParentEnv === undefined) delete process.env.NOTION_PARENT_PAGE_ID;
    else process.env.NOTION_PARENT_PAGE_ID = prevParentEnv;
    if (prevGoalsDbEnv === undefined) delete process.env.NOTION_GOALS_DB_ID;
    else process.env.NOTION_GOALS_DB_ID = prevGoalsDbEnv;
    await env.close();
  }
});

test('Notion manual sync diagnostics: created/updated counts, empty state notes, and >200 outbox events', async () => {
  const prevKey = process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  process.env.NOTION_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const env = await startTestApp();

  try {
    // 1. Connect user A with empty workspace
    const connectRes = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_valid_test_token_12345', autoProvision: true },
    });
    assert.equal(connectRes.status, 200);

    // 2. Full manual sync with 0 entities returns clear diagnostic note & syncRunId
    const emptySync = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: { mode: 'full' },
    });
    assert.equal(emptySync.status, 200);
    assert.ok(typeof emptySync.json.syncRunId === 'string' && emptySync.json.syncRunId.startsWith('run_'));
    assert.equal(emptySync.json.mode, 'full');
    assert.equal(emptySync.json.createdCount, 0);
    assert.equal(emptySync.json.updatedCount, 0);
    assert.equal(typeof emptySync.json.note, 'string');
    assert.match(String(emptySync.json.note), /No PaceFlow goals/i);

    // 3. Seed >200 historical synced outbox events, then add real target + task and run full sync
    const authUserA: AuthenticatedFirebaseUser = {
      uid: 'userA',
      email: 'a@example.com',
      emailVerified: true,
      idToken: 'token-user-a',
    };
    for (let i = 0; i < 205; i++) {
      await env.store.upsertOutboxEvent(authUserA, {
        id: `evt_task_hist_${i}_v1`,
        entityType: 'task',
        entityId: `hist_${i}`,
        action: 'upsert',
        payloadVersion: 1,
        idempotencyKey: `task:hist_${i}:upsert:v1`,
        status: 'synced',
        attempts: 1,
        syncedAt: new Date(Date.now() - 100000).toISOString(),
      });
    }

    env.store.seedUserEntity('userA', {
      targets: [
        {
          id: 'goal_diag_1',
          ownerId: 'userA',
          monthKey: '2026-11',
          title: 'Audit Notion Sync Pipeline',
          category: 'business',
          unitLabel: 'milestones',
          totalUnits: 4,
          completedUnits: 1,
          priority: 'high',
          paused: false,
          notes: 'Diagnostics test target',
        },
      ],
      tasks: [
        {
          id: 'task_diag_1',
          ownerId: 'userA',
          targetId: 'goal_diag_1',
          monthKey: '2026-11',
          dayDate: '2026-11-21',
          title: 'Verify manual sync run summary',
          category: 'business',
          plannedUnits: 1,
          completedUnits: 0,
          unitLabel: 'step',
          estimatedMinutes: 45,
          timeBlock: 'morning',
          scheduledTime: '09:00',
          isDone: false,
          aiRationale: 'High priority diagnostic check',
        },
      ],
    });

    const firstFullSync = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: { mode: 'full' },
    });
    assert.equal(firstFullSync.status, 200);
    assert.equal(firstFullSync.json.syncedCount, 2);
    assert.equal(firstFullSync.json.createdCount, 2);
    assert.equal(firstFullSync.json.updatedCount, 0);
    assert.deepEqual(firstFullSync.json.discoveredCounts, {
      goals: 1,
      tasks: 1,
      situationLogs: 0,
    });

    // 4. Subsequent full sync updates the existing mapped Notion rows rather than duplicating
    const secondFullSync = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: { mode: 'full' },
    });
    assert.equal(secondFullSync.status, 200);
    assert.equal(secondFullSync.json.syncedCount, 2);
    assert.equal(secondFullSync.json.createdCount, 0);
    assert.equal(secondFullSync.json.updatedCount, 2);
  } finally {
    if (prevKey === undefined) delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
    else process.env.NOTION_TOKEN_ENCRYPTION_KEY = prevKey;
    await env.close();
  }
});

test('Notion failure recovery & schema reconciliation: corrupted key never leaves syncing stuck and critical priority + custom title column map cleanly', async () => {
  const { buildGoalsDatabaseSchema, remapTitlePropertyName, mapMonthlyTargetToNotionProperties } =
    await import('../integrations/notion/notionMapper.ts');
  const goalsSchema = buildGoalsDatabaseSchema();
  const priorityOptions = (
    goalsSchema.Priority as { select: { options: Array<{ name: string }> } }
  ).select.options.map((o) => o.name);
  assert.equal(priorityOptions.includes('critical'), true);

  const remapped = remapTitlePropertyName(
    mapMonthlyTargetToNotionProperties(
      {
        id: 'goal_crit_1',
        ownerId: 'userA',
        monthKey: '2026-11',
        title: 'Critical Launch Prep',
        category: 'business',
        unitLabel: 'tasks',
        totalUnits: 3,
        completedUnits: 1,
        priority: 'critical',
        paused: false,
        notes: 'Urgent',
      },
      new Date().toISOString()
    ),
    'Goal Title'
  );
  assert.equal('Name' in remapped, false);
  assert.ok('Goal Title' in remapped);

  const prevKey = process.env.NOTION_TOKEN_ENCRYPTION_KEY;
  process.env.NOTION_TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  const env = await startTestApp();

  try {
    const connectRes = await apiReq(env.baseUrl, '/connect', {
      method: 'POST',
      token: 'token-user-a',
      body: { notionToken: 'ntn_valid_test_token_12345', autoProvision: true },
    });
    assert.equal(connectRes.status, 200);

    // Rotate key unexpectedly (simulating missing/rotated NOTION_TOKEN_ENCRYPTION_KEY across environments)
    process.env.NOTION_TOKEN_ENCRYPTION_KEY = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';

    const statusBeforeSync = await apiReq(env.baseUrl, '/status', { token: 'token-user-a' });
    assert.equal(statusBeforeSync.status, 200);
    const stObj = statusBeforeSync.json.status as Record<string, unknown>;
    assert.equal(stObj.connectionStatus, 'Reauthorization Required');
    assert.equal(stObj.connected, false);

    const failedSync = await apiReq(env.baseUrl, '/sync', {
      method: 'POST',
      token: 'token-user-a',
      body: { mode: 'full' },
    });
    assert.equal(failedSync.status, 500);
    assert.equal(failedSync.json.code, 'encryption_error');

    const statusAfterFail = await apiReq(env.baseUrl, '/status', { token: 'token-user-a' });
    const afterObj = statusAfterFail.json.status as Record<string, unknown>;
    assert.equal(afterObj.lastSyncStatus, 'failed', 'lastSyncStatus must recover from syncing to failed');
    assert.match(String(afterObj.lastSyncError), /decrypt|reconnect/i);
  } finally {
    if (prevKey === undefined) delete process.env.NOTION_TOKEN_ENCRYPTION_KEY;
    else process.env.NOTION_TOKEN_ENCRYPTION_KEY = prevKey;
    await env.close();
  }
});

