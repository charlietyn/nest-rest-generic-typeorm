import type { ModelDefinition } from './metadata.js';
import type { Row } from './values.js';

export type LoadedRelation = LoadedRecord | readonly LoadedRecord[] | null;

/** A row read by the core together with the relations loaded for it, keyed by relation name. */
export class LoadedRecord {
  readonly relations = new Map<string, LoadedRelation>();

  constructor(
    readonly model: ModelDefinition,
    readonly values: Row,
    /** Keys to output; `null` outputs all. Link columns read only to stitch relations stay out. */
    readonly visible: ReadonlySet<string> | null = null,
    /** Pivot values and the key they are output under. */
    readonly pivot: { readonly key: string; readonly values: Row } | null = null,
  ) {}
}
