/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {Dialect} from '../dialect';
import {MalloyCompileError} from './malloy_compile_error';
import type {
  BuildID,
  PrepareResultOptions,
  RelationBinding,
  RelationBindingKey,
  RelationBindingOrigin,
  RelationMap,
  RelationMapEntry,
  SourceDef,
  SourceID,
} from './malloy_types';
import {snapshotRelationSQL} from './relation_snapshot';

/**
 * One part of a key, with `\` written `\\` and `:` written `\:`, so the
 * `:` between parts is never ambiguous: connection `a:b` with name `c` and
 * connection `a` with name `b:c` give different keys. Every key helper below
 * escapes each part this way, so a host builds keys with the helpers, never
 * by hand.
 */
function keyPart(part: string): string {
  return part.replace(/[\\:]/g, c => `\\${c}`);
}

/** The key that binds a named source, and the sources derived from it. */
export function sourceBindingKey(sourceID: SourceID): RelationBindingKey {
  return `source:${keyPart(sourceID)}`;
}

/** The key that binds a persistent source by its BuildID (`buildManifest`). */
export function buildBindingKey(buildId: BuildID): RelationBindingKey {
  return `build:${keyPart(buildId)}`;
}

/**
 * The key that binds a `table()` relation under every source that reads it.
 * `tablePath` is the canonical path, as it appears in the source's
 * `tablePath` (for DuckDB, a file path is single-quoted).
 */
export function tableBindingKey(
  connection: string,
  tablePath: string
): RelationBindingKey {
  return `table:${keyPart(connection)}:${keyPart(tablePath)}`;
}

/** The key that binds a `virtual()` relation (`virtualMap`). */
export function virtualBindingKey(
  connection: string,
  name: string
): RelationBindingKey {
  return `virtual:${keyPart(connection)}:${keyPart(name)}`;
}

/**
 * The keys that can bind this relation and need no SQL to compute, most
 * specific first: `source:` its own sourceID, then each of its `ancestors`
 * nearest first, then `table:` for a `table()` relation or `virtual:` for a
 * virtual one. A persistable source's `build:` key sits between the
 * `source:` keys and the end, and is computed from its SQL only when the
 * map has `build:` entries or a strict rule (see `lookupRelation`).
 *
 * Everything here is read from the relation's own IR, so the answer is the
 * same wherever the relation is reached: a FROM, a join, a `%{ }` embed, or
 * a model that imported it.
 */
export function relationBindingKeys(sd: SourceDef): RelationBindingKey[] {
  return [...sourceKeys(sd), ...kindKeys(sd)];
}

export function sourceKeys(sd: SourceDef): RelationBindingKey[] {
  const ids: SourceID[] = [];
  for (const id of [sd.sourceID, ...(sd.ancestors ?? [])]) {
    if (id !== undefined && !ids.includes(id)) ids.push(id);
  }
  return ids.map(sourceBindingKey);
}

export function kindKeys(sd: SourceDef): RelationBindingKey[] {
  if (sd.type === 'table')
    return [tableBindingKey(sd.connection, sd.tablePath)];
  if (sd.type === 'virtual') return [virtualBindingKey(sd.connection, sd.name)];
  return [];
}

export interface RelationBindingHit extends RelationMapEntry {
  key: RelationBindingKey;
}

/**
 * The one relation map for these options: `virtualMap` entries under
 * `virtual:` keys, `buildManifest` entries under `build:` keys, then every
 * `relationBindings` entry, which wins a key either legacy option also
 * supplies. The map's `onMissingBuild` rule is the option when given, else
 * `'refuse'` for a strict manifest, else `'live'`; `'refuse'` sets `strict`.
 *
 * Built once per set of options and carried on the options, so a nested
 * compile reuses it; a spread that replaces one of the four inputs
 * (as `BuildTarget.buildSQL` adds a manifest) is rebuilt.
 */
export function relationMapOf(
  opts: PrepareResultOptions | undefined
): RelationMap {
  const inputs: RelationMap['inputs'] = [
    opts?.relationBindings,
    opts?.virtualMap,
    opts?.buildManifest,
    opts?.onMissingBuild,
  ];
  const carried = opts?.relationMap;
  if (carried && carried.inputs.every((input, i) => input === inputs[i])) {
    return carried;
  }
  const entries = new Map<RelationBindingKey, RelationMapEntry>();
  const put = (
    key: RelationBindingKey,
    binding: RelationBinding,
    from: RelationBindingOrigin
  ) => entries.set(key, {binding, from});
  for (const [connection, names] of opts?.virtualMap ?? []) {
    for (const [name, tablePath] of names) {
      put(
        virtualBindingKey(connection, name),
        {kind: 'table', tablePath},
        'virtualMap'
      );
    }
  }
  const manifest = opts?.buildManifest;
  for (const [buildId, entry] of Object.entries(manifest?.entries ?? {})) {
    put(
      buildBindingKey(buildId),
      {kind: 'table', tablePath: entry.tableName},
      'buildManifest'
    );
  }
  for (const [key, binding] of opts?.relationBindings ?? []) {
    put(key, binding, 'relationBindings');
  }
  let hasBuildEntries = false;
  for (const key of entries.keys()) {
    if (key.startsWith('build:')) {
      hasBuildEntries = true;
      break;
    }
  }
  // An explicit rule wins over the manifest's `strict` flag.
  const onMissingBuild =
    opts?.onMissingBuild ?? (manifest?.strict ? 'refuse' : 'live');
  return {
    entries,
    strict:
      onMissingBuild === 'refuse'
        ? {
            loadError: manifest?.loadError,
            rule:
              opts?.onMissingBuild === undefined ? 'strict' : 'onMissingBuild',
            manifest: manifest !== undefined,
          }
        : undefined,
    hasBuildEntries,
    inputs,
  };
}

