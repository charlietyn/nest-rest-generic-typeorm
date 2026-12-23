import { equals, isNull, join, keysIn } from './ast.js';
import type { FilterNode } from './ast.js';
import { ValidationFailedException } from './errors.js';
import type { ModelDefinition, ModelRef, RelationDefinition } from './metadata.js';
import type { OrmAdapter } from './ports.js';
import { chunk, isList, isRecord, keyOf, text, uniqueKeys } from './values.js';
import type { Scalar } from './values.js';

/** Conditions by column; a list means "any of". */
export type RuleConditions = Readonly<Record<string, Scalar | readonly Scalar[]>>;

/** Checks one attribute (`tags`, `tags.0.name`) of a payload and returns its messages. */
export type ValidationRule = (
  attribute: string,
  value: unknown,
  data: Readonly<Record<string, unknown>>,
) => string[] | Promise<string[]>;

type ArrayCountScenario = 'onMin' | 'onMax' | 'onBetween' | 'onExact' | 'onNotArray';

export interface ArrayCountOptions {
  min?: number;
  max?: number;
  /** Replaces every message; `messages` replaces one. Tokens: `:attribute`, `:min`, `:max`, `:count`. */
  message?: string;
  messages?: Partial<Record<ArrayCountScenario, string>>;
}

export function arrayCount(options: ArrayCountOptions): ValidationRule {
  const { min, max } = options;
  if (min === undefined && max === undefined) throw new Error('ArrayCount requires at least a min or max value.');
  if (min !== undefined && max !== undefined && min > max) {
    throw new Error(`ArrayCount: min (${min}) cannot be greater than max (${max}).`);
  }
  const items = (count: number): string => (count === 1 ? 'item' : 'items');
  return (attribute, value) => {
    const label = attribute.slice(attribute.lastIndexOf('.') + 1).replace(/_/g, ' ');
    const count = isList(value) ? value.length : isRecord(value) ? Object.keys(value).length : null;
    const answer = (scenario: ArrayCountScenario, fallback: string): string[] => [
      (options.messages?.[scenario] ?? options.message ?? fallback)
        .replaceAll(':attribute', label)
        .replaceAll(':min', text(min))
        .replaceAll(':max', text(max))
        .replaceAll(':count', text(count)),
    ];
    if (count === null) return answer('onNotArray', `The ${label} must be an array.`);
    if (min !== undefined && min === max) {
      return count === min ? [] : answer('onExact', `The ${label} must contain exactly ${min} ${items(min)}.`);
    }
    if (min !== undefined && max !== undefined) {
      const inside = count >= min && count <= max;
      return inside ? [] : answer('onBetween', `The ${label} must contain between ${min} and ${max} items.`);
    }
    if (min !== undefined && count < min) {
      return answer('onMin', `The ${label} must contain at least ${min} ${items(min)}.`);
    }
    return max !== undefined && count > max
      ? answer('onMax', `The ${label} must not exceed ${max} ${items(max)}.`)
      : [];
  };
}

export interface IdsRuleOptions {
  model: ModelRef;
  column?: string;
  conditions?: RuleConditions;
  /** Key of the id when the list holds objects. Default: the column. */
  inputKey?: string;
}

export interface UniqueInArrayOptions {
  model: ModelRef;
  column: string;
  /** Payload key holding the list: `categories` for `categories.*.slug`. */
  arrayKey: string;
  conditions?: RuleConditions;
  /** Key, in each item, of the record that may keep its value. */
  ignoreField?: string;
  /** Ignores trashed rows. */
  excludeTrashed?: boolean;
}

export interface UniqueInPivotOptions {
  /** Model that owns the many-to-many relation. */
  model: ModelRef;
  relation: string;
  /** Owner's key: uniqueness is checked among the records linked to it. */
  owner: unknown;
  column: string;
  excludeTrashed?: boolean;
}

