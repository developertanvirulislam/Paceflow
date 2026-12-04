import notionSdk, { type Client as NotionClient } from '@notionhq/client';
import { withNotionRetry } from './notionRetry.ts';
import {
  type NotionApiAdapter,
  type NotionDatabaseRef,
  NotionIntegrationError,
  type NotionPageSummary,
} from './notionTypes.ts';
import { normalizeNotionId } from './notionValidation.ts';

const { Client } = notionSdk;

function extractRichTextPlain(richText: unknown): string {
  if (!Array.isArray(richText)) return '';
  return richText
    .map((item) => {
      const obj = item as { plain_text?: string; text?: { content?: string } };
      return obj?.plain_text ?? obj?.text?.content ?? '';
    })
    .join('')
    .trim();
}

function extractPageTitle(pageObj: Record<string, unknown>): string {
  const properties = pageObj.properties as Record<string, Record<string, unknown>> | undefined;
  if (properties && typeof properties === 'object') {
    for (const prop of Object.values(properties)) {
      if (prop?.type === 'title' && Array.isArray(prop.title)) {
        const text = extractRichTextPlain(prop.title);
        if (text) return text;
      }
    }
  }
  const childPage = pageObj.child_page as { title?: string } | undefined;
  if (childPage?.title) return childPage.title;
  return 'Untitled Page';
}

export class OfficialNotionClientAdapter implements NotionApiAdapter {
  private readonly client: NotionClient;

  constructor(notionToken: string) {
    if (typeof notionToken !== 'string' || !notionToken.trim()) {
      throw new NotionIntegrationError({
        message: 'Missing required Notion integration token (notionToken).',
        code: 'NOTION_VALIDATION_ERROR',
        statusCode: 400,
        missingFields: ['notionToken'],
      });
    }
    const cleanToken = notionToken.trim();
    this.client = new Client({
      auth: cleanToken,
      notionVersion: '2025-09-03',
    });
  }

  async validateToken(): Promise<{
    botId: string;
    workspaceName: string;
    workspaceIcon?: string;
  }> {
    return withNotionRetry(async () => {
      const me = (await this.client.users.me({})) as unknown as {
        id: string;
        name?: string | null;
        avatar_url?: string | null;
        bot?: {
          workspace_name?: string | null;
          workspace_id?: string | null;
        };
      };
      return {
        botId: me.id,
        workspaceName: me.bot?.workspace_name || me.name || 'Notion Workspace',
        workspaceIcon: me.avatar_url ?? undefined,
      };
    });
  }

  async listAccessiblePages(): Promise<NotionPageSummary[]> {
    return withNotionRetry(async () => {
      const pages: NotionPageSummary[] = [];
      let cursor: string | undefined;
      let rounds = 0;

      do {
        const resp = await this.client.search({
          filter: { property: 'object', value: 'page' },
          page_size: 100,
          ...(cursor ? { start_cursor: cursor } : {}),
        });

        for (const item of resp.results) {
          if (item.object !== 'page') continue;
          const pageObj = item as unknown as Record<string, unknown>;
          if (pageObj.in_trash === true) continue;
          const parent = pageObj.parent as { type?: string } | undefined;
          // Skip database rows when offering parent page candidates
          if (parent?.type === 'data_source_id' || parent?.type === 'database_id') {
            continue;
          }
          pages.push({
            id: normalizeNotionId(String(pageObj.id || '')),
            title: extractPageTitle(pageObj),
            url: typeof pageObj.url === 'string' ? pageObj.url : undefined,
            parentType: parent?.type,
          });
        }

        cursor = resp.has_more ? (resp.next_cursor ?? undefined) : undefined;
        rounds += 1;
      } while (cursor && rounds < 5);

      return pages;
    });
  }

  async listChildPagesAndDatabases(parentPageId: string): Promise<{
    pages: NotionPageSummary[];
    databases: Array<{ id: string; title: string; url?: string }>;
  }> {
    if (typeof parentPageId !== 'string' || !parentPageId.trim()) {
      throw new NotionIntegrationError({
        message: 'Missing required Notion parent page ID (parentPageId).',
        code: 'NOTION_VALIDATION_ERROR',
        statusCode: 400,
        missingFields: ['parentPageId'],
      });
    }
    return withNotionRetry(async () => {
      const pages: NotionPageSummary[] = [];
      const databases: Array<{ id: string; title: string; url?: string }> = [];
      let cursor: string | undefined;

      do {
        const resp = await this.client.blocks.children.list({
          block_id: normalizeNotionId(parentPageId),
          page_size: 100,
          ...(cursor ? { start_cursor: cursor } : {}),
        });

        for (const block of resp.results) {
          const b = block as unknown as Record<string, unknown>;
          if (b.in_trash === true) continue;
          if (b.type === 'child_page') {
            const cp = b.child_page as { title?: string } | undefined;
            pages.push({
              id: normalizeNotionId(String(b.id || '')),
              title: cp?.title || 'Untitled Page',
            });
          } else if (b.type === 'child_database') {
            const cd = b.child_database as { title?: string } | undefined;
            databases.push({
              id: normalizeNotionId(String(b.id || '')),
              title: cd?.title || 'Untitled Database',
            });
          }
        }

        cursor = resp.has_more ? (resp.next_cursor ?? undefined) : undefined;
      } while (cursor);

      return { pages, databases };
    });
  }

