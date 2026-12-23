import { registerModelOptions } from '../../../src/core/model-options.js';
import type { ColumnDefinition } from '../../../src/core/metadata.js';
import { MemoryAdapter } from './memory-adapter.js';

// Data of RGC's OperListRelationsTest: 12 logs, one of them written by a trashed user.

export class OperLog {}
export class OperLogUser {}
export class OperLogRole {}

const columns = (names: string): ColumnDefinition[] =>
  names.split(' ').map((entry) => {
    const [name = '', type = 'string'] = entry.split(':');
    return { name, type: type as ColumnDefinition['type'], nullable: name !== 'id' };
  });

registerModelOptions(OperLog, { relations: ['user'], aggregates: { '*': ['count'], id: ['count', 'max'] } });
registerModelOptions(OperLogUser, { relations: ['role'], hidden: ['password'] });
registerModelOptions(OperLogRole, { relations: [] });

const belongsTo = (localKey: string, target: () => object) =>
  ({ kind: 'belongsTo', target, localKey, foreignKey: 'id' }) as const;

export function createLogAdapter(): MemoryAdapter {
  const common = { connection: 'main', primaryKey: ['id'] };
  const adapter = new MemoryAdapter(
    [
      {
        ...common,
        ref: OperLog,
        name: 'OperLog',
        table: 'oper_system_logs',
        columns: columns('id:integer user_id:integer role_id:integer action ip_address deleted_at:datetime'),
        softDeleteColumn: 'deleted_at',
        relations: { user: belongsTo('user_id', () => OperLogUser), role: belongsTo('role_id', () => OperLogRole) },
      },
      {
        ...common,
        ref: OperLogUser,
        name: 'OperLogUser',
        table: 'oper_users',
        columns: columns('id:integer role_id:integer email password deleted_at:datetime'),
        softDeleteColumn: 'deleted_at',
        relations: { role: belongsTo('role_id', () => OperLogRole) },
      },
      {
        ...common,
        ref: OperLogRole,
        name: 'OperLogRole',
        table: 'oper_roles',
        columns: columns('id:integer name'),
        relations: {},
      },
    ],
    { main: { dialect: 'postgres' } },
  );
  adapter.seed('main', 'oper_roles', [{ id: 1, name: 'admin' }]);
  adapter.seed('main', 'oper_users', [
    { id: 1, role_id: 1, email: 'admin@eros.test', password: 'x', deleted_at: null },
    { id: 2, role_id: 1, email: 'login-ghost@eros.test', password: 'x', deleted_at: '2026-01-01 00:00:00' },
  ]);
  const actions = [
    ...Array<string>(4).fill('http.admin.auth.login'),
    ...Array<string>(4).fill('auth.login'),
    ...Array<string>(3).fill('http.admin.auth.logout'),
    'profile.update',
  ];
  adapter.seed(
    'main',
    'oper_system_logs',
    actions.map((action, index) => ({
      id: index + 1,
      user_id: index === 11 ? 2 : 1,
      role_id: 1,
      action,
      ip_address: `10.0.0.${index + 1}`,
      deleted_at: null,
    })),
  );
  return adapter;
}