/**
 * Database-backed rules of rest-generic-class. RGC keeps the list of valid ids
 * cached for an hour, which accepts deleted ids and refuses new ones; these
 * always read the current rows, and only the ones asked for.
 */
export class DatabaseRules {
  constructor(private readonly adapter: Pick<OrmAdapter, 'metadata' | 'reads' | 'pivots'>) {}

  /** Every id exists. RGC accepts a list while one id exists; that defect is not reproduced. */
  idsExist(options: IdsRuleOptions): ValidationRule {
    return this.ids(options, null, (missing) => missing);
  }

  /** Every id exists and is not trashed; otherwise the whole list is reported. */
  idsExistNotDeleted(options: IdsRuleOptions & { deletedAtColumn?: string }): ValidationRule {
    const column = options.deletedAtColumn ?? this.adapter.metadata.describe(options.model).softDeleteColumn;
    return this.ids(options, column === undefined ? null : isNull(column), allOrNothing);
  }

  idsExistWithAnyStatus(
    options: IdsRuleOptions & { statuses: readonly Scalar[]; statusColumn?: string },
  ): ValidationRule {
    return this.ids(options, keysIn(options.statusColumn ?? 'status', options.statuses), allOrNothing);
  }

  idsExistWithDateRange(
    options: IdsRuleOptions & { dateColumn: string; startDate?: string; endDate?: string },
  ): ValidationRule {
    const { dateColumn: column, startDate, endDate } = options;
    const range = join('and', [
      startDate === undefined ? null : { kind: 'condition', column, operator: 'gte', value: startDate },
      endDate === undefined ? null : { kind: 'condition', column, operator: 'lte', value: endDate },
    ]);
    return this.ids(options, range, allOrNothing);
  }

  /** The caller supplies the filter the ids must also satisfy. */
  idsMatching(options: IdsRuleOptions & { where: FilterNode }): ValidationRule {
    return this.ids(options, options.where, allOrNothing);
  }

  uniqueCompositeInArray(options: UniqueInArrayOptions): ValidationRule {
    return async (attribute, value, data) => {
      if (value === null || value === undefined || value === '') return [];
      const items = itemsOf(data, options.arrayKey);
      if (isDuplicated(items, options.column, value)) return [duplicated(options, attribute, value)];
      const model = this.adapter.metadata.describe(options.model);
      const ignored = ignoredValue(items, attribute, options);
      const taken = await this.exists(
        model,
        join('and', [
          equals(options.column, value as Scalar),
          conditionsNode(options.conditions),
          options.excludeTrashed && model.softDeleteColumn !== undefined ? isNull(model.softDeleteColumn) : null,
          differs(options.ignoreField, ignored),
        ]),
      );
      return taken ? [alreadyTaken(options, attribute, value)] : [];
    };
  }

  uniqueInPivot(options: UniqueInPivotOptions & { ignore?: unknown }): ValidationRule {
    return async (attribute, value) => {
      if (value === null || value === undefined || value === '') return [];
      const label = attribute.slice(attribute.lastIndexOf('.') + 1).replace(/_/g, ' ');
      return (await this.linked(options, value, options.ignore)) ? [`The ${label} has already been taken.`] : [];
    };
  }

  uniqueInPivotArray(options: UniqueInPivotOptions & { arrayKey: string; ignoreField?: string }): ValidationRule {
    return async (attribute, value, data) => {
      if (value === null || value === undefined || value === '') return [];
      const items = itemsOf(data, options.arrayKey);
      if (isDuplicated(items, options.column, value)) return [duplicated(options, attribute, value)];
      const ignored = ignoredValue(items, attribute, options);
      return (await this.linked(options, value, ignored)) ? [alreadyTaken(options, attribute, value)] : [];
    };
  }