  async retrievePage(pageId: string): Promise<NotionPageSummary & { archived?: boolean }> {
    if (typeof pageId !== 'string' || !pageId.trim()) {
      throw new NotionIntegrationError({
        message: 'Missing required Notion page ID (pageId).',
        code: 'NOTION_VALIDATION_ERROR',
        statusCode: 400,
        missingFields: ['parentPageId'],
      });
    }
    return withNotionRetry(async () => {
      const page = (await this.client.pages.retrieve({
        page_id: normalizeNotionId(pageId),
      })) as unknown as Record<string, unknown>;
      return {
        id: normalizeNotionId(String(page.id || pageId)),
        title: extractPageTitle(page),
        url: typeof page.url === 'string' ? page.url : undefined,
        archived: Boolean(page.in_trash || page.archived),
      };
    });
  }

  async createPage(params: {
    parentPageId?: string;
    title: string;
    iconEmoji?: string;
    children?: Array<Record<string, unknown>>;
  }): Promise<NotionPageSummary> {
    return withNotionRetry(async () => {
      if (typeof params.parentPageId !== 'string' || !params.parentPageId.trim()) {
        throw new NotionIntegrationError({
          message:
            'A shared Notion parent page ID is required to create child workspace pages. Share a Notion page with your integration first.',
          code: 'NOTION_VALIDATION_ERROR',
          statusCode: 400,
          missingFields: ['parentPageId'],
        });
      }

      const payload: Record<string, unknown> = {
        parent: {
          type: 'page_id',
          page_id: normalizeNotionId(params.parentPageId),
        },
        properties: {
          title: {
            title: [{ type: 'text', text: { content: params.title.slice(0, 200) } }],
          },
        },
      };
      if (params.iconEmoji) {
        payload.icon = { type: 'emoji', emoji: params.iconEmoji };
      }
      if (params.children && params.children.length > 0) {
        payload.children = params.children;
      }

      const created = (await this.client.pages.create(
        payload as unknown as Parameters<NotionClient['pages']['create']>[0]
      )) as unknown as Record<string, unknown>;

      return {
        id: normalizeNotionId(String(created.id || '')),
        title: params.title,
        url: typeof created.url === 'string' ? created.url : undefined,
      };
    });
  }

  async retrieveDatabase(databaseId: string): Promise<NotionDatabaseRef> {
    if (typeof databaseId !== 'string' || !databaseId.trim()) {
      throw new NotionIntegrationError({
        message: 'Missing required Notion database ID.',
        code: 'NOTION_VALIDATION_ERROR',
        statusCode: 400,
        missingFields: ['databaseId'],
      });
    }
    return withNotionRetry(async () => {
      const db = (await this.client.databases.retrieve({
        database_id: normalizeNotionId(databaseId),
      })) as unknown as {
        id: string;
        url?: string;
        title?: unknown;
        data_sources?: Array<{ id: string; name?: string }>;
      };
      const dataSourceId = db.data_sources?.[0]?.id;
      if (!dataSourceId) {
        throw new NotionIntegrationError({
          message: `Notion database ${databaseId} does not expose a data source ID.`,
          code: 'notion_unavailable',
          statusCode: 502,
        });
      }
      return {
        databaseId: normalizeNotionId(db.id),
        dataSourceId: normalizeNotionId(dataSourceId),
        title: extractRichTextPlain(db.title) || 'Database',
        url: db.url,
      };
    });
  }

