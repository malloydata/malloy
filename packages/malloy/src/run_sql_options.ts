/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {QueryRunStats} from './model/malloy_types';
import type {QueryMetadata} from './query_metadata';

export interface RunSQLOptions {
  rowLimit?: number;
  abortSignal?: AbortSignal;
  /**
   * Optional per-query metadata (a small bag of string-valued properties)
   * attached to the query for the backend's own bookkeeping — applied by the
   * connector according to its capabilities. See {@link QueryMetadata}.
   */
  queryMetadata?: QueryMetadata;
  /**
   * Called once by a streaming read (`runSQLStream`) with what the database
   * reported about the query, such as the bytes it scanned, before the
   * stream ends: a caller iterating the stream has it once its loop
   * finishes. It may come before the caller has read every row, and after a
   * caller that stopped reading early has left its loop. Not called when the
   * stream fails or is aborted, nor by a connection that reports nothing. A
   * callback that throws fails the stream with that error. `runSQL` returns
   * the same in its result's `runStats` and does not call it.
   */
  onRunStats?: (stats: QueryRunStats) => void;
}

export type QueryOptionsReader = RunSQLOptions | (() => RunSQLOptions);
