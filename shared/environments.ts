import type { RecurrenceType, SubcategoryEntity } from './recurrenceEngine.ts';
import type { SchedulingPreferences } from './schedulingPreferences.ts';

export type EnvironmentColorToken =
  | 'indigo'
  | 'sky'
  | 'amber'
  | 'emerald'
  | 'violet'
  | 'rose'
  | 'teal'
  | 'lime'
  | 'slate';

export type EnergyTier = 'deep_focus' | 'moderate_focus' | 'light' | 'low_energy';

export type ContextPriorityTier = 'critical' | 'high' | 'medium' | 'low';

export interface EnvironmentCategory {
  id: string;
  ownerId: string;
  name: string;
  slug: string;
  description: string;
  subcategories: string[];
  color: EnvironmentColorToken;
  icon: string;
  defaultSessionMinutes: number;
  defaultEnergyTier: EnergyTier;
  defaultSchedulingPreferences?: SchedulingPreferences;
  sortOrder: number;
  isDefaultSeed?: boolean;
  archived?: boolean;
  updatedAtIso?: string;
}

export interface DefaultEnvironmentSeed {
  id: string;
  slug: string;
  name: string;
  description: string;
  subcategories: string[];
  color: EnvironmentColorToken;
  icon: string;
  defaultSessionMinutes: number;
  defaultEnergyTier: EnergyTier;
  sortOrder: number;
}

export const DEFAULT_ENVIRONMENT_CATEGORIES: readonly DefaultEnvironmentSeed[] = [
  {
    id: 'env_technology',
    slug: 'technology-development',
    name: 'Technology & Development',
    description: 'Software engineering, AI tooling, architecture, coding, and technical debugging.',
    subcategories: ['Coding', 'System Architecture', 'AI Tools', 'Product Tech'],
    color: 'indigo',
    icon: 'cpu',
    defaultSessionMinutes: 60,
    defaultEnergyTier: 'deep_focus',
    sortOrder: 1,
  },
  {
    id: 'env_education',
    slug: 'education-university',
    name: 'Education & University',
    description: 'University coursework, lectures, exam preparation, assignments, and academic research.',
    subcategories: ['Lectures', 'Assignments', 'Exam Prep', 'Lab Work'],
    color: 'sky',
    icon: 'graduation-cap',
    defaultSessionMinutes: 60,
    defaultEnergyTier: 'deep_focus',
    sortOrder: 2,
  },
  {
    id: 'env_business',
    slug: 'business-entrepreneurship',
    name: 'Business & Entrepreneurship',
    description: 'Fabricode & Tara operations, collections, marketing campaigns, sourcing, and growth.',
    subcategories: ['Fabricode', 'Tara', 'Marketing', 'Operations'],
    color: 'amber',
    icon: 'briefcase',
    defaultSessionMinutes: 50,
    defaultEnergyTier: 'moderate_focus',
    sortOrder: 3,
  },
  {
    id: 'env_reading',
    slug: 'reading-research',
    name: 'Reading & Research',
    description: 'Deep reading, book milestones, synthesis notes, and market/topic research.',
    subcategories: ['Books', 'Articles', 'Market Research', 'Notes'],
    color: 'emerald',
    icon: 'book-open',
    defaultSessionMinutes: 45,
    defaultEnergyTier: 'deep_focus',
    sortOrder: 4,
  },
  {
    id: 'env_personal_dev',
    slug: 'personal-development',
    name: 'Personal Development',
    description: 'Skill-building courses, communication, strategy reflection, and capability growth.',
    subcategories: ['Courses', 'Writing', 'Reflection', 'Skill Practice'],
    color: 'violet',
    icon: 'sparkles',
    defaultSessionMinutes: 45,
    defaultEnergyTier: 'moderate_focus',
    sortOrder: 5,
  },
  {
    id: 'env_family',
    slug: 'family-relationships',
    name: 'Family & Relationships',
    description: 'Shared family experiences, mentoring, calls, and meaningful quality time.',
    subcategories: ['Family Time', 'Friends', 'Shared Experiences'],
    color: 'rose',
    icon: 'heart',
    defaultSessionMinutes: 40,
    defaultEnergyTier: 'light',
    sortOrder: 6,
  },
  {
    id: 'env_social_civic',
    slug: 'social-civic',
    name: 'Social & Civic Engagement',
    description: 'Community leadership, political/civic initiatives, coordination, and public outreach.',
    subcategories: ['Civic Initiative', 'Outreach', 'Community Coordination'],
    color: 'teal',
    icon: 'globe',
    defaultSessionMinutes: 40,
    defaultEnergyTier: 'moderate_focus',
    sortOrder: 7,
  },
  {
    id: 'env_health',
    slug: 'health-lifestyle',
    name: 'Health & Lifestyle',
    description: 'Exercise, mobility, sleep hygiene, nutrition, and recovery rituals.',
    subcategories: ['Workout', 'Walk / Cardio', 'Recovery', 'Meal Prep'],
    color: 'lime',
    icon: 'activity',
    defaultSessionMinutes: 30,
    defaultEnergyTier: 'light',
    sortOrder: 8,
  },
  {
    id: 'env_admin',
    slug: 'administration-personal-tasks',
    name: 'Administration & Personal Tasks',
    description: 'Errands, finances, paperwork, scheduling logistics, and quick inbox cleanups.',
    subcategories: ['Finance', 'Logistics', 'Inbox', 'Errands'],
    color: 'slate',
    icon: 'clipboard-list',
    defaultSessionMinutes: 25,
    defaultEnergyTier: 'low_energy',
    sortOrder: 9,
  },
];

