/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Dialect} from '../dialect';
import {MalloyCompileError} from './malloy_compile_error';
import type {
  RelationBindingKey,
  RelationSnapshot,
  SourceDef,
} from './malloy_types';

/**
 * The SQL for a bound table read as of a snapshot:
 * `(SELECT * FROM <dialect's snapshot read>)`. Parenthesized so it can stand
 * wherever a table path can: before `AS alias`, inside the join and sampling
 * wrappers, and in a `%{ }` embed.
 */
export function snapshotRelationSQL(
  key: RelationBindingKey,
  tablePath: string,
  snapshot: unknown,
  sd: SourceDef,
  dialect: Dialect
): string {
  const checked = checkedSnapshot(key, snapshot, sd);
  const relation = dialect.sqlTableSnapshot(tablePath, checked);
  if (relation === undefined) {
    throw new MalloyCompileError(
      `relationBindings entry '${key}' reads a snapshot by ` +
        `${Object.keys(checked)[0]}, which ${dialect.name} cannot read.`,
      'runtime-relation-snapshot-unsupported',
      sd.location
    );
  }
  return `(SELECT * FROM ${relation})`;
}

const ISO_INSTANT =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(\.\d{1,6})?(Z|([+-])(\d{2}):?(\d{2}))$/;

/**
 * Check a snapshot, and put a timestamp in the one form every dialect can
 * quote: `YYYY-MM-DD HH:MM:SS[.ffffff]+HH:MM`. A dialect never sees host
 * values that have not passed through here.
 *
 * - Exactly one of `version`, `timestamp`, `offsetSeconds`.
 * - `version` and `offsetSeconds`: an integer >= 0.
 * - `timestamp`: an ISO 8601 instant with a zone, a real calendar date and
 *   time, and at most microsecond precision (what BigQuery and DuckDB keep).
 */
function checkedSnapshot(
  key: RelationBindingKey,
  s: unknown,
  sd: SourceDef
): RelationSnapshot {
  const invalid = (why: string) =>
    new MalloyCompileError(
      `relationBindings entry '${key}' has an invalid snapshot: ${why}`,
      'runtime-relation-binding-invalid',
      sd.location
    );
  const kinds = ['version', 'timestamp', 'offsetSeconds'];
  const given =
    typeof s === 'object' && s !== null
      ? Object.keys(s).filter(k => kinds.includes(k))
      : [];
  if (given.length !== 1 || Object.keys(s as object).length !== 1) {
    throw invalid(
      'expected exactly one of version, timestamp or offsetSeconds'
    );
  }
  const [kind] = given;
  const value = (s as Record<string, unknown>)[kind];
  if (kind === 'version' || kind === 'offsetSeconds') {
    if (
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0
    ) {
      throw invalid(`${kind} must be an integer >= 0`);
    }
    return kind === 'version' ? {version: value} : {offsetSeconds: value};
  }
  const m = typeof value === 'string' ? ISO_INSTANT.exec(value) : null;
  if (m === null || !isRealInstant(m)) {
    throw invalid(
      'timestamp must be an ISO 8601 instant with a zone and at most six ' +
        "fractional digits, such as '2026-01-31T12:00:00Z'"
    );
  }
  const [, y, mo, d, h, mi, sec, fraction = '', zone, sign, zh, zm] = m;
  const offset = zone === 'Z' ? '+00:00' : `${sign}${zh}:${zm}`;
  return {timestamp: `${y}-${mo}-${d} ${h}:${mi}:${sec}${fraction}${offset}`};
}

function isRealInstant(m: RegExpExecArray): boolean {
  const [y, mo, d, h, mi, sec] = m.slice(1, 7).map(Number);
  const daysInMonth = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const zoneOK = m[8] === 'Z' || (Number(m[10]) <= 18 && Number(m[11]) <= 59);
  return (
    mo >= 1 &&
    mo <= 12 &&
    d >= 1 &&
    d <= daysInMonth &&
    h <= 23 &&
    mi <= 59 &&
    sec <= 59 &&
    zoneOK
  );
}
