import type { TransactionHandle } from './ports.js';

type Callback = () => void | Promise<void>;

/**
 * After-commit queue for adapters. Open one per outermost transaction and pass
 * it down to joined ones: callbacks run once, after the real commit.
 */
export class CommitQueue {
  private readonly callbacks: Callback[] = [];

  constructor(private readonly onError: (error: unknown) => void = () => undefined) {}

  handle(connection: string, native: unknown): TransactionHandle {
    return { connection, native, afterCommit: (callback) => void this.callbacks.push(callback) };
  }

  /** The data is already committed, so a failing callback is reported, never thrown. */
  async flush(): Promise<void> {
    for (const callback of this.callbacks.splice(0)) {
      try {
        await callback();
      } catch (error) {
        this.onError(error);
      }
    }
  }
}
