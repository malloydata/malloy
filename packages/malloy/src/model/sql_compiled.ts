/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  Expr,
  GivenID,
  GivenUsage,
  PrepareResultOptions,
  RelationBindings,
  RelationMap,
  SQLSourceDef,
  SQLPhraseSegment,
  PersistableSourceDef,
  Query,
  SourceDef,
  VirtualMap,
} from './malloy_types';
import {
  isPersistableSourceDef,
  isSegmentSQL,
  isSegmentSource,
  safeRecordGet,
} from './malloy_types';
import {mkBuildID} from './source_def_utils';
import {MalloyCompileError} from './malloy_compile_error';
import {getDialect} from '../dialect';
import type {RelationBindingHit} from './relation_bindings';
import {
  boundRelationSQL,
  buildBindingKey,
  firstHit,
  kindKeys,
  relationMapOf,
  sourceKeys,
  virtualBindingsOnly,
} from './relation_bindings';

/**
 * Callback type for compiling a Query to SQL.
 * opts is optional - omit for "full SQL" (BuildID computation),
 * provide for "run SQL" (with manifest substitution).
 */
export type CompileQueryCallback = (
  query: Query,
  opts?: PrepareResultOptions
) => string;

/**
 * Compile a SQLSourceDef to its final SQL string.
 *
 * If the source has selectSegments (interpolated persistent sources), each segment
 * is expanded by looking up in the manifest or compiling inline.
 *
 * @param src The SQLSourceDef to compile
 * @param opts PrepareResultOptions with buildManifest and connectionDigests
 * @param compileQuery Callback to compile a Query to SQL
 */
export function getCompiledSQL(
  src: SQLSourceDef,
  opts: PrepareResultOptions,
  compileQuery: CompileQueryCallback
): string {
  // If no segments, just return the pre-computed selectStr
  if (!src.selectSegments || src.selectSegments.length === 0) {
    return src.selectStr;
  }

  return expandSQLSegments(src.selectSegments, opts, compileQuery);
}

/** Expand SQL text and interpolations for schema discovery or execution. */
export function expandSQLSegments(
  segments: SQLPhraseSegment[],
  opts: PrepareResultOptions,
  compileQuery: CompileQueryCallback
): string {
  return segments
    .map(segment => expandSegment(segment, opts, compileQuery))
    .join('');
}

/**
 * Expand a single SQLPhraseSegment to SQL.
 */
function expandSegment(
  segment: SQLPhraseSegment,
  opts: PrepareResultOptions,
  compileQuery: CompileQueryCallback
): string {
  // Plain SQL string
  if (isSegmentSQL(segment)) {
    return segment.sql;
  }

  // PersistableSourceDef (sql_select or query_source)
  if (isSegmentSource(segment)) {
    return expandPersistableSource(segment, opts, compileQuery);
  }

  // Query segment
  return expandQuery(segment, opts, compileQuery);
}

/**
 * What a BuildID's SQL is generated under: everything that changes what the
 * SQL computes and that the builder and the compiler can both know.
 *
 * No manifest. A BuildID must not depend on what has already been built, or
 * build order would change the key, so this type cannot carry one;
 * `mkBuildTargets` takes it for the same reason.
 *
 * `virtualMap`, and the `virtual:` entries of `relationBindings`, decide
 * which table a virtual source reads. `resolvedGivens` is the value of every
 * given the SQL reads, supplied or defaulted; both sides produce it through
 * `bindGivens`, so equal values give the same key and different values give
 * different keys.
 */
export interface BuildIdOptions {
  virtualMap?: VirtualMap;
  relationBindings?: RelationBindings;
  resolvedGivens?: Map<GivenID, Expr>;
}

/** Project compile options down to what a BuildID is computed under. */
export function buildIdOptions(opts: PrepareResultOptions): BuildIdOptions {
  return {
    virtualMap: opts.virtualMap,
    relationBindings: virtualBindingsOnly(opts.relationBindings),
    resolvedGivens: opts.resolvedGivens,
  };
}

/**
 * The entry that decides how a base relation is read, from the one relation
 * map (`relationMapOf`). The first key with an entry wins:
 *
 * 1. `source:` its own sourceID, then each ancestor's, nearest first;
 * 2. `build:` its BuildID, for a source marked persistent, when the map has
 *    `build:` entries or a strict rule and the connection has a digest. A
 *    miss under the strict rule is a `refused` entry;
 * 3. `table:` for a `table()` relation;
 * 4. `virtual:` for a virtual relation, where a miss is an error: a virtual
 *    source has no definition of its own to fall back to.
 *
 * Undefined means no entry: the caller reads the relation's own definition.
 */
export function lookupRelation(
  sd: SourceDef,
  opts: PrepareResultOptions | undefined,
  compileQuery: CompileQueryCallback
): RelationBindingHit | undefined {
  const map = relationMapOf(opts);
  const bySource = firstHit(map, sourceKeys(sd));
  if (bySource !== undefined) return bySource;
  if (isPersistableSourceDef(sd)) {
    const byBuild = buildHit(sd, map, opts ?? {}, compileQuery);
    if (byBuild !== undefined) return byBuild;
  }
  const byKind = firstHit(map, kindKeys(sd));
  if (byKind === undefined && sd.type === 'virtual') {
    throw new MalloyCompileError(
      `No virtual-map entry for virtual source '${sd.name}' ` +
        `on connection '${sd.connection}'. ` +
        'Supply the entry in `virtualMap` when compiling or running the model.',
      'runtime-virtual-map-missing',
      sd.location
    );
  }
  return byKind;
}

