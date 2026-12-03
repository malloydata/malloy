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
   * Called at most once by a streaming read (`runSQLStream`) with what the
   * database reported about the query, such as the bytes it scanned, before
   * the stream ends: a caller that reads the stream to its end has it once
   * its loop finishes. A driver may call it early, even before the first row
   * (BigQuery and Publisher do), so it can arrive for a stream that later
   * fails or is aborted. A connection that reports nothing never calls it. A
   * callback that throws fails the stream with that error. `runSQL` returns
   * the same in its result's `runStats` and does not call it.
   */
  onRunStats?: (stats: QueryRunStats) => void;
}

export type QueryOptionsReader = RunSQLOptions | (() => RunSQLOptions);