  /** Unique column on update of a list: each item may keep its own value; items without id are skipped. */
  updateArrayUnique(options: UniqueInArrayOptions & { ignoreField: string }): ValidationRule {
    return async (attribute, value, data) => {
      const ignored = ignoredValue(itemsOf(data, options.arrayKey), attribute, options);
      if (ignored === null || ignored === undefined || ignored === '') return [];
      const model = this.adapter.metadata.describe(options.model);
      const where = join('and', [equals(options.column, value as Scalar), differs(options.ignoreField, ignored)]);
      return (await this.exists(model, where))
        ? [`The ${options.column.replace(/_/g, ' ')} has already been taken.`]
        : [];
    };
  }

  private ids(
    options: IdsRuleOptions,
    where: FilterNode | null,
    failing: (missing: readonly unknown[], ids: readonly unknown[]) => readonly unknown[],
  ): ValidationRule {
    return async (_attribute, value) => {
      if (value === null || value === undefined || value === '' || (isList(value) && value.length === 0)) return [];
      const model = this.adapter.metadata.describe(options.model);
      const column = options.column ?? model.primaryKey;
      const ids = extractIds(isList(value) ? value : [value], options.inputKey ?? column);
      if (ids.length === 0) return [`Theres no IDs provided to validate.:${column}`];
      const found = new Set<string>();
      const scope = join('and', [conditionsNode(options.conditions), where]);
      for (const batch of chunk(plausible(model, column, ids), 500)) {
        const rows = await this.adapter.reads.find({
          model,
          columns: [{ column, as: column }],
          where: join('and', [keysIn(column, batch), scope]),
          order: [],
          distinct: true,
        });
        for (const row of rows) found.add(keyOf(row[column]));
      }
      const missing = failing(ids.filter((id) => !found.has(keyOf(id))), ids);
      if (missing.length === 0) return [];
      return [`The following IDs do not exist: ${missing.map(text).join(', ')}${describeConditions(options.conditions)}`];
    };
  }

  private async exists(model: ModelDefinition, where: FilterNode | null): Promise<boolean> {
    return (await this.adapter.reads.count(model, where)) > 0;
  }

  private async linked(options: UniqueInPivotOptions, value: unknown, ignored: unknown): Promise<boolean> {
    const model = this.adapter.metadata.describe(options.model);
    const relation: RelationDefinition | undefined = model.relations[options.relation];
    if (!relation?.pivot) throw new Error(`${model.name}.${options.relation} is not a many-to-many relation.`);
    const target = relation.target();
    const trashed =
      options.excludeTrashed && target.softDeleteColumn !== undefined ? isNull(target.softDeleteColumn) : null;
    const rows = await this.adapter.reads.find({
      model: target,
      columns: [{ column: relation.foreignKey, as: relation.foreignKey }],
      where: join('and', [
        equals(options.column, value as Scalar),
        trashed,
        differs(relation.foreignKey, ignored),
      ]),
      order: [],
    });
    const relatedKeys = uniqueKeys(rows.map((row) => row[relation.foreignKey]));
    if (relatedKeys.length === 0) return false;
    const links = await this.adapter.pivots.links(relation, { parentKeys: [options.owner], relatedKeys, limit: 1 });
    return links.length > 0;
  }
}

/** Runs rules over a payload (`tags.*.name` visits each item) and throws the 406 with every message. */
export async function validateRules(
  data: Readonly<Record<string, unknown>>,
  rules: Readonly<Record<string, readonly ValidationRule[]>>,
): Promise<void> {
  const errors: Record<string, string[]> = {};
  for (const [pattern, checks] of Object.entries(rules)) {
    for (const { attribute, value } of expand(data, pattern)) {
      for (const check of checks) {
        const messages = await check(attribute, value, data);
        if (messages.length) errors[attribute] = [...(errors[attribute] ?? []), ...messages];
      }
    }
  }
  if (Object.keys(errors).length) throw new ValidationFailedException(errors);
}

