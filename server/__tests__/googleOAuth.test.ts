import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createServerApp } from '../app.ts';
import { encryptServerSecret } from '../integrations/notion/notionAuth.ts';
import { InMemoryNotionStore } from '../integrations/notion/notionStore.ts';
import { InMemoryGoogleAuthStore } from '../integrations/google/googleAuthStore.ts';
import type { GoogleOAuthAdapter } from '../integrations/google/googleTypes.ts';
import type { NotionApiAdapter } from '../integrations/notion/notionTypes.ts';

async function withTestServer(
  app: ReturnType<typeof createServerApp>,
  fn: (baseUrl: string) => Promise<void>
) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  }
}

function createMockGoogleAdapter(options?: {
  calendarUnauthorized?: boolean;
  refreshRevoked?: boolean;
}): GoogleOAuthAdapter {
  let refreshedCount = 0;
  return {
    async exchangeCode({ code }) {
      if (code === 'bad_code') {
        throw new Error('invalid_grant');
      }
      return {
        access_token: 'ya29.mock-exchanged-access-token',
        refresh_token: '1//mock-offline-refresh-token',
        expires_in: 3600,
        scope:
          'https://www.googleapis.com/auth/calendar https://www.googleapis.com/auth/tasks',
        token_type: 'Bearer',
      };
    },
    async refreshToken() {
      refreshedCount += 1;
      if (options?.refreshRevoked) {
        const err = new Error('Token has been expired or revoked.');
        throw Object.assign(err, { code: 'reauthorization_required', statusCode: 401 });
      }
      return {
        access_token: `ya29.mock-refreshed-${refreshedCount}`,
        expires_in: 3600,
        token_type: 'Bearer',
      };
    },
    async inspectAccessToken() {
      return {
        email: 'founder@paceflow.test',
        scopes: [
          'https://www.googleapis.com/auth/calendar',
          'https://www.googleapis.com/auth/tasks',
        ],
        expiresInSeconds: 3600,
      };
    },
    async revokeToken() {},
    async googleApiFetch(url) {
      if (options?.calendarUnauthorized) {
        return new Response(JSON.stringify({ error: { code: 401, message: 'Invalid Credentials' } }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.includes('/calendarList')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'primary', summary: 'Primary Calendar', primary: true, timeZone: 'Asia/Dhaka' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/users/@me/lists')) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'list-1', title: 'My Tasks' }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ items: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    },
  };
}

function createMockNotionAdapter(): NotionApiAdapter {
  const rootId = '11111111-1111-1111-1111-111111111111';
  const dbId = '22222222-2222-2222-2222-222222222222';
  return {
    async validateToken() {
      return {
        botId: 'bot_test_1',
        workspaceName: 'PaceFlow HQ',
        workspaceIcon: '⚡',
      };
    },
    async listAccessiblePages() {
      return [
        {
          id: rootId,
          title: 'Personal HQ',
          url: `https://notion.so/${rootId.replace(/-/g, '')}`,
          parentType: 'workspace',
        },
      ];
    },
    async listChildPagesAndDatabases() {
      return { pages: [], databases: [] };
    },
    async retrievePage(pageId) {
      return {
        id: pageId,
        title: 'Personal HQ',
        url: `https://notion.so/${pageId.replace(/-/g, '')}`,
        parentType: 'workspace',
        archived: false,
      };
    },
    async createPage({ title }) {
      return {
        id: rootId,
        title,
        url: `https://notion.so/${rootId.replace(/-/g, '')}`,
        parentType: 'page_id',
      };
    },
    async retrieveDatabase(databaseId) {
      return {
        databaseId,
        dataSourceId: 'ds_1',
        title: 'PaceFlow DB',
        url: `https://notion.so/${databaseId.replace(/-/g, '')}`,
      };
    },
    async createDatabase({ title }) {
      return {
        databaseId: dbId,
        dataSourceId: 'ds_1',
        title,
        url: `https://notion.so/${dbId.replace(/-/g, '')}`,
      };
    },
    async queryDataSourceByPaceFlowId() {
      return null;
    },
    async queryDataSourceByTitle() {
      return null;
    },
    async createDatabaseRow() {
      return { id: 'row_1', title: 'Row 1', url: 'https://notion.so/row_1' };
    },
    async updatePage({ pageId }) {
      return { id: pageId || 'row_1', title: 'Row 1', url: 'https://notion.so/row_1' };
    },
  };
}

test('Google OAuth API: requires auth (401 JSON), connects session, passes /test, and handles expired 401 reauthorization cleanly', async () => {
  const store = new InMemoryGoogleAuthStore();
  const app = createServerApp({
    tokenVerifier: async (token) => ({
      uid: token === 'user-b' ? 'user-b' : 'user-a',
      email: 'usera@paceflow.test',
      emailVerified: true,
      idToken: token,
    }),
    googleDeps: {
      store,
      adapter: createMockGoogleAdapter(),
    },
  });

  await withTestServer(app, async (baseUrl) => {
    const unauthRes = await fetch(`${baseUrl}/api/google/status`);
    assert.equal(unauthRes.status, 401);
    const unauthBody = (await unauthRes.json()) as { code: string };
    assert.equal(unauthBody.code, 'unauthorized');

    const saveRes = await fetch(`${baseUrl}/api/google/oauth/session`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer user-a',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        accessToken: 'ya29.valid-session-access-token-123456',
        expiresInSeconds: 3500,
        email: 'founder@paceflow.test',
      }),
    });
    assert.equal(saveRes.status, 200);
    const saveJson = (await saveRes.json()) as {
      success: boolean;
      status: { connected: boolean; connectionStatus: string };
    };
    assert.equal(saveJson.success, true);
    assert.equal(saveJson.status.connected, true);
    assert.equal(saveJson.status.connectionStatus, 'Connected');

    // Stored secret must be encrypted, never plaintext token
    const storedSecret = await store.getSecret({
      uid: 'user-a',
      emailVerified: true,
      idToken: 'user-a',
    });
    assert.ok(storedSecret);
    assert.notEqual(storedSecret.encryptedAccessToken, 'ya29.valid-session-access-token-123456');

    const testRes = await fetch(`${baseUrl}/api/google/test`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-a' },
    });
    assert.equal(testRes.status, 200);
    const testJson = (await testRes.json()) as {
      ok: boolean;
      calendarCount: number;
      taskListCount: number;
      status: { connected: boolean; connectionStatus: string };
    };
    assert.equal(testJson.ok, true);
    assert.equal(testJson.calendarCount, 1);
    assert.equal(testJson.taskListCount, 1);
    assert.equal(testJson.status.connected, true);

    const discRes = await fetch(`${baseUrl}/api/google/disconnect`, {
      method: 'POST',
      headers: { Authorization: 'Bearer user-a' },
    });
    assert.equal(discRes.status, 200);
    const discJson = (await discRes.json()) as {
      status: { connected: boolean; connectionStatus: string };
    };
    assert.equal(discJson.status.connected, false);
    assert.equal(discJson.status.connectionStatus, 'Disconnected');
    assert.equal(
      await store.getSecret({ uid: 'user-a', emailVerified: true, idToken: 'user-a' }),
      null
    );
  });

  // Expired/unauthorized Google API call transitions cleanly to Reauthorization Required without crashing app
  const failingStore = new InMemoryGoogleAuthStore();
  const userA = { uid: 'user-a', emailVerified: true, idToken: 'user-a' };
  await failingStore.saveConfig(
    userA,
    {
      connected: true,
      hasRefreshToken: false,
      scopes: ['https://www.googleapis.com/auth/calendar'],
      selectedCalendarId: 'primary',
      selectedTaskListId: '',
      timeZone: 'Asia/Dhaka',
      connectedAtIso: new Date().toISOString(),
    }
  );
  await failingStore.saveSecret(
    userA,
    {
      encryptedAccessToken: encryptServerSecret('ya29.expired-token'),
      expiresAtIso: new Date(Date.now() + 3600_000).toISOString(),
      scopes: ['https://www.googleapis.com/auth/calendar'],
      tokenType: 'Bearer',
      connectedAtIso: new Date().toISOString(),
    }
  );

  const appUnauthorized = createServerApp({
    tokenVerifier: async (token) => ({ uid: 'user-a', emailVerified: true, idToken: token }),
    googleDeps: {
      store: failingStore,
      adapter: createMockGoogleAdapter({ calendarUnauthorized: true }),
    },
  });

  await withTestServer(appUnauthorized, async (baseUrl) => {
    const calRes = await fetch(`${baseUrl}/api/google/calendar/list`, {
      headers: { Authorization: 'Bearer user-a' },
    });
    assert.equal(calRes.status, 401);
    const calJson = (await calRes.json()) as { code: string };
    assert.equal(calJson.code, 'reauthorization_required');

    const statusRes = await fetch(`${baseUrl}/api/google/status`, {
      headers: { Authorization: 'Bearer user-a' },
    });
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      status: { connected: boolean; connectionStatus: string };
    };
    assert.equal(statusJson.status.connectionStatus, 'Reauthorization Required');

    const healthRes = await fetch(`${baseUrl}/api/health`);
    assert.equal(healthRes.status, 200);
  });
});