export function createSeedEnvironmentCategories(ownerId: string): EnvironmentCategory[] {
  return DEFAULT_ENVIRONMENT_CATEGORIES.map((seed) => ({
    ...seed,
    ownerId,
    isDefaultSeed: true,
    archived: false,
  }));
}

export function mapLegacyCategoryToEnvironmentId(legacyCategory?: string): string {
  switch ((legacyCategory || '').toLowerCase()) {
    case 'reading':
      return 'env_reading';
    case 'skills':
      return 'env_personal_dev';
    case 'business':
      return 'env_business';
    case 'civic':
      return 'env_social_civic';
    case 'personal':
      return 'env_family';
    case 'health':
      return 'env_health';
    default:
      return 'env_admin';
  }
}

export function inferEnvironmentIdForTask(input: {
  environmentCategoryId?: string;
  category?: string;
  title?: string;
}): string {
  if (input.environmentCategoryId && input.environmentCategoryId.trim()) {
    return input.environmentCategoryId.trim();
  }
  const title = (input.title || '').toLowerCase();
  if (/\b(code|api|app|bug|deploy|typescript|react|python|software|dev)\b/.test(title)) {
    return 'env_technology';
  }
  if (/\b(exam|assignment|lecture|course|university|class|midterm|quiz|semester)\b/.test(title)) {
    return 'env_education';
  }
  if (/\b(fabricode|tara|collection|campaign|marketing|launch|brand|sales|ad)\b/.test(title)) {
    return 'env_business';
  }
  if (/\b(book|chapter|read|pages|research|paper)\b/.test(title)) {
    return 'env_reading';
  }
  if (/\b(family|friend|dinner|call mom|parents|trip|gift)\b/.test(title)) {
    return 'env_family';
  }
  if (/\b(civic|community|volunteer|meeting|outreach|club)\b/.test(title)) {
    return 'env_social_civic';
  }
  if (/\b(gym|workout|run|walk|exercise|yoga|sleep|doctor)\b/.test(title)) {
    return 'env_health';
  }
  return mapLegacyCategoryToEnvironmentId(input.category);
}

export function mapLegacyEnergyToTier(energy?: string): EnergyTier {
  switch ((energy || '').toLowerCase()) {
    case 'high':
    case 'deep_focus':
      return 'deep_focus';
    case 'balanced':
    case 'moderate_focus':
      return 'moderate_focus';
    case 'light':
      return 'light';
    case 'low':
    case 'low_energy':
      return 'low_energy';
    default:
      return 'moderate_focus';
  }
}

export function normalizePriorityTier(priority?: string): ContextPriorityTier {
  switch ((priority || '').toLowerCase()) {
    case 'critical':
      return 'critical';
    case 'high':
      return 'high';
    case 'medium':
      return 'medium';
    case 'low':
      return 'low';
    default:
      return 'medium';
  }
}

export const ENERGY_TIER_LABELS: Record<EnergyTier, string> = {
  deep_focus: 'Deep Focus',
  moderate_focus: 'Moderate Focus',
  light: 'Light Energy',
  low_energy: 'Low Energy',
};