/** `opts` carrying its normalized map, so every relation below reads it. */
export function withRelationMap(
  opts: PrepareResultOptions
): PrepareResultOptions {
  const map = relationMapOf(opts);
  return map === opts.relationMap ? opts : {...opts, relationMap: map};
}

/** The first of `keys` with an entry in the map. */
export function firstHit(
  map: RelationMap,
  keys: RelationBindingKey[]
): RelationBindingHit | undefined {
  for (const key of keys) {
    const entry = map.entries.get(key);
    if (entry !== undefined) return {key, ...entry};
  }
  return undefined;
}

/**
 * Only `virtual:` entries enter a BuildID, as `virtualMap` entries always
 * have: they decide what a virtual source *is*. Every other kind chooses
 * which stored copy answers, which a content key must not depend on.
 */
export function virtualBindingsOnly(
  bindings: PrepareResultOptions['relationBindings']
): PrepareResultOptions['relationBindings'] {
  if (bindings === undefined) return undefined;
  const kept = [...bindings].filter(([key]) => key.startsWith('virtual:'));
  return kept.length > 0 ? new Map(kept) : undefined;
}

/** The fields each kind of binding may carry. */
const BINDING_FIELDS = new Map<unknown, string[]>([
  ['table', ['kind', 'tablePath', 'snapshot']],
  ['live', ['kind']],
  ['refused', ['kind', 'message']],
]);

/** A binding as a host may actually send it, before it is checked. */
interface UncheckedBinding {
  kind?: unknown;
  tablePath?: unknown;
  message?: unknown;
  snapshot?: unknown;
}

/** The SQL a bound relation reads from. */
export interface BoundRelation {
  sql: string;
  /** `sql` is a bare table path, not a parenthesized subquery */
  isTable: boolean;
}

/**
 * Apply a `table` or `refused` binding. Returns undefined for `live`, which
 * the caller answers with the relation's own definition. An entry that is
 * not one of the three kinds, or lacks what its kind needs, is
 * `runtime-relation-binding-invalid`: a malformed entry never reads as live.
 */
export function boundRelationSQL(
  hit: RelationBindingHit,
  sd: SourceDef,
  dialect: Dialect
): BoundRelation | undefined {
  const {key} = hit;
  const invalid = (why: string) =>
    new MalloyCompileError(
      `relationBindings entry '${key}' ${why}`,
      'runtime-relation-binding-invalid',
      sd.location
    );
  // Host data, typed or not: check the shape before trusting it.
  const raw: unknown = hit.binding;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw invalid(`is ${JSON.stringify(raw)}; expected a binding object.`);
  }
  const binding = raw as UncheckedBinding;
  const allowed = BINDING_FIELDS.get(binding.kind);
  const extra = allowed && Object.keys(raw).filter(f => !allowed.includes(f));
  if (extra && extra.length > 0) {
    throw invalid(
      `is ${binding.kind}, which does not take ${extra.join(', ')}.`
    );
  }
  switch (binding.kind) {
    case 'live':
      if (sd.type === 'virtual') {
        throw invalid(
          `is live, but virtual source '${sd.name}' has no definition of ` +
            'its own to read.'
        );
      }
      return undefined;
    case 'refused': {
      const {message} = binding;
      if (typeof message !== 'string' || message === '') {
        throw invalid('is refused, but has no message.');
      }
      throw new MalloyCompileError(
        message,
        // A strict manifest's refusal keeps the code it has always had.
        hit.from === 'buildManifest'
          ? 'runtime-manifest-strict-miss'
          : 'runtime-relation-refused',
        sd.location
      );
    }
    case 'table': {
      const {tablePath} = binding;
      if (hit.from === 'buildManifest') {
        // Checked against every dialect where the manifest is loaded, and
        // never per dialect here: unchanged from before the map.
        return {sql: tablePath as string, isTable: true};
      }
      if (
        hit.from === 'relationBindings' &&
        (typeof tablePath !== 'string' || tablePath === '')
      ) {
        throw invalid('is a table, but has no tablePath.');
      }
      const checked = dialect.sqlValidateTableName(tablePath as string);
      if (!checked.ok || checked.canonical !== tablePath) {
        const reason = checked.ok
          ? `use the canonical path ${checked.canonical}`
          : checked.error;
        if (hit.from === 'virtualMap' && sd.type === 'virtual') {
          throw new MalloyCompileError(
            `virtualMap entry '${sd.connection}.${sd.name}' ` +
              `has table path ${JSON.stringify(tablePath)}, which is not a ` +
              `canonical table path for ${dialect.name}: ${reason}`,
            'runtime-virtual-map-invalid',
            sd.location
          );
        }
        throw invalid(
          `has table path ${JSON.stringify(tablePath)}, which is not a ` +
            `canonical table path for ${dialect.name}: ${reason}`
        );
      }
      if (binding.snapshot === undefined) {
        return {sql: tablePath as string, isTable: true};
      }
      return {
        sql: snapshotRelationSQL(
          key,
          tablePath as string,
          binding.snapshot,
          sd,
          dialect
        ),
        isTable: false,
      };
    }
    default:
      throw invalid(
        `has kind ${JSON.stringify(binding.kind)}; expected 'table', ` +
          "'live' or 'refused'."
      );
  }
}
