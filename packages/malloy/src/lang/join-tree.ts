/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  ActiveJoin,
  FieldDef,
  FieldUsage,
  FieldUsageEntry,
} from '../model/malloy_types';
import {fieldUsageFrom, isJoined, isSourceDef} from '../model/malloy_types';
import {pathToKey} from '../model/utils';

/** How a join's `on`, and its `on` with its `where:`, read. */
export interface JoinReads {
  /** The field usage of the join's `on`, rooted at the segment's source. */
  on(path: string[]): FieldUsage;
  /** The field usage of the join's `on` and `where:`. */
  onAndWhere(path: string[]): FieldUsage;
  /** The usage of a computed field, record or dimension at `path`. */
  computed(path: string[]): FieldUsage;
}

/**
 * Builds the segment's join tree from its active joins, in the order the SQL
 * writes them, and decides how each is written.
 *
 * A join with joins of its own matches or doesn't as one unit: where it
 * doesn't, its own joins are unmatched too. It is written flat, as one join
 * after another, when that gives the same rows, and otherwise as a unit,
 * inside parentheses with them. It is a unit when
 * - one of its own joins is not proved unmatched wherever it is
 *   (`unmatchedWithParent`, `inner-joins.ts`),
 * - its `on` or `where:` reads one of its own joins or arrays, or
 * - a join's `on` or `where:` reads one of its arrays: a computed array has
 *   elements even where the join holding it is unmatched, so it is unnested
 *   inside that join's unit.
 *
 * Any other array beneath a unit is unnested after the outermost unit, so that
 * unnesting it cannot decide whether the unit matched.
 */
export function buildJoinTree(
  activeJoins: ActiveJoin[],
  lookup: (path: string[]) => FieldDef | undefined,
  reads: JoinReads
): ActiveJoin[] {
  const key = (path: string[]) => pathToKey('join', path);
  const typeOf = (path: string[]) => lookup(path)?.type;
  const present = new Set(activeJoins.map(j => key(j.path)));
  // The nearest join or array above `path` the SQL writes: a record is a
  // column of what holds it, and is not written.
  const writtenParent = (path: string[]): string[] | undefined => {
    for (let i = path.length - 1; i > 0; i--) {
      const above = path.slice(0, i);
      if (present.has(key(above)) && typeOf(above) !== 'record') {
        return above;
      }
    }
    return undefined;
  };
  const isUnitCandidate = (path: string[]) => {
    const def = lookup(path);
    return def !== undefined && isSourceDef(def) && isJoined(def);
  };
  const beneath = (path: string[], above: string[]) =>
    path.length > above.length && above.every((p, i) => path[i] === p);

  const children = new Map<string, ActiveJoin[]>();
  for (const j of activeJoins) {
    const parent = writtenParent(j.path);
    if (parent !== undefined) {
      const k = key(parent);
      children.set(k, [...(children.get(k) ?? []), j]);
    }
  }
  const ownJoins = (path: string[]) =>
    (children.get(key(path)) ?? []).filter(c => typeOf(c.path) !== 'record');

  // The first join whose `on` or `where:` reads each array, or one in it.
  const arrayReader = new Map<string, string[]>();
  for (const j of activeJoins) {
    if (!isUnitCandidate(j.path)) continue;
    for (const read of pathsRead(reads.onAndWhere(j.path), lookup, reads)) {
      for (let i = 1; i <= read.length; i++) {
        const p = read.slice(0, i);
        if (
          typeOf(p) === 'array' &&
          present.has(key(p)) &&
          !arrayReader.has(key(p))
        ) {
          arrayReader.set(key(p), j.path);
        }
      }
    }
  }
  // The join holding an array: the nearest written join above it which is
  // not an array.
  const holderOf = (path: string[]): string[] | undefined => {
    let above = writtenParent(path);
    while (above !== undefined && typeOf(above) === 'array') {
      above = writtenParent(above);
    }
    return above;
  };
  const holdsReadArray = new Set<string>();
  for (const arrayKey of arrayReader.keys()) {
    const array = activeJoins.find(j => key(j.path) === arrayKey);
    const holder = array && holderOf(array.path);
    if (holder !== undefined) holdsReadArray.add(key(holder));
  }

  const isUnit = (j: ActiveJoin): boolean => {
    if (!isUnitCandidate(j.path) || ownJoins(j.path).length === 0) {
      return false;
    }
    return (
      ownJoins(j.path).some(
        c => typeOf(c.path) !== 'array' && !c.unmatchedWithParent
      ) ||
      pathsRead(reads.onAndWhere(j.path), lookup, reads).some(p =>
        beneath(p, j.path)
      ) ||
      holdsReadArray.has(key(j.path))
    );
  };

  const build = (j: ActiveJoin, inUnit: boolean): ActiveJoin => {
    const out: ActiveJoin = {...j};
    const unit = isUnit(j);
    if (unit) out.unit = true;
    if (
      isUnitCandidate(j.path) &&
      pathsRead(reads.on(j.path), lookup, reads).some(p => beneath(p, j.path))
    ) {
      out.onReadsItsJoins = true;
    }
    const parent = writtenParent(j.path);
    if (typeOf(j.path) === 'array' && !(parent && typeOf(parent) === 'array')) {
      const reader = arrayReader.get(key(j.path));
      if (reader !== undefined && inUnit) {
        out.readBy = reader;
      } else if (reader === undefined && inUnit) {
        out.afterUnit = true;
      }
    }
    const mine = children.get(key(j.path));
    if (mine !== undefined) {
      out.joins = mine.map(c => build(c, inUnit || unit));
    }
    return out;
  };
  return activeJoins
    .filter(j => writtenParent(j.path) === undefined)
    .map(j => build(j, false));
}

/**
 * The paths of the joins, arrays and records `usage` reads, directly or
 * through a computed field or record. A path ending at a join reads that join;
 * an array named whole is a column of what holds it, so only a read of its
 * elements reads the array.
 */
function pathsRead(
  usage: FieldUsage,
  lookup: (path: string[]) => FieldDef | undefined,
  reads: JoinReads
): string[][] {
  const found: string[][] = [];
  const seen = new Set<string>();
  // A record is a column of what holds it.
  const written = (path: string[]) => {
    let p = path;
    while (p.length > 0 && lookup(p)?.type === 'record') p = p.slice(0, -1);
    return p;
  };
  const visit = (u: FieldUsageEntry) => {
    const k = `${pathToKey('field', u.path)}:${u.inPlaceDepth ?? ''}`;
    if (seen.has(k)) return;
    seen.add(k);
    found.push(
      written(
        u.path.slice(0, u.inPlaceDepth === undefined ? -1 : -u.inPlaceDepth)
      )
    );
    for (let i = 1; i <= u.path.length; i++) {
      const prefix = u.path.slice(0, i);
      const def = lookup(prefix);
      if (def === undefined) break;
      if (i === u.path.length && isJoined(def) && def.type !== 'array') {
        found.push(written(prefix));
      }
      if (
        def.type === 'record' ||
        def.type === 'array' ||
        i === u.path.length
      ) {
        reads.computed(prefix).forEach(visit);
      }
    }
  };
  usage.forEach(visit);
  return found;
}

/** The field usage of a computed field or record, rooted where it is. */
export function computedUsage(
  def: FieldDef | undefined,
  path: string[],
  reroot: (at: string[], usage: FieldUsage) => FieldUsage
): FieldUsage {
  if (def === undefined || isSourceDef(def) || !('refSummary' in def)) {
    return [];
  }
  return reroot(path.slice(0, -1), fieldUsageFrom(def.refSummary));
}