export const PRIORITY_TIER_LABELS: Record<ContextPriorityTier, string> = {
  critical: 'Critical',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

export function slugifyCategoryLabel(value: string, fallback = 'item'): string {
  const clean = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return clean || fallback;
}

export function makeSubcategorySeedId(categoryId: string, name: string): string {
  const slug = slugifyCategoryLabel(name, 'sub').replace(/-/g, '_');
  return `sub_${categoryId}_${slug}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

interface SubcategorySeedPreset {
  categoryId: string;
  name: string;
  description: string;
  recurrenceType: RecurrenceType;
  sessionsPerWeek?: number;
  preferredTimeWindows?: SchedulingPreferences['preferredTimeWindows'];
  priority?: ContextPriorityTier;
  customInstructions?: string;
}

const SUBCATEGORY_SPECIAL_PRESETS: readonly SubcategorySeedPreset[] = [
  {
    categoryId: 'env_business',
    name: 'Fabricode',
    description: "Men's fashion brand operations, product design, sourcing, and growth.",
    recurrenceType: 'flexible',
    preferredTimeWindows: ['morning', 'afternoon'],
    priority: 'high',
    customInstructions: 'Keep Fabricode tasks distinct from Tara.',
  },
  {
    categoryId: 'env_business',
    name: 'Tara',
    description: "Women's fashion brand operations, collections, campaigns, and merchandising.",
    recurrenceType: 'flexible',
    preferredTimeWindows: ['afternoon', 'evening'],
    priority: 'high',
    customInstructions: 'Keep Tara tasks completely separate from Fabricode.',
  },
  {
    categoryId: 'env_reading',
    name: 'Tafseer',
    description: 'Deep Quranic Tafseer study and reflection sessions.',
    recurrenceType: 'odd_dates',
    preferredTimeWindows: ['early_morning', 'morning'],
    priority: 'high',
  },
  {
    categoryId: 'env_personal_dev',
    name: 'English Vocabulary',
    description: 'Daily spaced-repetition English vocabulary retention practice.',
    recurrenceType: 'daily',
    preferredTimeWindows: ['early_morning', 'morning'],
    priority: 'medium',
  },
  {
    categoryId: 'env_education',
    name: 'Academic Study',
    description: 'University lectures, core coursework, and exam preparation.',
    recurrenceType: 'selected_weekdays',
    preferredTimeWindows: ['morning', 'afternoon'],
    priority: 'high',
  },
];

export function createSeedSubcategories(
  ownerId: string,
  categories?: EnvironmentCategory[]
): SubcategoryEntity[] {
  const sourceCats: Array<{
    id: string;
    color: EnvironmentColorToken;
    icon: string;
    subcategories: string[];
  }> =
    categories && categories.length > 0
      ? categories.map((c) => ({
          id: c.id,
          color: c.color,
          icon: c.icon,
          subcategories: c.subcategories,
        }))
      : DEFAULT_ENVIRONMENT_CATEGORIES.map((c) => ({
          id: c.id,
          color: c.color,
          icon: c.icon,
          subcategories: [...c.subcategories],
        }));

  const seeds: SubcategoryEntity[] = [];
  const seenKeys = new Set<string>();

  for (const cat of sourceCats) {
    const names = Array.from(
      new Set([
        ...cat.subcategories,
        ...SUBCATEGORY_SPECIAL_PRESETS.filter((p) => p.categoryId === cat.id).map((p) => p.name),
      ])
    );

    names.forEach((rawName, idx) => {
      const name = rawName.trim().slice(0, 80);
      if (!name) return;
      const key = `${cat.id}::${name.toLowerCase()}`;
      if (seenKeys.has(key)) return;
      seenKeys.add(key);

      const preset = SUBCATEGORY_SPECIAL_PRESETS.find(
        (p) => p.categoryId === cat.id && p.name.toLowerCase() === name.toLowerCase()
      );
      const recurrenceType: RecurrenceType = preset?.recurrenceType ?? 'flexible';
      const id = makeSubcategorySeedId(cat.id, name);

      seeds.push({
        id,
        ownerId,
        categoryId: cat.id,
        name,
        slug: slugifyCategoryLabel(name, 'subcategory'),
        description: preset?.description || `${name} sessions`,
        icon: cat.icon,
        color: cat.color,
        sortOrder: idx + 1,
        recurrenceType,
        recurrenceConfig:
          recurrenceType === 'selected_weekdays'
            ? { weekdays: [0, 1, 2, 3, 4] }
            : recurrenceType === 'weekly_frequency'
            ? { sessionsPerWeek: preset?.sessionsPerWeek ?? 3 }
            : {},
        ...(preset?.preferredTimeWindows
          ? {
              schedulingPreferences: {
                preferredTimeWindows: preset.preferredTimeWindows,
                preferenceSource: 'subcategory_default',
              },
            }
          : {}),
        priority: preset?.priority ?? 'medium',
        status: 'active',
        ...(preset?.customInstructions ? { customInstructions: preset.customInstructions } : {}),
        isDefaultSeed: true,
        legacySeedKey: `${cat.id}__${slugifyCategoryLabel(name)}`,
      });
    });
  }

  return seeds;
}

export function resolveSubcategoryForItem(params: {
  subcategoryId?: string;
  subcategoryName?: string;
  categoryId?: string;
  subcategories: SubcategoryEntity[];
}): SubcategoryEntity | undefined {
  if (!params.subcategories || params.subcategories.length === 0) return undefined;
  if (params.subcategoryId) {
    const byId = params.subcategories.find((s) => s.id === params.subcategoryId);
    if (byId) return byId;
  }
  const normalizedName = (params.subcategoryName || '').trim().toLowerCase();
  if (!normalizedName) return undefined;
  if (params.categoryId) {
    const exactScoped = params.subcategories.find(
      (s) => s.categoryId === params.categoryId && s.name.trim().toLowerCase() === normalizedName
    );
    if (exactScoped) return exactScoped;
  }
  return params.subcategories.find((s) => s.name.trim().toLowerCase() === normalizedName);
}

