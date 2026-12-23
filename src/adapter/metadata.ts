import type { EntityMetadata } from 'typeorm';
import type { ColumnMetadata } from 'typeorm/metadata/ColumnMetadata';
import type { RelationMetadata } from 'typeorm/metadata/RelationMetadata';
import { CoreConfigurationError, defineModel, getModelOptions } from '../core/index';
import type {
  ColumnDefinition,
  MetadataPort,
  ModelDefinition,
  ModelRef,
  ModelSource,
  PivotDefinition,
  RelationDefinition,
} from '../core/index';
import { contractName, describeColumn } from './columns';
import type { TableColumn } from './columns';
import type { TypeOrmConnections } from './connections';
import { staticOptions } from './statics';
import { throughRelations } from './through';

/** A table a statement can use, resolved from the metadata and never from a request. */
export interface Table {
  readonly target: Function | string;
  readonly metadata?: EntityMetadata;
  column(name: string): TableColumn;
}

type SourceRelation = ModelSource['relations'][string];

/** Builds the core's definitions from TypeORM's `EntityMetadata`, once per entity. */
export class TypeOrmMetadata implements MetadataPort {
  private readonly definitions = new Map<ModelRef, ModelDefinition>();
  private readonly tables = new Map<EntityMetadata, Table>();

  constructor(private readonly connections: TypeOrmConnections) {}

  describe(ref: ModelRef): ModelDefinition {
    const known = this.definitions.get(ref);
    if (known) return known;
    const fromStatics = staticOptions(ref);
    const declared = getModelOptions(ref);
    const options = {
      ...fromStatics,
      ...declared,
      hidden: [...(fromStatics.hidden ?? []), ...(declared.hidden ?? [])],
    };
    const { connection, metadata } = this.connections.ownerOf(ref, options.connection);
    const definition = defineModel(this.source(ref, connection, metadata), (target) => this.describe(target), options);
    this.definitions.set(ref, definition);
    return definition;
  }

  tableOf(model: ModelDefinition): Table {
    return this.table(model.connection, this.connections.ownerOf(model.ref, model.connection).metadata);
  }

  pivotOf(relation: RelationDefinition): { pivot: PivotDefinition; table: Table } {
    const { pivot } = relation;
    if (!pivot) throw new CoreConfigurationError(`Relation '${relation.name}' has no pivot.`);
    const metadata = pivot.ref
      ? this.connections.ownerOf(pivot.ref, pivot.connection).metadata
      : this.connections
          .get(pivot.connection)
          .entityMetadatas.find(({ tableName, schema }) => tableName === pivot.table && (!pivot.schema || schema === pivot.schema));
    if (metadata) return { pivot, table: this.table(pivot.connection, metadata) };
    const column = (name: string): TableColumn => ({ name, databaseName: name, type: 'unknown', zoned: false, exact: false });
    return { pivot, table: { target: pivot.schema ? `${pivot.schema}.${pivot.table}` : pivot.table, column } };
  }

  private table(connection: string, metadata: EntityMetadata): Table {
    const known = this.tables.get(metadata);
    if (known) return known;
    const { driver } = this.connections.get(connection);
    const columns = new Map(mapped(metadata).map((column) => [contractName(column), describeColumn(column, driver)]));
    const table: Table = {
      // The junction table of a @ManyToMany has no class: its path identifies it.
      target: metadata.tableType === 'junction' ? metadata.tablePath : metadata.target,
      metadata,
      column(name) {
        const found = columns.get(name);
        if (!found) throw new CoreConfigurationError(`Table ${metadata.tableName} has no column '${name}'.`);
        return found;
      },
    };
    this.tables.set(metadata, table);
    return table;
  }

  private source(ref: ModelRef, connection: string, metadata: EntityMetadata): ModelSource {
    const { driver } = this.connections.get(connection);
    const columns = mapped(metadata).map((column): ColumnDefinition => ({
      name: contractName(column),
      type: describeColumn(column, driver).type,
      nullable: column.isNullable,
      ...(isManagedByDatabase(column) ? { generated: true } : {}),
    }));
    const { createDateColumn, updateDateColumn, deleteDateColumn } = metadata;
    return {
      ref,
      name: metadata.targetName || metadata.name,
      table: metadata.tableName,
      ...(metadata.schema ? { schema: metadata.schema } : {}),
      connection,
      primaryKey: metadata.primaryColumns.map(contractName),
      columns,
      relations: { ...this.relations(connection, metadata), ...this.throughEntities(ref, metadata) },
      ...(deleteDateColumn ? { softDeleteColumn: contractName(deleteDateColumn) } : {}),
      timestamps: [createDateColumn, updateDateColumn].filter((column) => column !== undefined).map(contractName),
      hidden: metadata.columns.filter((column) => !column.isSelect).map(contractName),
    };
  }

