import type { ObjectLiteral, QueryBuilder, SelectQueryBuilder } from 'typeorm';
import { CoreConfigurationError } from '../core/index';
import type {
  AggregateFunction,
  ConditionNode,
  FilterNode,
  ModelDefinition,
  OrderHop,
  OrderTerm,
  RelationDefinition,
  RelationMetric,
} from '../core/index';
import type { TableColumn } from './columns';
import type { SqlDialect } from './dialects';
import type { Table, TypeOrmMetadata } from './metadata';
import { operand, parameter } from './values';

/** A table inside a statement. Without an alias, as in UPDATE and DELETE, columns stand alone. */
export interface Source {
  readonly model: ModelDefinition;
  readonly table: Table;
  readonly alias: string | null;
}

const COMPARISONS = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' } as const;

/**
 * Turns the core's trees into expressions for one TypeORM query builder. Columns
 * come from the metadata and are escaped by the driver; every value is a bound
 * parameter of the builder. Nothing a client wrote becomes SQL text.
 */
export class SqlCompiler {
  private parameters = 0;
  private aliases = 0;

  constructor(
    private readonly root: QueryBuilder<ObjectLiteral>,
    private readonly metadata: TypeOrmMetadata,
    private readonly dialect: SqlDialect,
  ) {}

  readonly bind = (value: unknown): string => {
    const name = `p${(this.parameters += 1)}`;
    this.root.setParameter(name, parameter(value, this.dialect.name));
    return `:${name}`;
  };

  nextAlias(): string {
    return `t${(this.aliases += 1)}`;
  }

  source(model: ModelDefinition, alias: string | null = this.nextAlias()): Source {
    return { model, table: this.metadata.tableOf(model), alias };
  }

  identifier(alias: string | null, column: TableColumn): string {
    const name = this.root.escape(column.databaseName);
    return alias === null ? name : `${this.root.escape(alias)}.${name}`;
  }

  column(source: Source, name: string): string {
    return this.identifier(source.alias, source.table.column(name));
  }

  // ── Output ──────────────────────────────────────────────────────────────────

  /** The expression a column is selected by: dates and exact numbers as text, with all their digits. */
  output(expression: string, column: TableColumn): string {
    if (column.metadata?.transformer) return expression;
    if (column.type === 'datetime') return this.dialect.dateTimeText(expression, column.zoned);
    if (column.type === 'date') return this.dialect.dateText(expression);
    return column.exact ? this.dialect.decimalText(expression) : expression;
  }

  selected(source: Source, name: string, path?: readonly string[]): string {
    const expression = this.column(source, name);
    return path ? this.dialect.jsonText(expression, path, this.bind) : this.output(expression, source.table.column(name));
  }

  /** An aggregate over a table: as the engine computes it, to sort by, and as text, to return. */
  aggregate(source: Source, name: AggregateFunction, column: string): { value: string; output: (expression: string) => string } {
    if (column === '*') return { value: 'COUNT(*)', output: (expression) => expression };
    const definition = source.table.column(column);
    const expression = this.identifier(source.alias, definition);
    if (name === 'count') return { value: `COUNT(${expression})`, output: (result) => result };
    if (name === 'min' || name === 'max') {
      return { value: `${name.toUpperCase()}(${expression})`, output: (result) => this.output(result, definition) };
    }
    const exact = definition.exact || definition.type === 'integer';
    const argument = exact ? this.dialect.operand(expression, name, definition.type === 'integer') : expression;
    return {
      value: `${name.toUpperCase()}(${argument})`,
      output: (result) => (exact ? this.dialect.decimalText(result) : result),
    };
  }

  /** Correlated aggregate over the rows a relation reaches. */
  metric(parent: Source, metric: RelationMetric): { value: string; output: string } {
    const related = this.source(metric.relation.target());
    const { value, output } = this.aggregate(related, metric.function, metric.column);
    const query = this.related(parent, metric.relation, related, metric.where).select(value).getQuery();
    return { value: query, output: output(query) };
  }

  // ── Order ───────────────────────────────────────────────────────────────────

  order(source: Source, term: OrderTerm, metrics: ReadonlyMap<string, string>): string {
    switch (term.kind) {
      case 'column': {
        const expression = this.column(source, term.column);
        return term.path ? this.dialect.jsonText(expression, term.path, this.bind) : expression;
      }
      case 'metric': {
        const expression = metrics.get(term.alias);
        if (expression === undefined) throw new CoreConfigurationError(`No metric is called '${term.alias}'.`);
        return expression;
      }
      case 'relation':
        return this.relatedValue(source, term.hops, term.column);
    }
  }

  /** Value of the first related row, in key order: a join would repeat the parents. */
  private relatedValue(parent: Source, hops: readonly OrderHop[], column: string): string {
    const [hop, ...rest] = hops;
    if (!hop) return this.column(parent, column);
    const target = this.source(hop.relation.target());
    const query = this.related(parent, hop.relation, target, hop.where).select(this.relatedValue(target, rest, column));
    for (const key of target.model.keyColumns) query.addOrderBy(this.column(target, key), 'ASC');
    return query.limit(1).getQuery();
  }

