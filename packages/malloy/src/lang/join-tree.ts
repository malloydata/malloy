/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {ActiveJoin, FieldDef} from '../model/malloy_types';
import {isJoined, isSourceDef} from '../model/malloy_types';
import {pathToKey} from '../model/utils';

/** The joins and arrays a join's `on`, or its `on` and `where:`, read. */
export interface JoinReads {
  on(path: string[]): string[][];
  onAndWhere(path: string[]): string[][];
}

/**
 * `f` applied to every join of `tree`, in the order the SQL writes them, each
 * join's own joins after it.
 */
export function mapJoinTree(
  tree: ActiveJoin[],
  f: (join: ActiveJoin) => ActiveJoin
): ActiveJoin[] {
  return tree.map(join => {
    const mapped = f(join);
    return join.joins ? {...mapped, joins: mapJoinTree(join.joins, f)} : mapped;
  });
}

/**
 * Marks how each join of the segment's join tree is written.
 *
 * Joins are written flat, one after another, as SQL writes them. A joined
 * source is written instead as a unit, inside parentheses with its own joins
 * (`unit`), only where flat SQL can't express it:
 * - it has a `where:`, which goes with the source and all its joins, and a
 *   join beneath it, at any depth, is not proved unmatched wherever the join
 *   above it is (`unmatchedWithParent`, `inner-joins.ts`); or
 * - its own `on` or `where:` reads one of its joins or arrays.
 * An unfiltered join of a join that can match on its own (`on true`,
 * `join_cross`, a declared `inner`) is written flat, and so can affect the
 * rows of the query, as in SQL.
 *
 * An array beneath a unit is unnested inside it when the unit's `on` or
 * `where:`, or a join inside it, reads the array (`readBy`), since the SQL
 * needs it there. Any other is unnested after the outermost unit
 * (`afterUnit`), so that a computed array of an unmatched join keeps its
 * elements, as every computed field of an unmatched join keeps its value.
 */
export function buildJoinTree(
  tree: ActiveJoin[],
  lookup: (path: string[]) => FieldDef | undefined,
  reads: JoinReads
): ActiveJoin[] {
  const typeOf = (path: string[]) => lookup(path)?.type;
  const isJoinedSourcePath = (path: string[]) => {
    const def = lookup(path);
    return def !== undefined && isSourceDef(def) && isJoined(def);
  };
  const beneath = (path: string[], above: string[]) =>
    path.length > above.length && above.every((p, i) => path[i] === p);
  // A record is a column of the join holding it, not one of its joins.
  const ownJoins = (j: ActiveJoin) =>
    (j.joins ?? []).filter(c => typeOf(c.path) !== 'record');
  const readsBeneath = (paths: string[][], j: ActiveJoin) =>
    paths.some(p => beneath(p, j.path));

  const isFiltered = (path: string[]) => {
    const def = lookup(path);
    return (
      def !== undefined && isSourceDef(def) && (def.filterList ?? []).length > 0
    );
  };

  // Whether some join beneath `j` can match where `j` doesn't.
  const matchesOnItsOwnBeneath = (j: ActiveJoin): boolean =>
    ownJoins(j)
      .filter(c => typeOf(c.path) !== 'array')
      .some(c => !c.unmatchedWithParent || matchesOnItsOwnBeneath(c));

  const isUnit = (j: ActiveJoin) =>
    isJoinedSourcePath(j.path) &&
    ownJoins(j).length > 0 &&
    ((isFiltered(j.path) && matchesOnItsOwnBeneath(j)) ||
      readsBeneath(reads.onAndWhere(j.path), j));

  // The arrays a unit, or a join inside it, reads: each with the first join
  // that reads it.
  const arraysReadInside = (unit: ActiveJoin, found: Map<string, string[]>) => {
    const visit = (j: ActiveJoin) => {
      for (const read of reads.onAndWhere(j.path)) {
        for (let i = 1; i <= read.length; i++) {
          const p = read.slice(0, i);
          const k = pathToKey('join', p);
          if (typeOf(p) === 'array' && !found.has(k)) found.set(k, j.path);
        }
      }
      ownJoins(j)
        .filter(c => typeOf(c.path) !== 'array')
        .forEach(visit);
    };
    visit(unit);
  };

  // `readInside` holds the arrays read inside the units this join is in.
  const mark = (
    j: ActiveJoin,
    readInside: Map<string, string[]> | undefined,
    inArray: boolean
  ): ActiveJoin => {
    const {joins, ...rest} = j;
    const out: ActiveJoin = rest;
    let inside = readInside;
    if (isUnit(j)) {
      out.unit = true;
      inside = new Map(readInside);
      arraysReadInside(j, inside);
    }
    if (isJoinedSourcePath(j.path) && readsBeneath(reads.on(j.path), j)) {
      out.onReadsItsJoins = true;
    }
    const isArray = typeOf(j.path) === 'array';
    if (isArray && !inArray && readInside !== undefined) {
      const reader = readInside.get(pathToKey('join', j.path));
      if (reader !== undefined) {
        out.readBy = reader;
      } else {
        out.afterUnit = true;
      }
    }
    if (joins !== undefined) {
      out.joins = joins.map(c => mark(c, inside, isArray));
    }
    return out;
  };
  return tree.map(j => mark(j, undefined, false));
}