  async ensureDataSourceProperties(params: {
    dataSourceId: string;
    expectedProperties: Record<string, unknown>;
  }): Promise<{ addedProperties: string[]; titlePropertyName: string }> {
    return withNotionRetry(async () => {
      const dsId = normalizeNotionId(params.dataSourceId);
      const ds = (await this.client.dataSources.retrieve({
        data_source_id: dsId,
      })) as unknown as {
        properties?: Record<string, { type?: string; name?: string }>;
      };

      const existingProps = ds.properties ?? {};
      let titlePropertyName = 'Name';
      for (const [propName, propDef] of Object.entries(existingProps)) {
        if (propDef?.type === 'title') {
          titlePropertyName = propName;
          break;
        }
      }

      const missingProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(params.expectedProperties)) {
        if (propName === 'Name' || propSchema === null || typeof propSchema !== 'object') {
          continue;
        }
        if ('title' in (propSchema as Record<string, unknown>)) {
          continue;
        }
        if (!(propName in existingProps)) {
          missingProps[propName] = propSchema;
        }
      }

      const addedProperties = Object.keys(missingProps);
      if (addedProperties.length > 0) {
        await this.client.dataSources.update({
          data_source_id: dsId,
          properties: missingProps as Parameters<NotionClient['dataSources']['update']>[0]['properties'],
        });
      }

      return { addedProperties, titlePropertyName };
    });
  }

  async createDatabase(params: {
    parentPageId: string;
    title: string;
    properties: Record<string, unknown>;
  }): Promise<NotionDatabaseRef> {
    if (typeof params.parentPageId !== 'string' || !params.parentPageId.trim()) {
      throw new NotionIntegrationError({
        message: 'Missing required Notion parentPageId to create database.',
        code: 'NOTION_VALIDATION_ERROR',
        statusCode: 400,
        missingFields: ['parentPageId'],
      });
    }
    return withNotionRetry(async () => {
      const payload = {
        parent: {
          type: 'page_id',
          page_id: normalizeNotionId(params.parentPageId),
        },
        title: [{ type: 'text', text: { content: params.title } }],
        is_inline: false,
        initial_data_source: {
          properties: params.properties,
        },
      };

      const created = (await this.client.databases.create(
        payload as unknown as Parameters<NotionClient['databases']['create']>[0]
      )) as unknown as {
        id: string;
        url?: string;
        data_sources?: Array<{ id: string; name?: string }>;
      };

      const dataSourceId = created.data_sources?.[0]?.id;
      if (!dataSourceId) {
        const retrieved = await this.retrieveDatabase(created.id);
        return {
          ...retrieved,
          title: params.title,
        };
      }

      return {
        databaseId: normalizeNotionId(created.id),
        dataSourceId: normalizeNotionId(dataSourceId),
        title: params.title,
        url: created.url,
      };
    });
  }

  async queryDataSourceByPaceFlowId(params: {
    dataSourceId: string;
    paceflowId: string;
    propertyName?: string;
  }): Promise<NotionPageSummary | null> {
    return withNotionRetry(async () => {
      const resp = await this.client.dataSources.query({
        data_source_id: normalizeNotionId(params.dataSourceId),
        filter: {
          property: params.propertyName || 'paceflow_id',
          rich_text: { equals: params.paceflowId },
        },
        page_size: 2,
      });

      for (const item of resp.results) {
        if (item.object !== 'page') continue;
        const pageObj = item as unknown as Record<string, unknown>;
        if (pageObj.in_trash === true) continue;
        return {
          id: normalizeNotionId(String(pageObj.id || '')),
          title: extractPageTitle(pageObj),
          url: typeof pageObj.url === 'string' ? pageObj.url : undefined,
        };
      }
      return null;
    });
  }

  async queryDataSourceByTitle(params: {
    dataSourceId: string;
    titleProperty?: string;
    titleValue: string;
  }): Promise<NotionPageSummary | null> {
    return withNotionRetry(async () => {
      const resp = await this.client.dataSources.query({
        data_source_id: normalizeNotionId(params.dataSourceId),
        filter: {
          property: params.titleProperty || 'Name',
          title: { equals: params.titleValue },
        },
        page_size: 2,
      });

      for (const item of resp.results) {
        if (item.object !== 'page') continue;
        const pageObj = item as unknown as Record<string, unknown>;
        if (pageObj.in_trash === true) continue;
        return {
          id: normalizeNotionId(String(pageObj.id || '')),
          title: extractPageTitle(pageObj),
          url: typeof pageObj.url === 'string' ? pageObj.url : undefined,
        };
      }
      return null;
    });
  }

  async createDatabaseRow(params: {
    dataSourceId: string;
    properties: Record<string, unknown>;
    children?: Array<Record<string, unknown>>;
  }): Promise<NotionPageSummary> {
    return withNotionRetry(async () => {
      const payload: Record<string, unknown> = {
        parent: {
          type: 'data_source_id',
          data_source_id: normalizeNotionId(params.dataSourceId),
        },
        properties: params.properties,
      };
      if (params.children && params.children.length > 0) {
        payload.children = params.children;
      }

      const created = (await this.client.pages.create(
        payload as unknown as Parameters<NotionClient['pages']['create']>[0]
      )) as unknown as Record<string, unknown>;

      return {
        id: normalizeNotionId(String(created.id || '')),
        title: extractPageTitle(created),
        url: typeof created.url === 'string' ? created.url : undefined,
      };
    });
  }

  async updatePage(params: {
    pageId: string;
    properties?: Record<string, unknown>;
    inTrash?: boolean;
  }): Promise<NotionPageSummary> {
    return withNotionRetry(async () => {
      const payload: Record<string, unknown> = {
        page_id: normalizeNotionId(params.pageId),
      };
      if (params.properties) {
        payload.properties = params.properties;
      }
      if (params.inTrash !== undefined) {
        payload.in_trash = params.inTrash;
      }

      const updated = (await this.client.pages.update(
        payload as unknown as Parameters<NotionClient['pages']['update']>[0]
      )) as unknown as Record<string, unknown>;

      return {
        id: normalizeNotionId(String(updated.id || params.pageId)),
        title: extractPageTitle(updated),
        url: typeof updated.url === 'string' ? updated.url : undefined,
      };
    });
  }
}

export type NotionClientFactory = (notionToken: string) => NotionApiAdapter;

export const defaultNotionClientFactory: NotionClientFactory = (notionToken: string) =>
  new OfficialNotionClientAdapter(notionToken);
