import type {
  PaceFlowDailyTaskRecord,
  PaceFlowMonthlyTargetRecord,
  PaceFlowSituationLogRecord,
} from './notionTypes.ts';
import { normalizeNotionId } from './notionValidation.ts';

function richText(content: string | undefined, maxLen = 1900) {
  const safe = (content ?? '').trim().slice(0, maxLen);
  if (!safe) return { rich_text: [] };
  return {
    rich_text: [{ type: 'text', text: { content: safe } }],
  };
}

function titleText(content: string, maxLen = 200) {
  const safe = (content || 'Untitled').trim().slice(0, maxLen) || 'Untitled';
  return {
    title: [{ type: 'text', text: { content: safe } }],
  };
}

function selectValue(name: string | undefined) {
  const clean = (name || '').trim().slice(0, 100);
  if (!clean) return { select: null };
  return { select: { name: clean } };
}

function dateValue(isoOrDate: string | undefined) {
  const clean = (isoOrDate || '').trim();
  if (!clean) return { date: null };
  return { date: { start: clean } };
}

export const SYNC_AUTHORITY_LABEL = 'Managed by PaceFlow (One-Way Mirror)';

export function buildGoalsDatabaseSchema(): Record<string, unknown> {
  return {
    Name: { title: {} },
    paceflow_id: { rich_text: {} },
    entity_type: {
      select: {
        options: [{ name: 'goal', color: 'blue' }],
      },
    },
    Category: {
      select: {
        options: [
          { name: 'reading', color: 'blue' },
          { name: 'skills', color: 'purple' },
          { name: 'business', color: 'orange' },
          { name: 'civic', color: 'red' },
          { name: 'personal', color: 'green' },
          { name: 'health', color: 'pink' },
        ],
      },
    },
    Subcategory: { rich_text: {} },
    Month: { rich_text: {} },
    'Unit Label': { rich_text: {} },
    'Total Units': { number: { format: 'number' } },
    'Completed Units': { number: { format: 'number' } },
    'Progress %': { number: { format: 'percent' } },
    Priority: {
      select: {
        options: [
          { name: 'critical', color: 'purple' },
          { name: 'high', color: 'red' },
          { name: 'medium', color: 'yellow' },
          { name: 'low', color: 'gray' },
        ],
      },
    },
    Paused: { checkbox: {} },
    Notes: { rich_text: {} },
    'Sync Authority': { rich_text: {} },
    sync_status: {
      select: {
        options: [
          { name: 'synced', color: 'green' },
          { name: 'source_deleted', color: 'gray' },
        ],
      },
    },
    last_synced_at: { date: {} },
    'Last Updated': { date: {} },
  };
}

export function buildTasksDatabaseSchema(goalsDataSourceId: string): Record<string, unknown> {
  return {
    Name: { title: {} },
    paceflow_id: { rich_text: {} },
    entity_type: {
      select: {
        options: [{ name: 'task', color: 'purple' }],
      },
    },
    'Related Target ID': { rich_text: {} },
    Goal: {
      relation: {
        data_source_id: normalizeNotionId(goalsDataSourceId),
        type: 'single_property',
        single_property: {},
      },
    },
    Month: { rich_text: {} },
    'Scheduled Date': { date: {} },
    'Scheduled Time': { rich_text: {} },
    'Estimated Minutes': { number: { format: 'number' } },
    'Planned Units': { number: { format: 'number' } },
    'Completed Units': { number: { format: 'number' } },
    Completed: { checkbox: {} },
    Category: {
      select: {
        options: [
          { name: 'reading', color: 'blue' },
          { name: 'skills', color: 'purple' },
          { name: 'business', color: 'orange' },
          { name: 'civic', color: 'red' },
          { name: 'personal', color: 'green' },
          { name: 'health', color: 'pink' },
        ],
      },
    },
    Subcategory: { rich_text: {} },
    'AI Rationale': { rich_text: {} },
    'Sync Authority': { rich_text: {} },
    sync_status: {
      select: {
        options: [
          { name: 'synced', color: 'green' },
          { name: 'source_deleted', color: 'gray' },
        ],
      },
    },
    last_synced_at: { date: {} },
    'Last Updated': { date: {} },
  };
}

export function buildMilestonesDatabaseSchema(goalsDataSourceId: string): Record<string, unknown> {
  return {
    Name: { title: {} },
    'Milestone Key': { rich_text: {} },
    Goal: {
      relation: {
        data_source_id: normalizeNotionId(goalsDataSourceId),
        type: 'single_property',
        single_property: {},
      },
    },
    'Target Month': { rich_text: {} },
    Status: {
      select: {
        options: [
          { name: 'planned', color: 'gray' },
          { name: 'in_progress', color: 'blue' },
          { name: 'achieved', color: 'green' },
        ],
      },
    },
    Notes: { rich_text: {} },
  };
}