function expand(data: unknown, pattern: string): { attribute: string; value: unknown }[] {
  let found: { path: string[]; value: unknown }[] = [{ path: [], value: data }];
  for (const segment of pattern.split('.')) {
    found = found.flatMap(({ path, value }) => {
      if (segment === '*') {
        return isList(value) ? value.map((item, index) => ({ path: [...path, String(index)], value: item })) : [];
      }
      return [{ path: [...path, segment], value: isRecord(value) ? value[segment] : undefined }];
    });
  }
  return found.map(({ path, value }) => ({ attribute: path.join('.'), value }));
}

const allOrNothing = (missing: readonly unknown[], ids: readonly unknown[]): readonly unknown[] =>
  missing.length ? ids : [];

export function extractIds(items: readonly unknown[], key = 'id'): unknown[] {
  return uniqueKeys(
    items
      .map((item) => (isRecord(item) ? item[key] : typeof item === 'number' || typeof item === 'string' ? item : null))
      .filter((id) => id !== ''),
  );
}

/** Text that cannot be an integer key would make the database fail instead of answering "missing". */
function plausible(model: ModelDefinition, column: string, ids: readonly unknown[]): unknown[] {
  const type = model.columns.find((candidate) => candidate.name === column)?.type;
  return type === 'integer' ? ids.filter((id) => /^-?\d+$/.test(text(id))) : [...ids];
}

function conditionsNode(conditions: RuleConditions = {}): FilterNode | null {
  return join(
    'and',
    Object.entries(conditions).map(([column, value]) =>
      Array.isArray(value) ? keysIn(column, value as readonly Scalar[]) : equals(column, value as Scalar),
    ),
  );
}

function describeConditions(conditions: RuleConditions = {}): string {
  // A boolean reads as PHP prints it.
  const shown = (value: unknown): string => (typeof value === 'boolean' ? (value ? '1' : '') : text(value));
  const parts = Object.entries(conditions).map(([column, value]) =>
    Array.isArray(value) ? `${column}=[${value.map(shown).join(', ')}]` : `${column}=${shown(value)}`,
  );
  return parts.length ? ` (conditions: ${parts.join(', ')})` : '';
}

function differs(column: string | undefined, value: unknown): FilterNode | null {
  if (column === undefined || value === null || value === undefined) return null;
  return { kind: 'condition', column, operator: 'ne', value: value as Scalar };
}

interface ArrayRule {
  column: string;
  arrayKey: string;
  ignoreField?: string;
}

function itemsOf(data: Readonly<Record<string, unknown>>, key: string): unknown[] {
  const items = data[key];
  return isList(items) ? items : [];
}

function indexOf(attribute: string, arrayKey: string): number | null {
  const [base, index] = [attribute.slice(0, arrayKey.length + 1), attribute.slice(arrayKey.length + 1).split('.')[0]];
  return base === `${arrayKey}.` && index !== undefined && /^\d+$/.test(index) ? Number(index) : null;
}

function ignoredValue(items: readonly unknown[], attribute: string, rule: Omit<ArrayRule, 'column'>): unknown {
  const index = indexOf(attribute, rule.arrayKey);
  const item = index === null ? undefined : items[index];
  return rule.ignoreField !== undefined && isRecord(item) ? item[rule.ignoreField] : null;
}

function isDuplicated(items: readonly unknown[], column: string, value: unknown): boolean {
  return items.filter((item) => isRecord(item) && item[column] === value).length > 1;
}

function position(rule: ArrayRule, attribute: string): string {
  const index = indexOf(attribute, rule.arrayKey);
  return index === null ? attribute : `${rule.arrayKey}[${index}]`;
}

const duplicated = (rule: ArrayRule, attribute: string, value: unknown): string =>
  `The ${rule.column} '${text(value)}' is duplicated in the request at ${position(rule, attribute)}.`;

const alreadyTaken = (rule: ArrayRule, attribute: string, value: unknown): string =>
  `The ${rule.column} '${text(value)}' at ${position(rule, attribute)} has already been taken.`;