  // ── Filters ─────────────────────────────────────────────────────────────────

  filter(source: Source, node: FilterNode): string {
    switch (node.kind) {
      case 'constant':
        return node.value ? '1=1' : '1=0';
      case 'group':
        return `(${node.children.map((child) => this.filter(source, child)).join(node.boolean === 'and' ? ' AND ' : ' OR ')})`;
      case 'keys':
        return this.keys(source.alias, source.table.column(node.column), node.values);
      case 'relation':
        return `EXISTS ${this.related(source, node.relation, this.source(node.relation.target()), node.where).select('1').getQuery()}`;
      case 'condition':
        return this.condition(source, node);
    }
  }

  keys(alias: string | null, column: TableColumn, values: readonly unknown[]): string {
    if (values.length === 0) return '1=0';
    const bound = values.map((value) => this.bind(operand(value, column, this.dialect.name)));
    return bound.length === 1
      ? `${this.identifier(alias, column)} = ${bound[0] ?? ''}`
      : `${this.identifier(alias, column)} IN (${bound.join(', ')})`;
  }

  /** Subquery on the rows of `relation` that belong to the row of `parent`. */
  private related(
    parent: Source,
    relation: RelationDefinition,
    target: Source,
    where: FilterNode | null,
  ): SelectQueryBuilder<ObjectLiteral> {
    const query = (this.root as SelectQueryBuilder<ObjectLiteral>).subQuery().withDeleted();
    const from = query.from(target.table.target, target.alias ?? '');
    const local = this.column(parent, relation.localKey);
    const foreign = this.column(target, relation.foreignKey);
    if (relation.pivot) {
      const { pivot, table } = this.metadata.pivotOf(relation);
      const alias = this.nextAlias();
      const linked = [`${this.identifier(alias, table.column(pivot.relatedKey))} = ${foreign}`];
      for (const [name, value] of Object.entries(pivot.constraints ?? {})) {
        linked.push(this.keys(alias, table.column(name), [value]));
      }
      from.innerJoin(table.target, alias, linked.join(' AND '));
      from.where(`${this.identifier(alias, table.column(pivot.parentKey))} = ${local}`);
    } else {
      from.where(`${foreign} = ${local}`);
    }
    return where ? from.andWhere(this.filter(target, where)) : from;
  }

  private condition(source: Source, node: ConditionNode): string {
    const { dialect } = this;
    const definition = source.table.column(node.column);
    const stored = this.identifier(source.alias, definition);
    const inside = node.path !== undefined;
    const column = node.path ? dialect.jsonText(stored, node.path, this.bind) : stored;
    const content = inside || definition.type === 'string' ? column : this.asText(stored, definition);
    const values = (Array.isArray(node.value) ? node.value : [node.value]) as readonly unknown[];
    // What a JSON document holds is compared as text: it has no declared type.
    const value = (index: number): string =>
      this.bind(inside ? String(values[index]) : operand(values[index], definition, dialect.name));
    const pattern = String(values[0]);
    switch (node.operator) {
      case 'eq':
      case 'ne':
      case 'lt':
      case 'lte':
      case 'gt':
      case 'gte':
        return `${column} ${COMPARISONS[node.operator]} ${value(0)}`;
      case 'in':
      case 'notIn':
        return `${column} ${node.operator === 'in' ? 'IN' : 'NOT IN'} (${values.map((_value, index) => value(index)).join(', ')})`;
      case 'between':
        return `(${column} BETWEEN ${value(0)} AND ${value(1)})`;
      case 'notBetween':
        return `(${column} NOT BETWEEN ${value(0)} AND ${value(1)})`;
      case 'isNull':
        return `${column} IS NULL`;
      case 'isNotNull':
        return `${column} IS NOT NULL`;
      case 'date':
      case 'notDate':
        return `${dialect.datePart(column)} ${node.operator === 'date' ? '=' : '<>'} ${this.bind(operand(values[0], { ...definition, type: 'date' }, dialect.name))}`;
      case 'like':
      case 'notLike':
        return dialect.matches(content, pattern, { negate: node.operator === 'notLike', ignore: 'nothing' }, this.bind);
      case 'ilike':
      case 'notIlike':
        return dialect.matches(content, pattern, { negate: node.operator === 'notIlike', ignore: 'case' }, this.bind);
      case 'ilikeUnaccent':
        return dialect.matches(content, pattern, { negate: false, ignore: 'case and accents' }, this.bind);
      case 'regexp':
      case 'notRegexp':
        return dialect.regexp(content, pattern, node.operator === 'notRegexp', this.bind);
    }
  }

  private asText(expression: string, column: TableColumn): string {
    if (column.type === 'datetime') return this.dialect.dateTimeText(expression, column.zoned);
    if (column.type === 'date') return this.dialect.dateText(expression);
    return this.dialect.text(expression);
  }
}