  private relations(connection: string, metadata: EntityMetadata): Record<string, SourceRelation> {
    const relations: Record<string, SourceRelation> = {};
    for (const relation of metadata.relations) {
      const described = relation.junctionEntityMetadata
        ? this.junction(connection, relation, relation.junctionEntityMetadata)
        : direct(relation);
      // The core relates by one column; a relation over a composite key is left out.
      if (described) relations[relation.propertyName] = described;
    }
    return relations;
  }

  private junction(connection: string, relation: RelationMetadata, pivot: EntityMetadata): SourceRelation | null {
    const [owner, inverse] = [pivot.ownerColumns, pivot.inverseColumns];
    const [own, other] = relation.isManyToManyOwner ? [owner, inverse] : [inverse, owner];
    const [parent, related] = [own[0], other[0]];
    if (own.length !== 1 || other.length !== 1 || !parent?.referencedColumn || !related?.referencedColumn) return null;
    return {
      kind: 'belongsToMany',
      target: () => relation.inverseEntityMetadata.target,
      localKey: contractName(parent.referencedColumn),
      foreignKey: contractName(related.referencedColumn),
      pivot: {
        table: pivot.tableName,
        ...(pivot.schema ? { schema: pivot.schema } : {}),
        connection,
        parentKey: contractName(parent),
        relatedKey: contractName(related),
      },
    };
  }

  private throughEntities(ref: ModelRef, metadata: EntityMetadata): Record<string, SourceRelation> {
    const [key] = metadata.primaryColumns.map(contractName);
    return Object.fromEntries(
      Object.entries(throughRelations(ref)).map(([name, options]): [string, SourceRelation] => {
        const { parentKey, relatedKey, target } = options;
        const through = options.through();
        const pivot = this.connections.ownerOf(through, getModelOptions(through).connection);
        const hidden = new Set([...(staticOptions(through).hidden ?? []), ...(getModelOptions(through).hidden ?? [])]);
        const attributes = mapped(pivot.metadata)
          .filter((column) => column.isSelect && !column.isPrimary && !isManagedByDatabase(column) && !isManagedDate(column))
          .map(contractName)
          .filter((column) => column !== parentKey && column !== relatedKey && !hidden.has(column));
        const foreignKey = options.foreignKey ?? this.keyOf(target());
        return [
          name,
          {
            kind: 'belongsToMany',
            target,
            localKey: options.localKey ?? key ?? '',
            foreignKey,
            pivot: {
              table: pivot.metadata.tableName,
              ...(pivot.metadata.schema ? { schema: pivot.metadata.schema } : {}),
              connection: pivot.connection,
              ref: through,
              parentKey,
              relatedKey,
              columns: options.columns ?? attributes,
              outputKey: options.as ?? 'pivot',
              ...(options.constraints ? { constraints: options.constraints } : {}),
            },
          },
        ];
      }),
    );
  }

  private keyOf(ref: ModelRef): string {
    const { metadata } = this.connections.ownerOf(ref, getModelOptions(ref).connection);
    const [key] = metadata.primaryColumns;
    if (!key) throw new CoreConfigurationError(`${metadata.name} has no primary key.`);
    return contractName(key);
  }
}

function direct(relation: RelationMetadata): SourceRelation | null {
  const owning = relation.isManyToOne || relation.isOneToOneOwner;
  const joins = (owning ? relation : relation.inverseRelation)?.joinColumns ?? [];
  const [join] = joins;
  if (joins.length !== 1 || !join?.referencedColumn) return null;
  const [holder, referenced] = [contractName(join), contractName(join.referencedColumn)];
  return {
    kind: owning ? 'belongsTo' : relation.isOneToMany ? 'hasMany' : 'hasOne',
    target: () => relation.inverseEntityMetadata.target,
    localKey: owning ? holder : referenced,
    foreignKey: owning ? referenced : holder,
  };
}

/** Columns with a place in the table and a name a client may use. */
function mapped(metadata: EntityMetadata): ColumnMetadata[] {
  return metadata.columns.filter((column) => !column.isVirtualProperty && !(column.isVirtual && !column.relationMetadata && metadata.tableType !== 'junction'));
}

function isManagedByDatabase(column: ColumnMetadata): boolean {
  return column.isGenerated || column.isVersion || column.asExpression !== undefined || !column.isInsert || !column.isUpdate;
}

function isManagedDate(column: ColumnMetadata): boolean {
  return column.isCreateDate || column.isUpdateDate || column.isDeleteDate;
}
