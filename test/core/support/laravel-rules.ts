import { equals, isNull, join } from '../../../src/core/ast.js';
import type { FilterNode } from '../../../src/core/ast.js';
import { findColumn } from '../../../src/core/metadata.js';
import type { ModelRef } from '../../../src/core/metadata.js';
import { keyValue } from '../../../src/core/operators.js';
import type { OrmAdapter } from '../../../src/core/ports.js';
import { DatabaseRules, validateRules } from '../../../src/core/validation-rules.js';
import type { ValidationRule } from '../../../src/core/validation-rules.js';
import type { RequestValidator, ValidationInput } from '../../../src/core/request-validator.js';
import { isRecord, text } from '../../../src/core/values.js';
import type { Scalar } from '../../../src/core/values.js';

/** What a rule set may depend on. */
export interface RuleContext {
  readonly id: unknown;
  readonly parentId: unknown;
  readonly data: Readonly<Record<string, unknown>>;
  readonly laravel: LaravelRules;
  readonly database: DatabaseRules;
}
export type RuleSet = (context: RuleContext) => Readonly<Record<string, readonly ValidationRule[]>>;
/** Scenario → rules. */
export type ModelRules = Readonly<Record<string, RuleSet>>;

const label = (attribute: string): string => attribute.replace(/_/g, ' ');
const given = (value: unknown): boolean => value !== undefined && value !== null && value !== '';

/** The few Laravel rules the contract's fixtures use, with Laravel's texts. */
export class LaravelRules {
  constructor(private readonly adapter: OrmAdapter) {}

  readonly required: ValidationRule = (attribute, value) =>
    given(value) && !(Array.isArray(value) && value.length === 0) ? [] : [`The ${label(attribute)} field is required.`];

  readonly array: ValidationRule = (attribute, value) =>
    !given(value) || Array.isArray(value) ? [] : [`The ${label(attribute)} must be an array.`];

  readonly integer: ValidationRule = (attribute, value) =>
    !given(value) || /^-?\d+$/.test(text(value)) ? [] : [`The ${label(attribute)} must be an integer.`];

  readonly boolean: ValidationRule = (attribute, value) =>
    !given(value) || [true, false, 0, 1, '0', '1'].includes(value as string)
      ? []
      : [`The ${label(attribute)} field must be true or false.`];

  readonly date: ValidationRule = (attribute, value) =>
    !given(value) || !Number.isNaN(Date.parse(text(value))) ? [] : [`The ${label(attribute)} is not a valid date.`];

  max(limit: number): ValidationRule {
    return (attribute, value) =>
      typeof value === 'string' && value.length > limit
        ? [`The ${label(attribute)} must not be greater than ${limit} characters.`]
        : [];
  }

  /** `id`: the one in the path, for routes whose rules check it. */
  exists(ref: ModelRef, id?: unknown): ValidationRule {
    return async (attribute, given_) => {
      const value = id ?? given_;
      if (!given(value)) return [];
      const model = this.adapter.metadata.describe(ref);
      const where = equals(model.primaryKey, keyValue(model, model.primaryKey, value));
      return (await this.adapter.reads.count(model, where)) ? [] : [`The selected ${label(attribute)} is invalid.`];
    };
  }

  unique(
    ref: ModelRef,
    column: string,
    options: { ignore?: unknown; where?: Readonly<Record<string, unknown>>; active?: boolean } = {},
  ): ValidationRule {
    return async (attribute, value) => {
      if (!given(value)) return [];
      const model = this.adapter.metadata.describe(ref);
      const scope = Object.entries(options.where ?? {}).map(([name, required]): FilterNode => {
        const known = findColumn(model, name);
        return equals(name, given(required) && known ? keyValue(model, name, required) : null);
      });
      const others: FilterNode | null = given(options.ignore)
        ? { kind: 'condition', column: model.primaryKey, operator: 'ne', value: options.ignore as Scalar }
        : null;
      const active = options.active && model.softDeleteColumn !== undefined ? isNull(model.softDeleteColumn) : null;
      const where = join('and', [equals(column, value as Scalar), ...scope, others, active]);
      return (await this.adapter.reads.count(model, where)) ? [`The ${label(attribute)} has already been taken.`] : [];
    };
  }
}

/** Laravel's TrimStrings and ConvertEmptyStringsToNull. */
function clean(value: unknown): unknown {
  if (typeof value === 'string') return value.trim() === '' ? null : value.trim();
  if (Array.isArray(value)) return value.map(clean);
  return isRecord(value) ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, clean(item)])) : value;
}

/** An application's validator: rules by model and scenario. Unknown scenarios have no rules, except lists. */
export class CatalogValidator implements RequestValidator {
  readonly seen: ValidationInput[] = [];
  private readonly laravel: LaravelRules;
  private readonly database: DatabaseRules;

  constructor(
    adapter: OrmAdapter,
    private readonly rules: ReadonlyMap<ModelRef, ModelRules>,
  ) {
    this.laravel = new LaravelRules(adapter);
    this.database = new DatabaseRules(adapter);
  }

  async validate(input: ValidationInput): Promise<unknown> {
    this.seen.push(input);
    const payload = clean(input.payload);
    const { parent, relation } = input;
    if (input.scenario === 'bulk_create' && !relation && !this.rules.get(input.model.ref)?.['bulk_create']) {
      return this.eachItem(input, payload);
    }
    const rules =
      parent && relation !== undefined
        ? this.rules.get(parent.model.ref)?.[`${relation}.${input.scenario}`]
        : this.rules.get(input.model.ref)?.[input.scenario];
    if (!rules) return payload;
    const data = isRecord(payload) ? payload : {};
    await validateRules(data, rules({ id: input.id, parentId: parent?.id ?? input.request.userId, data, laravel: this.laravel, database: this.database }));
    return payload;
  }

  /** A list without rules of its own: every item meets those of a single create. */
  private async eachItem(input: ValidationInput, payload: unknown): Promise<unknown> {
    const lists = isRecord(payload) ? Object.values(payload).filter(Array.isArray) : [payload];
    for (const item of lists.flat() as unknown[]) await this.validate({ ...input, scenario: 'create', payload: item });
    return payload;
  }
}