test('Google OAuth code exchange + auto-refresh & Notion /test + /reconnect roundtrip', async () => {
  const prevId = process.env.GOOGLE_CLIENT_ID;
  const prevSecret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret-value';

  const gStore = new InMemoryGoogleAuthStore();
  const nStore = new InMemoryNotionStore();

  const app = createServerApp({
    tokenVerifier: async (token) => ({
      uid: 'user-a',
      email: 'founder@paceflow.test',
      emailVerified: true,
      idToken: token,
    }),
    googleDeps: {
      store: gStore,
      adapter: createMockGoogleAdapter(),
    },
    notionDeps: {
      store: nStore,
      clientFactory: () => createMockNotionAdapter(),
    },
  });

  try {
    await withTestServer(app, async (baseUrl) => {
      // Exchange Google authorization code for encrypted offline refresh token
      const exRes = await fetch(`${baseUrl}/api/google/oauth/exchange`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ code: 'auth-code-123' }),
      });
      assert.equal(exRes.status, 200);
      const exJson = (await exRes.json()) as {
        status: { connected: boolean; hasRefreshToken: boolean; tokenMode: string };
      };
      assert.equal(exJson.status.connected, true);
      assert.equal(exJson.status.hasRefreshToken, true);
      assert.equal(exJson.status.tokenMode, 'offline_refresh');

      // Force access token expiry and verify GET /api/google/status auto-refreshes cleanly
      const userARef = { uid: 'user-a', emailVerified: true, idToken: 'user-a' };
      const secret = await gStore.getSecret(userARef);
      assert.ok(secret);
      await gStore.saveSecret(
        userARef,
        {
          encryptedAccessToken: secret.encryptedAccessToken,
          encryptedRefreshToken: secret.encryptedRefreshToken,
          expiresAtIso: new Date(Date.now() - 60_000).toISOString(),
          scopes: secret.scopes,
          tokenType: secret.tokenType || 'Bearer',
          connectedAtIso: secret.connectedAtIso,
        }
      );

      const refreshedStatusRes = await fetch(`${baseUrl}/api/google/status`, {
        headers: { Authorization: 'Bearer user-a' },
      });
      assert.equal(refreshedStatusRes.status, 200);
      const refreshedJson = (await refreshedStatusRes.json()) as {
        status: { connected: boolean; connectionStatus: string; lastRefreshAtIso?: string };
      };
      assert.equal(refreshedJson.status.connected, true);
      assert.equal(refreshedJson.status.connectionStatus, 'Connected');
      assert.ok(refreshedJson.status.lastRefreshAtIso);

      // Notion connect -> test -> reconnect using stored credential
      const nConnect = await fetch(`${baseUrl}/api/integrations/notion/connect`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          notionToken: 'ntn_test_secret_token_123456',
          parentPageId: '11111111-1111-1111-1111-111111111111',
          autoProvision: true,
        }),
      });
      assert.equal(nConnect.status, 200);

      const nTest = await fetch(`${baseUrl}/api/integrations/notion/test`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(nTest.status, 200);
      const nTestJson = (await nTest.json()) as { valid: boolean; workspaceName: string };
      assert.equal(nTestJson.valid, true);
      assert.equal(nTestJson.workspaceName, 'PaceFlow HQ');

      const nReconnect = await fetch(`${baseUrl}/api/integrations/notion/reconnect`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer user-a',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({}),
      });
      assert.equal(nReconnect.status, 200);
      const nReconnJson = (await nReconnect.json()) as {
        success: boolean;
        status: { connected: boolean };
      };
      assert.equal(nReconnJson.success, true);
      assert.equal(nReconnJson.status.connected, true);
    });
  } finally {
    if (prevId === undefined) delete process.env.GOOGLE_CLIENT_ID;
    else process.env.GOOGLE_CLIENT_ID = prevId;
    if (prevSecret === undefined) delete process.env.GOOGLE_CLIENT_SECRET;
    else process.env.GOOGLE_CLIENT_SECRET = prevSecret;
  }
});
