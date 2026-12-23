import { CommitQueue } from '../core/index';
import type { TransactionHandle, TransactionPort } from '../core/index';
import type { TypeOrmConnections } from './connections';

/** One query runner, and so one database connection, per outermost transaction. */
export class TypeOrmTransactions implements TransactionPort {
  constructor(
    private readonly connections: TypeOrmConnections,
    private readonly onBackgroundError?: (error: unknown) => void,
  ) {}

  async run<T>(connection: string, work: (tx: TransactionHandle) => Promise<T>, parent?: TransactionHandle): Promise<T> {
    if (parent) {
      if (parent.connection !== connection) throw new Error('A transaction cannot join one of another connection.');
      return work(parent);
    }
    const queue = new CommitQueue(this.onBackgroundError);
    const runner = this.connections.get(connection).createQueryRunner();
    let result: T;
    try {
      await runner.connect();
      await runner.startTransaction();
      try {
        result = await work(queue.handle(connection, runner));
        await runner.commitTransaction();
      } catch (error) {
        // The first error explains the failure; a lost connection also fails to roll back.
        if (runner.isTransactionActive) await runner.rollbackTransaction().catch(() => undefined);
        throw error;
      }
    } finally {
      await runner.release();
    }
    await queue.flush();
    return result;
  }
}
