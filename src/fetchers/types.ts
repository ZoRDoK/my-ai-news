import type { sourceTypeEnum, SourceConfig } from '../db/schema';

export type SourceType = typeof sourceTypeEnum.enumValues[number];

/** Uniform outcome of a source refresh; the worker only consumes `count`. */
export interface RefreshResult {
  count: number;
}

/** Polymorphic dispatch contract for feed sources: one implementation per
 *  source type. Adding a source type means adding a refresher and an entry
 *  in ./index — never editing the worker's control flow. */
export interface SourceRefresher {
  readonly sourceType: SourceType;
  refresh(source: SourceConfig): Promise<RefreshResult>;
}