export function buildKnowledgeBaseDatabaseSchema(): Record<string, unknown> {
  return {
    Name: { title: {} },
    Area: {
      select: {
        options: [
          { name: 'General', color: 'default' },
          { name: 'Fabricode', color: 'orange' },
          { name: 'Tara', color: 'purple' },
          { name: 'Research', color: 'blue' },
          { name: 'SOP', color: 'green' },
        ],
      },
    },
    Status: {
      select: {
        options: [
          { name: 'Draft', color: 'gray' },
          { name: 'Active', color: 'blue' },
          { name: 'Reference', color: 'green' },
        ],
      },
    },
    Summary: { rich_text: {} },
  };
}

export function buildBusinessProjectsDatabaseSchema(): Record<string, unknown> {
  return {
    Name: { title: {} },
    Brand: {
      select: {
        options: [
          { name: 'Fabricode', color: 'orange' },
          { name: 'Tara', color: 'purple' },
        ],
      },
    },
    Status: {
      select: {
        options: [
          { name: 'Active', color: 'green' },
          { name: 'Planning', color: 'blue' },
          { name: 'Paused', color: 'gray' },
        ],
      },
    },
    Focus: { rich_text: {} },
  };
}

export function buildWeeklyReviewsDatabaseSchema(): Record<string, unknown> {
  return {
    Name: { title: {} },
    'Week Starting': { date: {} },
    'Key Wins': { rich_text: {} },
    Bottlenecks: { rich_text: {} },
    'Next Week Priorities': { rich_text: {} },
  };
}

export function buildMonthlyReviewsDatabaseSchema(): Record<string, unknown> {
  return {
    Name: { title: {} },
    Month: { rich_text: {} },
    'Completion Highlights': { rich_text: {} },
    'Lessons Learned': { rich_text: {} },
    'Next Month Focus': { rich_text: {} },
  };
}

export function buildPlanningHistoryDatabaseSchema(): Record<string, unknown> {
  return {
    Name: { title: {} },
    paceflow_id: { rich_text: {} },
    entity_type: {
      select: {
        options: [{ name: 'situation_log', color: 'green' }],
      },
    },
    'Entry Type': {
      select: {
        options: [
          { name: 'ai_plan', color: 'blue' },
          { name: 'journal', color: 'green' },
        ],
      },
    },
    Date: { date: {} },
    'Energy Level': {
      select: {
        options: [
          { name: 'low', color: 'yellow' },
          { name: 'balanced', color: 'blue' },
          { name: 'high', color: 'green' },
        ],
      },
    },
    'Available Minutes': { number: { format: 'number' } },
    'Situation Note': { rich_text: {} },
    'Strategy Summary': { rich_text: {} },
    'Weekly Pacing Note': { rich_text: {} },
    'Journal Note': { rich_text: {} },
    Tags: { multi_select: { options: [] } },
    'Sync Authority': { rich_text: {} },
    sync_status: {
      select: {
        options: [
          { name: 'synced', color: 'green' },
          { name: 'source_deleted', color: 'gray' },
        ],
      },
    },
    last_synced_at: { date: {} },
    'Last Updated': { date: {} },
  };
}

export function buildBusinessProjectStarterBlocks(brandName: 'Fabricode' | 'Tara'): Array<Record<string, unknown>> {
  const intro =
    brandName === 'Fabricode'
      ? 'Dedicated workspace for Fabricode brand documentation, apparel & production research, launch SOPs, and operational notes. Editable freely in Notion.'
      : 'Dedicated workspace for Tara brand documentation, product research, campaign SOPs, and independent business notes. Kept completely separate from Fabricode.';

  return [
    {
      object: 'block',
      type: 'callout',
      callout: {
        rich_text: [{ type: 'text', text: { content: intro } }],
        icon: { type: 'emoji', emoji: brandName === 'Fabricode' ? '🧵' : '✨' },
      },
    },
    {
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: 'Documentation' } }] },
    },
    {
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [{ type: 'text', text: { content: `Brand architecture and core docs for ${brandName}.` } }] },
    },
    {
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: 'Research & Market Insights' } }] },
    },
    {
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [{ type: 'text', text: { content: `Customer, supplier, and product research for ${brandName}.` } }] },
    },
    {
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: 'SOPs (Standard Operating Procedures)' } }] },
    },
    {
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [{ type: 'text', text: { content: `Repeatable checklists and operating workflows for ${brandName}.` } }] },
    },
    {
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', text: { content: 'Business Notes' } }] },
    },
    {
      object: 'block',
      type: 'paragraph',
      paragraph: { rich_text: [{ type: 'text', text: { content: `Ongoing notes, decisions, and metrics for ${brandName}.` } }] },
    },
  ];
}