/**
 * A persistable source's `build:` entry. Its key is the BuildID of the
 * source's SQL under `buildIdOptions`, so only `virtual:` entries reach it.
 */
function buildHit(
  source: PersistableSourceDef,
  map: RelationMap,
  opts: PrepareResultOptions,
  compileQuery: CompileQueryCallback
): RelationBindingHit | undefined {
  const {connectionDigests} = opts;
  if (!source.persistent || !connectionDigests) return undefined;
  if (!map.hasBuildEntries && map.strict === undefined) return undefined;
  const connDigest = safeRecordGet(connectionDigests, source.connection);
  if (connDigest === undefined) return undefined;

  const buildId = mkBuildID(
    connDigest,
    getSourceSQL(source, compileQuery, buildIdOptions(opts))
  );
  const key = buildBindingKey(buildId);
  const hit = firstHit(map, [key]);
  if (hit !== undefined || map.strict === undefined) return hit;

  // `sourceID` is deleted, not inherited, when a source is modified, so it
  // either names this source or is absent. `as` and `extends` survive a
  // modification and would name the base, so neither stands in for it.
  const named = source.sourceID
    ? `Persisted source '${source.sourceID}'`
    : 'Persisted source';
  const perValue =
    givenUsageOfRelation(source).length > 0
      ? ' This source reads givens, and no table was built for the given ' +
        'values this query supplies.'
      : '';
  // The strict-manifest text is unchanged; a rule set by `onMissingBuild`,
  // or with no manifest at all, says so instead of naming a manifest.
  const {loadError, rule, manifest} = map.strict;
  const missing = manifest
    ? `not found in manifest (buildId: ${buildId})`
    : `has no build: entry (buildId: ${buildId})`;
  const why =
    rule === 'strict'
      ? 'strict manifest mode forbids fallback to live compilation.'
      : "onMissingBuild: 'refuse' forbids fallback to live compilation.";
  const base = `${named} ${missing}; ${why}${perValue}`;
  return {
    key,
    binding: {
      kind: 'refused',
      message: loadError ? `${base}\n  ${loadError}` : base,
    },
    from: 'buildManifest',
  };
}

/**
 * The givens a persisted source's SQL reads — the relation, not the source.
 * A `where:` added by `extend` is applied by the query that reads the table,
 * so it is not here, and a given used only there does not split the table by
 * value. Mirrors `getSourceSQL`: what that compiles, this reports on.
 */
export function givenUsageOfRelation(source: PersistableSourceDef): GivenUsage {
  if (source.type === 'query_source') {
    return source.query.givenUsage ?? [];
  }
  return (source.selectSegments ?? []).flatMap(segment => {
    if (isSegmentSQL(segment)) return [];
    if (isSegmentSource(segment)) return givenUsageOfRelation(segment);
    return segment.givenUsage ?? [];
  });
}

/**
 * Expand a PersistableSourceDef as a `%{ }` segment.
 * Always returns a subquery form: (SELECT * FROM table) or (inline SQL)
 */
function expandPersistableSource(
  source: PersistableSourceDef,
  opts: PrepareResultOptions,
  compileQuery: CompileQueryCallback
): string {
  // The relation map decides first, as it does in a FROM clause. A segment
  // has to be usable as a subquery, so a table is wrapped.
  const hit = lookupRelation(source, opts, compileQuery);
  const bound =
    hit && boundRelationSQL(hit, source, getDialect(source.dialect));
  if (bound !== undefined) {
    return bound.isTable ? `(SELECT * FROM ${bound.sql})` : bound.sql;
  }
  return `(${getSourceSQL(source, compileQuery, opts)})`;
}

/**
 * Expand a Query segment.
 */
function expandQuery(
  query: Query,
  opts: PrepareResultOptions,
  compileQuery: CompileQueryCallback
): string {
  // Set isPartialQuery so CTEs aren't used (they can't be nested in subqueries)
  const sql = compileQuery(query, {...opts, isPartialQuery: true});
  return `(${sql})`;
}

/**
 * Get the SQL for a PersistableSourceDef.
 *
 * @param source The persistable source to compile
 * @param compileQuery Callback to compile a Query to SQL
 * @param opts Optional - if provided with manifest, nested sources may be substituted.
 *             Omit for "full SQL" (e.g., when computing BuildID).
 */
export function getSourceSQL(
  source: PersistableSourceDef,
  compileQuery: CompileQueryCallback,
  opts?: PrepareResultOptions
): string {
  if (source.type === 'sql_select') {
    // Recursive call for nested sql_select
    return getCompiledSQL(source, opts ?? {}, compileQuery);
  }

  // query_source - compile the inner query
  return compileQuery(source.query, opts);
}