export function mapMonthlyTargetToNotionProperties(
  target: PaceFlowMonthlyTargetRecord,
  syncedAtIso: string
): Record<string, unknown> {
  const total = Math.max(1, Number(target.totalUnits) || 1);
  const completed = Math.max(0, Number(target.completedUnits) || 0);
  const progressRatio = Number(Math.min(1, completed / total).toFixed(4));

  return {
    Name: titleText(target.title),
    paceflow_id: richText(target.id, 128),
    entity_type: selectValue('goal'),
    Category: selectValue(target.category),
    ...(target.subcategory ? { Subcategory: richText(target.subcategory, 80) } : {}),
    Month: richText(target.monthKey, 20),
    'Unit Label': richText(target.unitLabel, 60),
    'Total Units': { number: total },
    'Completed Units': { number: completed },
    'Progress %': { number: progressRatio },
    Priority: selectValue(target.priority),
    Paused: { checkbox: Boolean(target.paused) },
    Notes: richText(target.notes, 1800),
    'Sync Authority': richText(SYNC_AUTHORITY_LABEL, 100),
    sync_status: selectValue('synced'),
    last_synced_at: dateValue(syncedAtIso),
    'Last Updated': dateValue(target.updatedAt || syncedAtIso),
  };
}

export function mapDailyTaskToNotionProperties(
  task: PaceFlowDailyTaskRecord,
  goalNotionPageId: string | undefined,
  syncedAtIso: string
): Record<string, unknown> {
  const properties: Record<string, unknown> = {
    Name: titleText(task.title),
    paceflow_id: richText(task.id, 128),
    entity_type: selectValue('task'),
    'Related Target ID': richText(task.targetId || 'general', 128),
    Goal: {
      relation: goalNotionPageId ? [{ id: normalizeNotionId(goalNotionPageId) }] : [],
    },
    Month: richText(task.monthKey, 20),
    'Scheduled Date': dateValue(task.dayDate),
    'Scheduled Time': richText(task.scheduledTime || task.timeBlock || '', 40),
    'Estimated Minutes': { number: Math.max(0, Number(task.estimatedMinutes) || 0) },
    'Planned Units': { number: Math.max(0, Number(task.plannedUnits) || 0) },
    'Completed Units': { number: Math.max(0, Number(task.completedUnits) || 0) },
    Completed: { checkbox: Boolean(task.isDone) },
    Category: selectValue(task.category),
    ...(task.subcategory ? { Subcategory: richText(task.subcategory, 80) } : {}),
    'AI Rationale': richText(task.aiRationale, 1000),
    'Sync Authority': richText(SYNC_AUTHORITY_LABEL, 100),
    sync_status: selectValue('synced'),
    last_synced_at: dateValue(syncedAtIso),
    'Last Updated': dateValue(task.updatedAt || syncedAtIso),
  };

  return properties;
}

export function mapSituationLogToNotionProperties(
  log: PaceFlowSituationLogRecord,
  syncedAtIso: string
): Record<string, unknown> {
  const entryType = log.entryType === 'journal' ? 'journal' : 'ai_plan';
  const displayTitle =
    entryType === 'journal'
      ? `Journal · ${log.dayDate}`
      : `AI Plan · ${log.dayDate}`;

  const cleanTags = (log.tags ?? [])
    .map((tag) => tag.replace(/,/g, '').trim().slice(0, 40))
    .filter(Boolean)
    .slice(0, 10)
    .map((name) => ({ name }));

  return {
    Name: titleText(displayTitle),
    paceflow_id: richText(log.id, 128),
    entity_type: selectValue('situation_log'),
    'Entry Type': selectValue(entryType),
    Date: dateValue(log.dayDate),
    'Energy Level': selectValue(log.energyLevel),
    'Available Minutes': { number: Math.max(0, Number(log.availableMinutes) || 0) },
    'Situation Note': richText(log.situationNote, 1500),
    'Strategy Summary': richText(log.strategySummary, 1800),
    'Weekly Pacing Note': richText(log.weeklyPacingNote, 1500),
    'Journal Note': richText(log.journalNote || '', 1900),
    Tags: { multi_select: cleanTags },
    'Sync Authority': richText(SYNC_AUTHORITY_LABEL, 100),
    sync_status: selectValue('synced'),
    last_synced_at: dateValue(syncedAtIso),
    'Last Updated': dateValue(log.updatedAt || log.createdAt || syncedAtIso),
  };
}

export function remapTitlePropertyName(
  properties: Record<string, unknown>,
  titlePropertyName?: string
): Record<string, unknown> {
  const cleanTitleProp = titlePropertyName?.trim();
  if (!cleanTitleProp || cleanTitleProp === 'Name' || !('Name' in properties)) {
    return properties;
  }
  const { Name, ...rest } = properties;
  return {
    [cleanTitleProp]: Name,
    ...rest,
  };
}
