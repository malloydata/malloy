/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  BooleanFilter,
  NumberFilter,
  StringFilter,
  TemporalFilter,
} from '@malloydata/malloy-filter';
import {
  BooleanFilterExpression,
  NumberFilterExpression,
  StringFilterExpression,
  TemporalFilterExpression,
} from '@malloydata/malloy-filter';
import type {MalloyElement} from './ast';
import type {
  ActiveJoin,
  FieldUsage,
  FieldUsageEntry,
  FieldDef,
  ExistsJoin,
  ExistsTest,
  QuerySegment,
  GivenID,
  GivenUsage,
  PipeSegment,
  RefSummary,
  SourceDef,
  Expr,
  AggregateUngrouping,
  RequiredGroupBy,
  DocumentLocation,
  AnnotationsDef,
  PartitionCompositeDesc,
  FilterCondition,
  StructDef,
} from '../model/malloy_types';
import {givenUsageOfRelation} from '../model/sql_compiled';
import {
  activeName,
  expressionIsScalar,
  fieldUsageFrom,
  givenUsageFrom,
  isAtomic,
  isIndexSegment,
  isJoinable,
  isJoined,
  isQuerySegment,
  isSourceDef,
  isTimeLiteral,
  isTurtle,
  mkRefSummary,
} from '../model/malloy_types';
import {isNotUndefined} from './utils';
import {existsJoinDef, whyExistsRefuses} from './exists-join';
import {joinNeedsRowOf, markInnerJoins} from './inner-joins';
import {pathToKey} from '../model/utils';
import {Annotations} from '../api/foundation/annotation';

type CompositeCouldNotFindFieldError = {
  code: 'could_not_find_field';
  data: {field: FieldUsageEntry};
};

type CompositeError =
  | {code: 'not_a_composite_source'; data: {path: string[]}}
  | CompositeCouldNotFindFieldError
  | {code: 'composite_source_not_defined'; data: {path: string[]}}
  | {code: 'composite_source_not_a_join'; data: {path: string[]}}
  | {code: 'composite_source_is_not_joinable'; data: {path: string[]}}
  | {
      code: 'no_suitable_composite_source_input';
      data: {failures: CompositeFailure[]; path: string[]; usage: FieldUsage};
    };

type CompositeIssue =
  | {
      type: 'join-failed';
      failures: CompositeFailure[];
      path: string[];
      firstUsage: FieldUsageEntry;
    }
  | {type: 'missing-field'; field: FieldUsageEntry}
  | {
      type: 'missing-required-group-by';
      requiredGroupBy: RequiredGroupBy;
    };

interface CompositeFailure {
  source: SourceDef;
  issues: CompositeIssue[];
}

function _resolveCompositeSources(
  path: string[],
  source: SourceDef,
  rootFields: FieldDef[],
  nests: NestLevels | undefined,
  fieldUsage: FieldUsage,
  // for resolving nested composites; the list of sources to try
  sources?: SourceDef[]
):
  | {
      success: SourceDef;
      anyComposites: boolean;
    }
  | {error: CompositeError} {
  // TODO skip all this if the tree doesn't have any composite sources
  let base = {...source};
  let anyComposites = false;
  let joinsProcessed = false;
  const nonCompositeFields = getNonCompositeFields(source);
  const expandedForError = onlyCompositeUsage(
    expandRefUsage({fieldUsage}, rootFields).fieldUsage,
    source.fields
  );
  if (source.type === 'composite') {
    let found = false;
    anyComposites = true;
    const failures: CompositeFailure[] = [];
    // The narrowed source list is either the one given when this function was called,
    // or we construct a new one from the given composite source's input sources.
    const sourcesToTry = sources ?? source.sources;
    // We iterate over the list of narrowed sources;
    overSources: for (const inputSource of sourcesToTry) {
      let failed = false;
      const issues: CompositeIssue[] = [];
      const fail = (issue: CompositeIssue) => {
        issues.push(issue);
        failed = true;
      };
      const abort = () => {
        failures.push({issues, source: inputSource});
      };
      const fieldNames = new Set<string>();
      for (const field of inputSource.fields) {
        if (field.accessModifier !== 'private') {
          fieldNames.add(activeName(field));
        }
      }

      const fieldUsageWithWheres =
        mergeFieldUsage(getFieldUsageFromFilterList(inputSource), fieldUsage) ??
        [];

      const fieldsForLookup = [...nonCompositeFields, ...inputSource.fields];
      const expanded = expandRefUsage(
        {fieldUsage: fieldUsageWithWheres},
        fieldsForLookup
      );
      if (expanded.missingFields.length > 0) {
        // A lookup failed while expanding, which means this source certainly won't work
        for (const missingField of expanded.missingFields) {
          fail({
            type: 'missing-field',
            field: missingField,
          });
        }
      }
      // First point where we abort is if we couldn't expand fields
      if (failed) {
        abort();
        continue overSources;
      }

      const expandedCategorized = categorizeFieldUsage(expanded.fieldUsage);
      const compositeUsageInThisSource = onlyCompositeUsage(
        expandedCategorized.sourceUsage,
        source.fields
      );
      for (const usage of compositeUsageInThisSource) {
        if (usage.path.length > 0 && !fieldNames.has(usage.path[0])) {
          fail({
            type: 'missing-field',
            field: usage,
          });
        }
      }
      // Second point where we abort is if the composite simply is missing fields
      if (failed) {
        abort();
        continue overSources;
      }
      if (
        inputSource.type === 'composite' ||
        inputSource.partitionComposite !== undefined
      ) {
        const resolveInner = _resolveCompositeSources(
          path,
          inputSource,
          genRootFields(rootFields, path, fieldsForLookup, false),
          nests,
          compositeUsageInThisSource,
          inputSource.type === 'composite' ? inputSource.sources : undefined
        );
        if ('error' in resolveInner) {
          // Third point where we abort; if a nested composite failed; we don't call abort() because we want to unnest the failures from
          if (
            resolveInner.error.code === 'no_suitable_composite_source_input'
          ) {
            failures.push(...resolveInner.error.data.failures);
          } else {
            abort();
          }
          continue overSources;
        }
        base = {
          ...resolveInner.success,
          annotations: composeAnnotations(
            base.annotations,
            resolveInner.success.annotations
          ),
        };
      } else {
        base = {
          ...inputSource,
          annotations: composeAnnotations(
            base.annotations,
            inputSource.annotations
          ),
        };
      }
      const fields = [...nonCompositeFields, ...base.fields];
      base = {
        ...base,
        fields,
        arguments: source.arguments,
        filterList: [...(source.filterList ?? []), ...(base.filterList ?? [])],
      };

      const joinError = processJoins(
        path,
        base,
        rootFields,
        nests,
        expandedCategorized
      );
      // Fourth point where we abort: if a join failed
      if (joinError.errors.length > 0) {
        for (const error of joinError.errors) {
          if (error.error.code !== 'no_suitable_composite_source_input') {
            return {error: error.error};
          }
          fail({
            type: 'join-failed',
            failures: error.error.data.failures,
            path: error.error.data.path,
            firstUsage: error.firstUsage,
          });
        }
        abort();
        continue overSources;
      }
      joinsProcessed = true;

      if (nests !== undefined) {
        const rf = genRootFields(rootFields, path, base.fields, false);
        // now finally we can check the required group bys...
        const checkedRequiredGroupBys = _checkRequiredGroupBys(nests, rf);
        if (checkedRequiredGroupBys.length > 0) {
          for (const requiredGroupBy of checkedRequiredGroupBys) {
            fail({
              type: 'missing-required-group-by',
              requiredGroupBy,
            });
          }
        }
      }
      // Last point where we abort
      if (failed) {
        abort();
        continue overSources;
      }
      found = true;
      break;
    }
    if (!found) {
      return {
        error: {
          code: 'no_suitable_composite_source_input',
          data: {failures, usage: expandedForError, path},
        },
      };
    }
  } else if (source.partitionComposite !== undefined) {
    anyComposites = true;
    const expanded = expandRefUsage({fieldUsage}, rootFields).fieldUsage;
    // TODO possibly abort if expanded has missing fields...
    const expandedCategorized = categorizeFieldUsage(expanded);
    const {partitionFilter, issues} = getPartitionCompositeFilter(
      source.partitionComposite,
      expandedCategorized.sourceUsage
    );
    if (issues !== undefined) {
      return {
        error: {
          code: 'no_suitable_composite_source_input',
          data: {
            failures: issues.map(iss => ({source, issues: iss})),
            usage: expanded,
            path,
          },
        },
      };
    }
    base = {
      ...source,
      filterList: [...(source.filterList ?? []), partitionFilter],
    };
  }

  if (!joinsProcessed) {
    const expanded = expandRefUsage(
      {fieldUsage},
      getJoinFields(rootFields, path)
    );
    if (expanded.missingFields.length > 0) {
      return {
        error: {
          code: 'no_suitable_composite_source_input',
          data: {failures: [], usage: expandedForError, path}, // TODO need to determine how to report this error, given the indirect nature.
        },
      };
    }
    const joinResult = processJoins(
      path,
      base,
      rootFields,
      nests,
      categorizeFieldUsage(expanded.fieldUsage)
    );
    if (joinResult.errors.length > 0) {
      return {error: joinResult.errors[0].error};
    }
    anyComposites ||= joinResult.anyComposites;
  }

  return {
    success: base,
    anyComposites,
  };
}

function onlyCompositeUsage(fieldUsage: FieldUsage, fields: FieldDef[]) {
  return fieldUsage.filter(f => {
    try {
      return isCompositeField(lookup(f.path, fields));
    } catch {
      return true;
    }
  });
}

export function getExpandedSegment(
  segment: PipeSegment,
  inputSource: SourceDef,
  logTo?: MalloyElement
): PipeSegment {
  if (segment.type === 'raw') return segment;
  const sourceExtensions = isQuerySegment(segment)
    ? (segment.extendSource ?? [])
    : [];
  const fields = mergeFields(inputSource.fields, sourceExtensions);

  const collectedUngroupings: AggregateUngrouping[] = [];
  let updatedSegment = segment;

  if (isQuerySegment(segment)) {
    // Single walk through query fields
    const updatedQueryFields = segment.queryFields.map(field => {
      if (field.type === 'fieldref') {
        // Just return it - field usage already in segment.fieldUsage
        return field;
      } else if (field.type === 'turtle') {
        if (field.pipeline.length === 0) return field;
        // Process entire turtle pipeline
        const updatedPipeline: PipeSegment[] = [];
        let turtleInput = inputSource; // First stage sees parent's input

        for (const [i, stage] of field.pipeline.entries()) {
          // What a nest's first stage reads, this segment reads.
          const processedStage = getExpandedSegment(
            stage,
            turtleInput,
            i > 0 ? logTo : undefined
          );
          updatedPipeline.push(processedStage);

          if (processedStage.type === 'raw') continue;
          // Collect ungroupings from turtle with adjusted paths
          if (processedStage.expandedUngroupings) {
            const adjusted = processedStage.expandedUngroupings.map(u => ({
              ...u,
              path: [field.name, ...u.path],
            }));
            collectedUngroupings.push(...adjusted);
          }

          turtleInput = processedStage.outputStruct;
        }
        return {...field, pipeline: updatedPipeline};
      } else {
        // Regular fields - only collect ungroupings
        collectedUngroupings.push(...(field.ungroupings || []));
        return field;
      }
    });

    updatedSegment = {...segment, queryFields: updatedQueryFields};

    // A `having:` can read all() or exclude() too
    for (const cond of segment.filterList ?? []) {
      collectedUngroupings.push(...(cond.ungroupings ?? []));
    }
  }

  // Seed for the walker:
  //   - segment.refSummary: everything the segment names directly.
  //   - getFieldUsageFromFilterList(inputSource): field paths in the input
  //     source's `where:` clauses, so the walker can expand them through joins.
  //   - givenUsageOfSource(inputSource): every given the input source needs,
  //     including any hiding inside an embedded Query / SQL segments /
  //     composite branches.
  // Plus segment.alwaysJoins for the walker to unconditionally activate
  // (segment-level direct `join_one:` etc., where activation isn't driven
  // by any field reference).
  const seed = mergeRefSummaries(segment.refSummary, {
    fieldUsage: getFieldUsageFromFilterList(inputSource),
    givenUsage: givenUsageOfSource(inputSource),
  });
  const alwaysJoinNames =
    isQuerySegment(segment) || isIndexSegment(segment)
      ? (segment.alwaysJoins ?? [])
      : [];
  const filters = [
    ...(segment.filterList ?? []),
    ...(inputSource.filterList ?? []),
  ];
  const expanded = expandRefUsage(
    seed,
    fields,
    alwaysJoinNames,
    filters,
    logTo
  );

  if (logTo !== undefined && isQuerySegment(updatedSegment)) {
    // A later stage computes in the timezone of the one before it, which that
    // stage's output doesn't say.
    const inherited = inputSource.type === 'query_result' ? undefined : 'UTC';
    checkNestTimezones(
      updatedSegment,
      updatedSegment.queryTimezone ?? inputSource.queryTimezone ?? inherited,
      fields,
      logTo
    );
  }

  // Merge ungroupings from direct collection and field expansion
  const allUngroupings = [...collectedUngroupings, ...expanded.ungroupings];

  return {
    ...updatedSegment,
    // `activeJoins` has the joins which make the tests.
    expandedFieldUsage: expanded.fieldUsage.map(
      ({existsTest: _existsTest, ...usage}) => usage
    ),
    expandedGivenUsage: expanded.givenUsage,
    activeJoins: expanded.activeJoins,
    expandedUngroupings: allUngroupings,
  };
}

/**
 * A nest computes in its own `timezone:`, but reads the joins of the query it
 * is in, whose exists joins run in that query's: `timezone`, undefined when it
 * isn't known. `fields` are what the query reads, and so what its nests read.
 */
function checkNestTimezones(
  segment: QuerySegment,
  timezone: string | undefined,
  fields: FieldDef[],
  logTo: MalloyElement
) {
  for (const field of segment.queryFields) {
    if (field.type !== 'turtle') continue;
    const [stage] = field.pipeline;
    if (stage === undefined || !isQuerySegment(stage)) continue;
    if (stage.queryTimezone && stage.queryTimezone !== timezone) {
      const {activeJoins} = expandRefUsage(stage.refSummary, fields);
      const hidden = activeJoins.find(j => j.existsJoin)?.existsJoin;
      if (hidden) {
        logTo.logError(
          'exists-timezone',
          `The nest '${activeName(field)}' has its own timezone:, and cannot use exists on a join; put the timezone: on the whole query`,
          {at: field.location ?? hidden.location}
        );
      }
    }
    checkNestTimezones(stage, timezone, fields, logTo);
  }
}

/** Keys of joins (`pathToKey('join', path)`) and of fields. */
type ReadKeys = Set<string>;

interface JoinDependency {
  path: string[];
  dependsOn: ReadKeys;
  /**
   * What the `on` alone reads, fields of the joined source included; or, for
   * a computed record or array, what its expression reads.
   */
  onReads: ReadKeys;
  checked?: boolean;
}

function getJoin(
  jdMap: Record<string, JoinDependency>,
  joinKey: string,
  joinPath: string[]
): JoinDependency {
  if (!jdMap[joinKey]) {
    jdMap[joinKey] = {
      path: joinPath,
      dependsOn: new Set(),
      onReads: new Set(),
    };
  }
  return jdMap[joinKey];
}

/**
 * The joins and arrays `reads` leads to, directly or through computed fields.
 * A record is a column of what holds it, so reading one reads that too, and
 * whatever a computed record reads.
 */
function joinsReadBy(
  reads: ReadKeys,
  dependencies: Record<string, JoinDependency>,
  fieldReads: Record<string, ReadKeys>,
  lookup: (path: string[]) => FieldDef | undefined
): string[][] {
  const found: string[][] = [];
  const seen = new Set<string>();
  const step = (k: string) => {
    if (seen.has(k)) return;
    seen.add(k);
    const join = dependencies[k];
    if (join === undefined) {
      fieldReads[k]?.forEach(step);
    } else if (lookup(join.path)?.type === 'record') {
      join.dependsOn.forEach(step);
      if (join.path.length > 1) {
        step(pathToKey('join', join.path.slice(0, -1)));
      }
    } else {
      found.push(join.path);
    }
  };
  reads.forEach(step);
  return found;
}

/**
 * The order the SQL writes the active joins in: each path with its children
 * right after it. The compiler writes a join or an array with its parent, so
 * order is decided among the children of each parent: a child comes after
 * each sibling which it, or anything beneath it, reads. A record is not
 * written; it is a column of what holds it, so reading a record reads what
 * holds it. Reading something above or beneath yourself sets no order.
 *
 * A right or full join can write a row which has no base row, and an array
 * of the base row has no elements there, so each such array is unnested
 * before the top-level join holding a right or full join, unless it reads
 * that join.
 */
function findActiveJoins(
  dependencies: Record<string, JoinDependency>,
  fieldReads: Record<string, ReadKeys>,
  lookup: (path: string[]) => FieldDef | undefined
): ActiveJoin[] {
  const joinKey = (path: string[]) => pathToKey('join', path);
  const isRecord = (path: string[]) => lookup(path)?.type === 'record';
  // The prefixes of `path` the compiler writes, from the top.
  const written = (path: string[]) =>
    path.map((_, i) => path.slice(0, i + 1)).filter(p => !isRecord(p));
  // The records a written path sits in, below its written parent.
  const recordsAround = (path: string[]) => {
    const records: string[][] = [];
    for (let i = path.length - 1; i > 0 && isRecord(path.slice(0, i)); i--) {
      records.push(path.slice(0, i));
    }
    return records;
  };

  const after = new Map<string, Map<string, string[]>>();
  const addAfter = (path: string[], before: string[]) => {
    const key = joinKey(path);
    const siblings = after.get(key) ?? new Map<string, string[]>();
    siblings.set(joinKey(before), before);
    after.set(key, siblings);
  };
  const isWritten = (join: JoinDependency) => !isRecord(join.path);
  const writtenJoins = Object.values(dependencies).filter(isWritten);
  for (const join of writtenJoins) {
    const mine = written(join.path);
    for (const reader of [join.path, ...recordsAround(join.path)]) {
      const dependsOn = dependencies[joinKey(reader)]?.dependsOn ?? new Set();
      const reads = joinsReadBy(dependsOn, dependencies, fieldReads, lookup);
      for (const read of reads) {
        const theirs = written(read);
        let c = 0;
        while (
          c < mine.length &&
          c < theirs.length &&
          pathEq(mine[c], theirs[c])
        ) {
          c++;
        }
        if (c < mine.length && c < theirs.length) {
          addAfter(mine[c], theirs[c]);
        }
      }
    }
  }

  const reaches = (from: string, to: string, seen = new Set<string>()) => {
    if (from === to) return true;
    if (seen.has(from)) return false;
    seen.add(from);
    for (const next of after.get(from)?.keys() ?? []) {
      if (reaches(next, to, seen)) return true;
    }
    return false;
  };
  const baseArrays = writtenJoins.filter(
    j => written(j.path).length === 1 && lookup(j.path)?.type === 'array'
  );
  for (const join of Object.values(dependencies)) {
    const def = lookup(join.path);
    if (
      def === undefined ||
      !isJoined(def) ||
      (def.matrixOperation !== 'right' && def.matrixOperation !== 'full')
    ) {
      continue;
    }
    const top = written(join.path)[0];
    for (const array of baseArrays) {
      if (!reaches(joinKey(array.path), joinKey(top))) {
        addAfter(top, array.path);
      }
    }
  }

  const sorted: ActiveJoin[] = [];
  const visited = new Set<string>();
  const visiting = new Set<string>();
  const visit = (path: string[]) => {
    const key = joinKey(path);
    if (visited.has(key) || visiting.has(key)) return;
    visiting.add(key);
    if (path.length > 1) visit(path.slice(0, -1));
    for (const before of after.get(key)?.values() ?? []) {
      visit(before);
    }
    visiting.delete(key);
    visited.add(key);
    if (dependencies[key]) sorted.push({path});
  };
  for (const join of Object.values(dependencies)) {
    visit(join.path);
  }

  // The compiler writes each path's children right after it. A record is
  // not written, so what is in it is a child of the record's parent.
  const children = new Map<string, ActiveJoin[]>();
  const tops: ActiveJoin[] = [];
  for (const join of sorted) {
    const parent = written(join.path.slice(0, -1))
      .reverse()
      .find(p => dependencies[joinKey(p)]);
    if (parent === undefined) {
      tops.push(join);
    } else {
      const parentKey = joinKey(parent);
      children.set(parentKey, [...(children.get(parentKey) ?? []), join]);
    }
  }
  const ordered: ActiveJoin[] = [];
  const emit = (join: ActiveJoin) => {
    ordered.push(join);
    children.get(joinKey(join.path))?.forEach(emit);
  };
  tops.forEach(emit);
  return ordered;
}

/**
 * Marks each active join which is a *unit*: a joined source written inside
 * parentheses with every join and array beneath it, so that they match or
 * don't as a whole. A joined source with joins or arrays beneath it is a
 * unit when any of these holds:
 *
 * - It has a `where:`. The filter goes with the source and everything it
 *   joins, so nothing beneath it matches a row the filter removed.
 * - Its own `on` reads into it, through an array's `.each` or one of its own
 *   joins. SQL can't evaluate that `ON` until the array is unnested or the
 *   join is made.
 * - It has an exists join which could match where the source itself doesn't,
 *   since its `on` reads a constant, or a `??`, of the row. The expression
 *   which reads it is about a row which isn't there.
 *
 * Every other join is written flat, after the join above it. Units nest. The
 * query's own source is not an active join, so it is never a unit: its
 * `where:` is the query's.
 */
function markJoinUnits(
  activeJoins: ActiveJoin[],
  dependencies: Record<string, JoinDependency>,
  fieldReads: Record<string, ReadKeys>,
  lookup: (path: string[]) => FieldDef | undefined
): ActiveJoin[] {
  return activeJoins.map((join): ActiveJoin => {
    const {path} = join;
    const def = lookup(path);
    if (def === undefined || !isSourceDef(def)) return join;

    const isBeneath = (other: string[]) =>
      other.length > path.length && pathBegins(other, path);
    // A record is a column of what holds it, not a join
    const holdsJoins = activeJoins.some(
      j => isBeneath(j.path) && lookup(j.path)?.type !== 'record'
    );
    if (!holdsJoins) return join;

    const onReads = dependencies[pathToKey('join', path)].onReads;
    const onReadsItsJoins = joinsReadBy(
      onReads,
      dependencies,
      fieldReads,
      lookup
    ).some(isBeneath);
    const hasWhere = (def.filterList ?? []).length > 0;
    const existsJoinCanMatchAlone = activeJoins.some(
      j =>
        j.existsJoin !== undefined &&
        pathEq(j.path.slice(0, -1), path) &&
        !joinNeedsRowOf(j.existsJoin, path, lookup)
    );
    if (!hasWhere && !onReadsItsJoins && !existsJoinCanMatchAlone) return join;
    return onReadsItsJoins
      ? {...join, unit: true, onReadsItsJoins}
      : {...join, unit: true};
  });
}

/**
 * The first join which the `on` of the exists join at `path` reads, through
 * computed fields and other joins, but can't: one with many rows for a row,
 * which would repeat the row with a test for each, or the exists join itself.
 * The joins it is inside hold the row, and are not looked at.
 */
function forbiddenReadOfExistsJoin(
  path: string[],
  dependencies: Record<string, JoinDependency>,
  fieldReads: Record<string, ReadKeys>,
  lookup: (path: string[]) => FieldDef | undefined
): string[] | undefined {
  const self = pathToKey('join', path);
  const seen = new Set(path.map((_, i) => pathToKey('join', path.slice(0, i))));
  const pending = [...(dependencies[self]?.dependsOn ?? [])];
  for (let key = pending.pop(); key !== undefined; key = pending.pop()) {
    if (seen.has(key)) continue;
    seen.add(key);
    const join = dependencies[key];
    if (join === undefined) {
      pending.push(...(fieldReads[key] ?? []));
      continue;
    }
    const def = lookup(join.path);
    if (key === self || (def && isJoined(def) && def.join !== 'one')) {
      return join.path;
    }
    pending.push(...join.dependsOn);
    if (join.path.length > 1) {
      pending.push(pathToKey('join', join.path.slice(0, -1)));
    }
  }
  return undefined;
}

/**
 * Given a seed `RefSummary` (field usage + given usage referenced directly by
 * the caller), expand to include everything reachable through the join graph:
 *
 *   - field usage: the seed fields plus any field usage on `on:` and `where:`
 *     clauses of joins activated to reach them, recursively.
 *   - given usage: the seed given usage plus the given usage of every
 *     atomic-field def the walker dequeues and every join it activates.
 *
 * @returns An object containing:
 * - `fieldUsage`: The expanded field usage, including usages from necessary joins
 * - `givenUsage`: The expanded given usage, seed plus every traversed def/join
 * - `missingFields`: References to fields which could not be resolved
 * - `activeJoins`: Topologically sorted list of joins needed to resolve these
 *   uses, each marked `inner` when `filters` require it, and `unit` when it
 *   is one (`markJoinUnits`), with its definition when it is an exists join
 *
 * An exists join which can't be made is reported to `logTo`.
 */
function expandRefUsage(
  seed: RefSummary | undefined,
  fields: FieldDef[],
  alwaysJoinNames: string[] = [],
  filters: FilterCondition[] = [],
  logTo?: MalloyElement
): {
  fieldUsage: FieldUsage;
  givenUsage: GivenUsage;
  missingFields: FieldUsage;
  activeJoins: ActiveJoin[];
  ungroupings: AggregateUngrouping[];
} {
  const seen: Record<string, FieldUsageEntry> = {};
  const missingFields: FieldUsage = [];
  const toProcess: FieldUsage = [];
  const activeJoinGraph: Record<string, JoinDependency> = {};
  const fieldReads: Record<string, ReadKeys> = {};
  const existsJoins = new Map<string, ExistsJoin>();
  const testedNames = new Map<string, string>();
  const ungroupings: AggregateUngrouping[] = [];
  const givenUsage: GivenUsage = [];
  const seenGivens = new Set<GivenID>();
  function addGivens(items: GivenUsage): void {
    for (const g of items) {
      if (seenGivens.has(g.id)) continue;
      seenGivens.add(g.id);
      givenUsage.push(g);
    }
  }
  addGivens(givenUsageFrom(seed));

  function mergeIntoSeen(usage: FieldUsageEntry): boolean {
    const key = pathToKey('field', usage.path);
    if (!seen[key]) {
      seen[key] = {...usage};
      return true;
    }
    const existing = seen[key];
    // A path reached weakly, from inside an array query, and also strongly
    // is a strong reference, and is walked again to activate its joins.
    let strengthened = false;
    if (
      existing.inPlaceDepth !== undefined &&
      (usage.inPlaceDepth ?? 0) < existing.inPlaceDepth
    ) {
      if (usage.inPlaceDepth === undefined) {
        delete existing.inPlaceDepth;
      } else {
        existing.inPlaceDepth = usage.inPlaceDepth;
      }
      strengthened = true;
    }
    if (usage.uniqueKeyRequirement) {
      existing.uniqueKeyRequirement = true;
    }
    if (usage.analyticFunctionUse) {
      existing.analyticFunctionUse = true;
    }
    return strengthened;
  }

  // Initialize: mark original inputs and add them to processing queue
  for (const usage of fieldUsageFrom(seed)) {
    mergeIntoSeen(usage);
    toProcess.push(usage);
  }

  // Process the expanding queue
  const fieldNameSpace = buildNamespace(fields);

  // Whatever reads `usage` comes after the join holding it, and, when it is
  // a computed field, after whatever that field reads. A weak reference is
  // held by the join above the array it reads in place, not by the array.
  function addRead(reads: ReadKeys, usage: FieldUsageEntry): void {
    const holder = usage.path.slice(
      0,
      usage.inPlaceDepth === undefined ? -1 : -usage.inPlaceDepth
    );
    if (holder.length > 0) {
      reads.add(pathToKey('join', holder));
    }
    reads.add(pathToKey('field', usage.path));
  }

  // Mark `joinDef` as activated and harvest everything it brings in: its
  // on-clause field usage onto the queue, and its on-clause + filterList
  // given usage into the accumulator. Used both in-loop (joins reached
  // via reference paths) and upfront (always-on segment-level joins).
  function activateJoin(joinDef: FieldDef, joinPath: string[]): void {
    if (!isJoined(joinDef)) return;
    const joinKey = pathToKey('join', joinPath);
    const thisDep = getJoin(activeJoinGraph, joinKey, joinPath);
    if (thisDep.checked) return;
    thisDep.checked = true;
    const joinFieldUsage = getJoinFieldUsage(joinDef, joinPath);
    addGivens(getJoinGivenUsage(joinDef));

    for (const usage of joinFieldUsage) {
      if (mergeIntoSeen(usage)) {
        toProcess.push(usage);
      }
      const isInternalReference =
        usage.path.length === joinPath.length + 1 &&
        pathBegins(usage.path, joinPath);
      if (!isInternalReference) {
        addRead(thisDep.dependsOn, usage);
      }
    }
    for (const usage of getOnFieldUsage(joinDef, joinPath)) {
      addRead(thisDep.onReads, usage);
    }
  }

  // Always-on joins (segment-level direct `join_one:` etc.) are activated
  // unconditionally — no field reference is needed. Compiler-side activation
  // happens via `addAlwaysJoins` in query_query.ts; here we ensure their
  // on-clause field/given usage flows into the expanded summaries.
  for (const joinName of alwaysJoinNames) {
    const joinDef = inNamespace([joinName], fieldNameSpace);
    if (joinDef) activateJoin(joinDef, [joinName]);
  }

  for (let i = 0; i < toProcess.length; i++) {
    const reference = toProcess[i];
    if (reference.path.length === 0) continue;

    if (reference.existsTest) {
      const joinPath = reference.path.slice(0, -1);
      const joinKey = pathToKey('join', joinPath);
      const existsJoin = existsJoins.has(joinKey)
        ? undefined
        : defineExistsJoin(
            joinPath,
            reference.existsTest,
            fieldNameSpace,
            logTo
          );
      if (existsJoin) {
        existsJoins.set(joinKey, existsJoin);
        testedNames.set(
          joinKey,
          [...joinPath.slice(0, -1), reference.existsTest.join].join('.')
        );
      }
    }
    const def = inNamespace(reference.path, fieldNameSpace);
    if (!def) {
      // The exists join of a test which can't be made is reported, not missing.
      if (!reference.existsTest) {
        missingFields.push(reference);
      }
      continue;
    }

    if (isAtomic(def)) {
      const fieldUsage = fieldUsageFrom(def.refSummary);
      addGivens(givenUsageFrom(def.refSummary));
      // Add the atomic field's dependencies to the queue
      const refPath = reference.path.slice(0, -1);
      const reads = (fieldReads[pathToKey('field', reference.path)] ??=
        new Set());
      for (const usage of joinedFieldUsage(refPath, fieldUsage)) {
        // A computed field read in place, inside an array's elements, reads
        // its own fields in place too.
        const inPlace =
          reference.inPlaceDepth === undefined
            ? usage
            : {
                ...usage,
                inPlaceDepth: Math.max(
                  usage.inPlaceDepth ?? 0,
                  reference.inPlaceDepth -
                    1 +
                    usage.path.length -
                    refPath.length
                ),
              };
        addRead(reads, inPlace);
        if (mergeIntoSeen(inPlace)) {
          toProcess.push(inPlace);
        }
      }

      if (def.ungroupings) {
        ungroupings.push(...joinedUngroupings(refPath, def.ungroupings));
      }
    }

    // Track the joins along the path.  A path which ends at a join and carries
    // a unique key requirement is an aggregate computed over that join's rows,
    // which should then include the join's on-clause fields in the field usage.
    // A path which merely names a join-typed value does not. A weak path,
    // from inside an array query, activates only the joins above the array
    // it reads in place.
    const endsInTraversedJoin = reference.uniqueKeyRequirement !== undefined;
    const joinDepth =
      reference.path.length -
      (reference.inPlaceDepth ?? (endsInTraversedJoin ? 0 : 1));
    for (let joinLen = 1; joinLen <= joinDepth; joinLen++) {
      const joinPath = reference.path.slice(0, joinLen);
      const joinDef = inNamespace(joinPath, fieldNameSpace);
      if (!joinDef) break;
      activateJoin(joinDef, joinPath);
    }
  }

  const lookupDef = (path: string[]) => inNamespace(path, fieldNameSpace);
  const activeJoins = markInnerJoins(
    markJoinUnits(
      findActiveJoins(activeJoinGraph, fieldReads, lookupDef).map(j => {
        const existsJoin = existsJoins.get(pathToKey('join', j.path));
        return existsJoin ? {...j, existsJoin} : j;
      }),
      activeJoinGraph,
      fieldReads,
      lookupDef
    ),
    filters,
    lookupDef
  );

  for (const {path, existsJoin} of logTo ? activeJoins : []) {
    if (existsJoin === undefined) continue;
    const read = forbiddenReadOfExistsJoin(
      path,
      activeJoinGraph,
      fieldReads,
      lookupDef
    );
    if (read) {
      const tested = testedNames.get(pathToKey('join', path));
      logTo?.logError(
        'exists-on',
        pathEq(read, path)
          ? `The on: of '${tested}' reads a join whose own on: tests '${tested}' with exists; write that test in the query instead`
          : `'${tested}' cannot be tested with exists, because its on: reads '${read.join('.')}', which can have many rows for one row; compare it with fields which have one`,
        {at: existsJoin.location}
      );
    }
  }

  return {
    fieldUsage: Object.values(seen),
    givenUsage,
    missingFields,
    activeJoins,
    ungroupings,
  };
}

/**
 * Defines the exists join at `path` which makes `test`, in `space`. What it
 * tests is found by name, as whatever a field reads is, so it is the join the
 * query's source has. Without one that can be tested, it isn't defined, and
 * why is reported to `logTo`.
 */
function defineExistsJoin(
  path: string[],
  test: ExistsTest,
  space: Namespace,
  logTo: MalloyElement | undefined
): ExistsJoin | undefined {
  const above = path.slice(0, -1);
  const testedName = [...above, test.join].join('.');
  const tested = inNamespace([...above, test.join], space);
  if (!tested || !isJoined(tested) || !isSourceDef(tested)) {
    logTo?.logError(
      'exists-not-rows',
      `exists tests '${testedName}', which this source does not have as a join`,
      {at: test.at}
    );
    return undefined;
  }
  // It may not be the join the test was written on.
  const refused = whyExistsRefuses(tested);
  if (refused !== undefined) {
    logTo?.logError(
      'exists-not-rows',
      `'${testedName}' cannot be tested with exists, because ${refused}`,
      {at: test.at}
    );
    return undefined;
  }
  const name = path[path.length - 1];
  const join = existsJoinDef(name, test, tested, (structRef, stage) => {
    const pipeline = [getExpandedSegment(stage, structRef, logTo)];
    const givenUsage = computeQueryGivenUsage(pipeline);
    return {type: 'query', structRef, pipeline, givenUsage};
  });
  if (join) {
    const owner = above.reduce((at, hop) => at.nested[hop], space);
    owner.fields[name] = join;
    owner.nested[name] = buildNamespace(join.fields);
  }
  return join;
}

interface CategorizedFieldUsage {
  sourceUsage: FieldUsage;
  joinUsage: {[joinName: string]: FieldUsage};
}

function categorizeFieldUsage(fieldUsage: FieldUsage): CategorizedFieldUsage {
  const categorized: CategorizedFieldUsage = {
    sourceUsage: [],
    joinUsage: {},
  };
  for (const usage of fieldUsage) {
    if (usage.path.length <= 1) {
      categorized.sourceUsage.push(usage);
    } else if (usage.existsTest && usage.path.length === 2) {
      // A field of an exists join of this source, which is never composite
      continue;
    } else {
      const joinName = usage.path[0];
      const pathInJoin = usage.path.slice(1);
      categorized.joinUsage[joinName] ??= [];
      categorized.joinUsage[joinName].push({
        path: pathInJoin,
        at: usage.at,
        ...(usage.existsTest && {existsTest: usage.existsTest}),
      });
    }
  }
  return categorized;
}

function getPartitionCompositePartition(
  partitionComposite: PartitionCompositeDesc,
  fieldUsage: FieldUsage
):
  | {partitionId: string; issues: undefined}
  | {issues: CompositeIssue[][]; partitionId: undefined} {
  const issues: CompositeIssue[][] = [];
  const compositeFieldsUsed = fieldUsage.filter(u =>
    partitionComposite.compositeFields.some(
      f => u.path.length === 1 && u.path[0] === f
    )
  );
  for (const partition of partitionComposite.partitions) {
    const missingFields = compositeFieldsUsed.filter(
      u => u.path.length !== 1 || !partition.fields.includes(u.path[0])
    );
    if (missingFields.length === 0) {
      return {partitionId: partition.id, issues: undefined};
    }
    issues.push(missingFields.map(f => ({type: 'missing-field', field: f})));
  }
  return {
    partitionId: undefined,
    issues,
  };
}

function getPartitionCompositeFilter(
  partitionComposite: PartitionCompositeDesc,
  fieldUsage: FieldUsage
):
  | {partitionFilter: FilterCondition; issues: undefined}
  | {issues: CompositeIssue[][]; partitionFilter: undefined} {
  const {partitionId, issues} = getPartitionCompositePartition(
    partitionComposite,
    fieldUsage
  );
  if (issues !== undefined) return {issues, partitionFilter: undefined};
  const partitionFilter: FilterCondition = {
    node: 'filterCondition',
    code: '',
    expressionType: 'scalar',
    e: {
      node: '=',
      kids: {
        left: {
          node: 'field',
          // TODO validate field exists
          path: [partitionComposite.partitionField],
        },
        right: {
          node: 'stringLiteral',
          literal: partitionId,
        },
      },
    },
  };
  return {partitionFilter, issues: undefined};
}

export function getPartitionCompositeDesc(
  annotations: AnnotationsDef | undefined,
  structDef: StructDef,
  logTo: MalloyElement
): PartitionCompositeDesc | undefined {
  if (annotations === undefined) return undefined;
  const compilerFlags = new Annotations(annotations).parseAsTag('!').tag;
  const partitionCompositeTag = compilerFlags.tag(
    'experimental',
    'partition_composite'
  );
  if (partitionCompositeTag === undefined) return undefined;
  if (structDef.type === 'composite') {
    logTo.logError(
      'invalid-partition-composite',
      'Source is already composite; cannot apply partition composite'
    );
    return undefined;
  }
  const partitionField = partitionCompositeTag.text('partition_field');
  const partitionsTag = partitionCompositeTag.tag('partitions');
  if (partitionField === undefined) {
    logTo.logError(
      'invalid-partition-composite',
      'Partition composite must specify `partition_field`'
    );
    return undefined;
  }
  if (partitionsTag === undefined) {
    logTo.logError(
      'invalid-partition-composite',
      'Partition composite must specify `partitions`'
    );
    return undefined;
  }
  const partitions: {id: string; fields: string[]}[] = [];
  const allFields = new Set<string>();
  const ids = Object.keys(partitionsTag.getProperties());
  for (const id of ids) {
    const partitionTag = partitionsTag.tag(id);
    if (partitionTag === undefined) {
      logTo.logError(
        'invalid-partition-composite',
        `Invalid partition specification for \`${id}\`; must be a tag with property \\fields\``
      );
      return undefined;
    }
    const fields = Object.keys(partitionTag.getProperties());
    allFields.forEach(f => allFields.add(f));
    partitions.push({id, fields});
  }
  for (const field of [partitionField, ...allFields]) {
    const def = structDef.fields.find(f => activeName(f) === field);
    if (def === undefined) {
      logTo.logError(
        'invalid-partition-composite',
        `Composite partition field \`${field}\` not present in source`
      );
    }
  }
  const compositeFields = structDef.fields.map(f => activeName(f));
  return {partitionField, partitions, compositeFields};
}

function composeAnnotations(
  base: AnnotationsDef | undefined,
  slice: AnnotationsDef | undefined
): AnnotationsDef | undefined {
  if (base === undefined) return slice;
  if (slice === undefined) return base;
  const notes = [...(base.notes ?? []), ...(slice.notes ?? [])];
  const blockNotes = [...(base.blockNotes ?? []), ...(slice.blockNotes ?? [])];
  return {
    inherits: composeAnnotations(base.inherits, slice.inherits),
    notes: notes.length === 0 ? undefined : notes,
    blockNotes: blockNotes.length === 0 ? undefined : blockNotes,
  };
}

function mergeFields(...fields: FieldDef[][]): FieldDef[] {
  const fieldsByName: {[name: string]: FieldDef} = {};
  for (const list of fields) {
    for (const field of list) {
      fieldsByName[activeName(field)] = field;
    }
  }
  return Object.values(fieldsByName);
}

function genRootFields(
  rootFields: FieldDef[],
  joinPath: string[],
  fields: FieldDef[],
  replace = true
): FieldDef[] {
  if (joinPath.length === 0) {
    if (replace) return [...fields];
    return mergeFields(rootFields, fields);
  }
  const headJoinName = joinPath[0];
  const fieldsByName: {[name: string]: FieldDef} = {};
  for (const field of rootFields) {
    fieldsByName[activeName(field)] = field;
  }
  const join = fieldsByName[headJoinName];
  if (join === undefined) {
    throw new Error(
      `Could not find \`${headJoinName}\` in root field generation`
    );
  }
  if (!isJoined(join)) {
    throw new Error('Not a join!');
  }
  fieldsByName[headJoinName] = {
    ...join,
    fields: genRootFields(join.fields, joinPath.slice(1), fields, replace),
  };
  return Object.values(fieldsByName);
}

function getJoinFields(rootFields: FieldDef[], joinPath: string[]): FieldDef[] {
  if (joinPath.length === 0) return rootFields;
  const join = lookup(joinPath, rootFields);
  if (!isJoined(join)) {
    throw new Error('Not a join!');
  }
  return join.fields;
}

// Resolves composite sources for the joins of a given `base` source (a resolved source)
// Updating its `fields` list with the resolved joins
// And updating `narrowedJoinedSources` with the narrowed sources for each join
function processJoins(
  path: string[],
  base: SourceDef,
  rootFields: FieldDef[],
  nests: NestLevels | undefined,
  categorizedFieldUsage: CategorizedFieldUsage
): {
  errors: {error: CompositeError; firstUsage: FieldUsageEntry}[];
  anyComposites: boolean;
} {
  let anyComposites = false;
  const fieldsByName: {[name: string]: FieldDef} = {};
  const errors: {error: CompositeError; firstUsage: FieldUsageEntry}[] = [];
  for (const field of base.fields) {
    fieldsByName[activeName(field)] = field;
  }
  for (const [joinName, joinedUsage] of Object.entries(
    categorizedFieldUsage.joinUsage
  )) {
    const newPath = [...path, joinName];
    const join = fieldsByName[joinName];
    if (join === undefined) {
      errors.push({
        error: {
          code: 'composite_source_not_defined',
          data: {path: newPath},
        },
        firstUsage: joinedUsage[0],
      });
      continue;
    }
    if (!isJoined(join)) {
      errors.push({
        error: {
          code: 'composite_source_not_a_join',
          data: {path: newPath},
        },
        firstUsage: joinedUsage[0],
      });
      continue;
    } else if (!isSourceDef(join)) {
      // Non-source join, like an array, skip it (no need to resolve)
      continue;
    }
    const resolved = _resolveCompositeSources(
      newPath,
      join,
      genRootFields(rootFields, path, base.fields),
      nests,
      joinedUsage
    );
    if ('error' in resolved) {
      errors.push({
        error: resolved.error,
        firstUsage: joinedUsage[0],
      });
      continue;
    }
    if (!resolved.anyComposites) {
      continue;
    }
    anyComposites = true;
    if (!isJoinable(resolved.success)) {
      errors.push({
        error: {
          code: 'composite_source_is_not_joinable',
          data: {path: newPath},
        },
        firstUsage: joinedUsage[0],
      });
      continue;
    }
    // The resolved slice replaces the source; how it is joined stays.
    fieldsByName[joinName] = {
      ...resolved.success,
      as: activeName(join),
      location: join.location,
      join: join.join,
      matrixOperation: join.matrixOperation,
      onExpression: join.onExpression,
      refSummary: join.refSummary,
      accessModifier: join.accessModifier,
    };
    base.fields = Object.values(fieldsByName);
  }
  return {anyComposites, errors};
}

type SingleNarrowedCompositeFieldResolution = {
  source: SourceDef;
  nested?: SingleNarrowedCompositeFieldResolution | undefined;
}[];

type NarrowedCompositeFieldResolutionByJoinName = {
  [name: string]: NarrowedCompositeFieldResolution;
};

export interface NarrowedCompositeFieldResolution {
  source: SingleNarrowedCompositeFieldResolution | undefined;
  joined: NarrowedCompositeFieldResolutionByJoinName;
}

function segmentFieldUsage(segment: PipeSegment): FieldUsage {
  return isQuerySegment(segment) || isIndexSegment(segment)
    ? fieldUsageFrom(segment.refSummary)
    : emptyFieldUsage();
}

function getFieldUsageFromFilterList(source: SourceDef) {
  return (source.filterList ?? []).flatMap(filter =>
    fieldUsageFrom(filter.refSummary)
  );
}

export function resolveCompositeSources(
  source: SourceDef,
  segment: PipeSegment
):
  | {sourceDef: SourceDef | undefined; error: undefined}
  | {error: CompositeError; sourceDef: undefined} {
  const fieldUsage = segmentFieldUsage(segment);
  const sourceExtensions = isQuerySegment(segment)
    ? (segment.extendSource ?? [])
    : [];
  const nestLevels = extractNestLevels(segment);
  const fields = mergeFields(source.fields, sourceExtensions);
  const fieldUsageWithWheres =
    mergeFieldUsage(getFieldUsageFromFilterList(source), fieldUsage) ?? [];
  const result = _resolveCompositeSources(
    [],
    source,
    fields,
    nestLevels,
    fieldUsageWithWheres
  );
  if ('success' in result) {
    if (result.anyComposites) {
      return {sourceDef: result.success, error: undefined};
    }
    return {sourceDef: undefined, error: undefined};
  }
  return {sourceDef: undefined, error: result.error};
}

export function fieldUsagePaths(fieldUsage: FieldUsage): string[][] {
  return fieldUsage.map(u => u.path);
}

function dedupPaths(paths: string[][]) {
  const deduped: string[][] = [];
  for (const path of paths) {
    if (!deduped.some(p => pathEq(p, path))) {
      deduped.push(path);
    }
  }
  return deduped;
}

function formatPaths(paths: string[][], combinator = 'and') {
  const deduped = dedupPaths(paths);
  const formattedUsages = deduped.map(fieldUsage =>
    formatFieldUsage(fieldUsage)
  );
  return commaAndList(formattedUsages, combinator);
}

function formatRequiredGroupings(requiredGroupings: RequiredGroupBy[]) {
  return formatPaths(
    requiredGroupings.map(g => g.path),
    'and/or'
  );
}

function commaAndList(strs: string[], combinator = 'and') {
  if (strs.length === 0) {
    return '';
  } else if (strs.length === 1) {
    return strs[0];
  } else if (strs.length === 2) {
    return `${strs[0]} ${combinator} ${strs[1]}`;
  } else {
    return `${strs.slice(0, -1).join(', ')}, ${combinator} ${
      strs[strs.length - 1]
    }`;
  }
}

export function formatFieldUsages(fieldUsage: FieldUsage) {
  return formatPaths(fieldUsage.map(u => u.path));
}

function countFieldUsage(fieldUsage: FieldUsage): number {
  const paths: string[][] = [];
  for (const usage of fieldUsage) {
    if (!paths.some(p => pathEq(p, usage.path))) {
      paths.push(usage.path);
    }
  }
  return paths.length;
}

export function isEmptyFieldUsage(fieldUsage: FieldUsage): boolean {
  return countFieldUsage(fieldUsage) === 0;
}

export function fieldUsageIsPlural(fieldUsage: FieldUsage): boolean {
  return countFieldUsage(fieldUsage) > 1;
}

export function formatFieldUsage(fieldUsage: string[]) {
  return `\`${fieldUsage.join('.')}\``;
}

export function unique<T>(values: T[]): T[] {
  return Array.from(new Set(values));
}

export function mergeFieldUsage(...usages: FieldUsage[]): FieldUsage;
export function mergeFieldUsage(
  ...usages: (FieldUsage | undefined)[]
): FieldUsage | undefined;
export function mergeFieldUsage(
  ...usages: (FieldUsage | undefined)[]
): FieldUsage | undefined {
  const usage: FieldUsage = [];
  for (const oneUsage of usages) {
    if (oneUsage === undefined) continue;
    usage.push(...oneUsage);
  }
  if (usage.length === 0) return undefined;
  return usage;
}

/**
 * Concat-merge of `GivenUsage` arrays. Same shape as `mergeFieldUsage`:
 * undefined inputs are skipped, all-empty result returns undefined,
 * duplicates by id are kept (each carries its own `at` for diagnostics).
 */
export function mergeGivenUsage(
  ...usages: (GivenUsage | undefined)[]
): GivenUsage | undefined {
  const usage: GivenUsage = [];
  for (const oneUsage of usages) {
    if (oneUsage === undefined) continue;
    usage.push(...oneUsage);
  }
  if (usage.length === 0) return undefined;
  return usage;
}

/**
 * Combine N `RefSummary` values into one. Merges both `fieldUsage` and
 * `givenUsage`; when more reference-tracking slots land on `RefSummary`,
 * their merge logic lands here instead of being duplicated at every call
 * site.
 */
export function mergeRefSummaries(
  ...rss: (RefSummary | undefined)[]
): RefSummary | undefined {
  return mkRefSummary({
    fieldUsage: mergeFieldUsage(...rss.map(rs => fieldUsageFrom(rs))),
    givenUsage: mergeGivenUsage(...rss.map(rs => givenUsageFrom(rs))),
  });
}

export function fieldUsageDifference(a: FieldUsage, b: FieldUsage) {
  return a.filter(u1 => !b.some(u2 => pathEq(u1.path, u2.path)));
}

export function emptyFieldUsage(): FieldUsage {
  return [];
}

export function joinedFieldUsage(
  joinPath: string[],
  fieldUsage: FieldUsage
): FieldUsage {
  return fieldUsage.map(u => ({...u, path: [...joinPath, ...u.path]}));
}

export function fieldUsageJoinPaths(fieldUsage: FieldUsage): string[][] {
  const joinPaths: string[][] = [];
  for (const usage of fieldUsage) {
    const joinPath = usage.path.slice(0, -1);
    if (joinPath.length === 0) continue;
    if (!joinPaths.some(j => pathEq(j, joinPath))) {
      joinPaths.push(joinPath);
    }
  }
  return joinPaths;
}

function isCompositeField(fieldDef: FieldDef): boolean {
  return (
    ('e' in fieldDef && fieldDef.e?.node === 'compositeField') ||
    (isJoined(fieldDef) && fieldDef.type === 'composite')
  );
}

function getNonCompositeFields(source: SourceDef): FieldDef[] {
  return source.fields.filter(f => !isCompositeField(f));
}

interface NestLevels {
  fieldsReferencedDirectly: FieldUsage;
  fieldsReferenced: FieldUsage;
  requiredGroupBys: RequiredGroupBy[];
  nested: NestLevels[];
  ungroupings: AggregateUngrouping[];
  singleValueFilters: string[][];
}

function nestLevelsAt(nests: NestLevels, at?: DocumentLocation): NestLevels {
  if (at === undefined) return nests;
  return {
    fieldsReferencedDirectly: fieldUsageAt(nests.fieldsReferencedDirectly, at),
    nested: nests.nested.map(n => nestLevelsAt(n, at)),
    fieldsReferenced: fieldUsageAt(nests.fieldsReferenced, at),
    ungroupings: ungroupingsAt(nests.ungroupings, at),
    requiredGroupBys: requiredGroupBysAt(nests.requiredGroupBys, at) ?? [],
    singleValueFilters: nests.singleValueFilters,
  };
}

function fieldUsageAt(fieldUsage: FieldUsage, at?: DocumentLocation) {
  if (at === undefined) return fieldUsage;
  return fieldUsage.map(f => ({...f, at}));
}

function requiredGroupBysAt(
  requiredGroupBys: RequiredGroupBy[] | undefined,
  at?: DocumentLocation
) {
  if (at === undefined) return requiredGroupBys;
  return requiredGroupBys?.map(r => ({
    ...r,
    fieldUsage: r.fieldUsage ? fieldUsageAt([r.fieldUsage], at)[0] : undefined,
    at,
  }));
}

function joinedRequiredGroupBys(
  joinPath: string[],
  requiredGroupBys: RequiredGroupBy[] | undefined
): RequiredGroupBy[] | undefined {
  return requiredGroupBys?.map(r => ({
    ...r,
    path: [...joinPath, ...r.path],
  }));
}

function ungroupingsAt(
  ungroupings: AggregateUngrouping[],
  at?: DocumentLocation
) {
  if (at === undefined) return ungroupings;
  return ungroupings.map(u => ({
    ...u,
    fieldUsage: fieldUsageAt(u.fieldUsage, at),
    requiresGroupBy: requiredGroupBysAt(u.requiresGroupBy, at),
    at,
  }));
}

function joinedUngroupings(
  joinPath: string[],
  ungroupings: AggregateUngrouping[]
) {
  return ungroupings.map(u => ({
    ...u,
    fieldUsage: joinedFieldUsage(joinPath, u.fieldUsage),
    requiresGroupBy: joinedRequiredGroupBys(joinPath, u.requiresGroupBy),
    path: joinPath, // Set the path to the join path
  }));
}

function extractNestLevels(segment: PipeSegment): NestLevels {
  const fieldsReferencedDirectly: FieldUsage = [];
  const fieldsReferenced: FieldUsage = [];
  const nested: NestLevels[] = [];
  const ungroupings: AggregateUngrouping[] = [];
  const requiredGroupBys: RequiredGroupBy[] = [];
  const singleValueFilters: string[][] = [];

  if (
    segment.type === 'project' ||
    segment.type === 'partial' ||
    segment.type === 'reduce'
  ) {
    for (const field of segment.queryFields) {
      if (field.type === 'fieldref') {
        const usage = {
          path: field.path,
          at: field.at,
        };
        fieldsReferencedDirectly.push(usage);
        fieldsReferenced.push(usage);
      } else if (field.type === 'turtle') {
        const head = field.pipeline[0];
        const nestedLevels = extractNestLevels(head);

        // Check if the nested query has ANY unique key requirements
        let hasNestedUniqueKeyReqs = nestedLevels.fieldsReferenced.some(
          usage => usage.uniqueKeyRequirement
        );

        // Also check the head segment's fieldUsage directly
        if (isQuerySegment(head)) {
          const headFieldUsages = fieldUsageFrom(head.refSummary);
          const hasDirectUniqueKeyReqs = headFieldUsages.some(
            usage => usage.uniqueKeyRequirement
          );
          if (hasDirectUniqueKeyReqs) {
            hasNestedUniqueKeyReqs = true;
          }
        }

        // If the nested query has any unique key requirements, parent needs unique input
        if (hasNestedUniqueKeyReqs) {
          fieldsReferenced.push({
            path: [],
            uniqueKeyRequirement: true,
            at: head.referencedAt,
          });
        }

        const adjustedUngroupings = nestedLevels.ungroupings.map(u => ({
          ...u,
          path: [field.name, ...u.path],
        }));

        nested.push(
          nestLevelsAt(
            {
              ...nestedLevels,
              ungroupings: adjustedUngroupings,
            },
            head.referencedAt
          )
        );
      } else {
        const fieldUsage = fieldUsageFrom(field.refSummary);
        fieldsReferenced.push(...fieldUsage);
        ungroupings.push(...(field.ungroupings ?? []));
        requiredGroupBys.push(...(field.requiresGroupBy ?? []));
      }
    }
    for (const filter of segment.filterList ?? []) {
      ungroupings.push(...(filter.ungroupings ?? []));
      if (!expressionIsScalar(filter.expressionType)) continue;
      const fields = getSingleValueFilterFields(filter.e);
      singleValueFilters.push(...fields);
    }
  }
  const levels = {
    fieldsReferencedDirectly,
    nested,
    fieldsReferenced,
    ungroupings,
    requiredGroupBys,
    singleValueFilters,
  };
  return nestLevelsAt(levels, segment.referencedAt);
}

function getSingleValueFilterFields(filter: Expr): string[][] {
  const fieldPaths: string[][] = [];
  if (filter.node === 'and') {
    fieldPaths.push(...getSingleValueFilterFields(filter.kids.left));
    fieldPaths.push(...getSingleValueFilterFields(filter.kids.right));
  } else if (filter.node === '()') {
    fieldPaths.push(...getSingleValueFilterFields(filter.e));
  } else {
    const path = isSingleValueFilterNode(filter);
    if (path) {
      fieldPaths.push(path);
    }
  }
  return fieldPaths;
}

function isSingleValueFilterNode(e: Expr): string[] | undefined {
  if (e.node === 'filterMatch') {
    if (e.kids.expr.node === 'field') {
      const result = translateFilterExpression(e.dataType, e.kids.filterExpr);

      if (!result) return [];
      if (
        (result.parsed.operator === 'null' && !result.parsed.not) ||
        (result.kind === 'boolean' &&
          ['true', '=false', '=true'].includes(result.parsed.operator) &&
          !result.parsed.not) ||
        (result.kind === 'date' &&
          result.parsed.operator === 'in' &&
          result.parsed.in.moment === 'literal' &&
          result.parsed.in.units === 'day' &&
          !result.parsed.not) ||
        (result.kind === 'timestamp' &&
          result.parsed.operator === 'in' &&
          result.parsed.in.moment === 'literal' &&
          result.parsed.in.units === undefined &&
          !result.parsed.not) ||
        // TODO: handle 'today', 'now', 'yesterday', etc.
        ((result.kind === 'number' || result.kind === 'string') &&
          result.parsed.operator === '=' &&
          result.parsed.values.length === 1 &&
          !result.parsed.not)
      ) {
        return e.kids.expr.path;
      }
    }
  } else if (e.node === '=') {
    if (
      e.kids.left.node === 'field' &&
      (e.kids.right.node === 'true' ||
        e.kids.right.node === 'false' ||
        isTimeLiteral(e.kids.right) ||
        e.kids.right.node === 'numberLiteral' ||
        e.kids.right.node === 'stringLiteral')
    ) {
      return e.kids.left.path;
    }
  } else if (e.node === 'is-null' && e.e.node === 'field') {
    return e.e.path;
  }
}

interface ExpandedNestLevels {
  fieldsReferencedDirectly: FieldUsage;
  requiredGroupBys: RequiredGroupBy[];
  unsatisfiableGroupBys: RequiredGroupBy[];
  nested: ExpandedNestLevels[];
  singleValueFilters: string[][];
  ungroupings: AggregateUngrouping[];
}

function expandRefs(
  nests: NestLevels,
  fields: FieldDef[]
): {result: ExpandedNestLevels; missingFields: FieldUsage | undefined} {
  const newNests: NestLevels[] = [];
  const requiredGroupBys: RequiredGroupBy[] = [...nests.requiredGroupBys];
  const allUngroupings: AggregateUngrouping[] = [...nests.ungroupings];
  const references = [...nests.fieldsReferenced];
  const joinPathsProcessed: string[][] = [];
  const missingFields: FieldUsage = [];
  for (let i = 0; i < references.length; i++) {
    if (references[i].path.length === 0) continue;
    const field = references[i];
    let def: FieldDef;
    try {
      def = lookup(field.path, fields);
    } catch {
      missingFields.push(field);
      continue;
    }
    const joinPath = field.path.slice(0, -1);
    if (isTurtle(def)) {
      const head = def.pipeline[0];
      const nestedLevels = extractNestLevels(head);
      // Update paths for ungroupings in nested turtle
      const adjustedLevels = {
        ...nestedLevels,
        ungroupings: nestedLevels.ungroupings.map(u => ({
          ...u,
          path: field.path, // This IS the correct path to the turtle field
        })),
      };
      newNests.push(adjustedLevels);
      newNests.push(extractNestLevels(head));
    } else if (isAtomic(def)) {
      if (def.requiresGroupBy) {
        for (const requiredGroupBy of def.requiresGroupBy) {
          const path = [...joinPath, ...requiredGroupBy.path];
          try {
            const def = lookup(path, fields);
            if (isCompositeField(def)) continue;
          } catch {
            missingFields.push(field);
            continue;
          }
          requiredGroupBys.push({path, at: field.at, fieldUsage: field});
        }
      }
      if (def.ungroupings) {
        allUngroupings.push(
          ...joinedUngroupings(
            joinPath,
            ungroupingsAt(def.ungroupings, field.at)
          )
        );
      }
      const fieldUsage = fieldUsageFrom(def.refSummary);
      const moreReferences = fieldUsageAt(
        joinedFieldUsage(joinPath, fieldUsage),
        field.at
      ).filter(u1 => !references.some(u2 => pathEq(u1.path, u2.path)));
      references.push(...moreReferences);
    }
    if (field.path.length > 1) {
      if (!joinPathsProcessed.some(p => pathEq(p, joinPath))) {
        joinPathsProcessed.push(joinPath);
        const join = lookup(joinPath, fields);
        const joinFieldUsage = getJoinFieldUsage(join, joinPath);
        references.push(
          ...fieldUsageAt(joinFieldUsage, field.at).filter(
            u1 => !references.some(u2 => pathEq(u1.path, u2.path))
          )
        );
      }
    }
  }
  const unsatisfiableGroupBys: RequiredGroupBy[] = [];
  for (const ungrouping of allUngroupings) {
    const expanded = expandRefs(
      {
        fieldsReferenced: ungrouping.fieldUsage,
        fieldsReferencedDirectly: [],
        ungroupings: [],
        nested: [],
        requiredGroupBys: ungrouping.requiresGroupBy ?? [],
        singleValueFilters: [],
      },
      fields
    );
    missingFields.push(...(expanded.missingFields ?? []));
    for (const field of expanded.result.requiredGroupBys) {
      if (isUngroupedBy(ungrouping, field.path)) {
        unsatisfiableGroupBys.push(field);
      }
    }
  }
  const nested: ExpandedNestLevels[] = [];
  for (const level of [...nests.nested, ...newNests]) {
    const expanded = expandRefs(level, fields);
    missingFields.push(...(expanded.missingFields ?? []));
    nested.push(expanded.result);
    unsatisfiableGroupBys.push(...expanded.result.unsatisfiableGroupBys);
    allUngroupings.push(...expanded.result.ungroupings);
  }
  return {
    result: {
      fieldsReferencedDirectly: nests.fieldsReferencedDirectly,
      requiredGroupBys,
      unsatisfiableGroupBys,
      nested,
      singleValueFilters: nests.singleValueFilters,
      ungroupings: allUngroupings,
    },
    missingFields: missingFields.length > 0 ? missingFields : undefined,
  };
}

function getJoinFieldUsage(join: FieldDef, joinPath: string[]): FieldUsage {
  return (
    mergeFieldUsage(
      // For `fieldUsage` from join `where`s, we need the path including the join name
      joinedFieldUsage(
        joinPath,
        isSourceDef(join) ? getFieldUsageFromFilterList(join) : []
      ),
      getOnFieldUsage(join, joinPath)
    ) ?? []
  );
}

// What a join's `on` reads or, for a computed record or array, what its
// expression reads. Both are written in the namespace of the source above.
function getOnFieldUsage(join: FieldDef, joinPath: string[]): FieldUsage {
  return joinedFieldUsage(
    joinPath.slice(0, -1),
    fieldUsageFrom(join.refSummary)
  );
}

// Givens have no path — `joinedFieldUsage`'s path-rerooting has no analog here.
// The `on:` clause lives on `join.refSummary` for every join shape; everything
// else (filterList, plus any givens hiding inside the source's embedded Query)
// is collected by `givenUsageOfSource` for source-typed joins.
function getJoinGivenUsage(join: FieldDef): GivenUsage {
  const onClause = givenUsageFrom(join.refSummary);
  if (isSourceDef(join)) {
    return [...givenUsageOfSource(join), ...onClause];
  }
  return onClause;
}

// Dedup'd union of `expandedGivenUsage` across every segment in a Query's
// finalized pipeline, recursing through nested turtle pipelines. This is the
// per-Query summary that consumers (PreparedQuery.givens, satisfiability
// check, `givenUsageOfSource` for QuerySourceDef) read instead of re-walking
// segments. Called only from the query-arrow / query-refine construction
// sites where every segment has been through getExpandedSegment.
export function computeQueryGivenUsage(pipeline: PipeSegment[]): GivenUsage {
  const seen = new Set<GivenID>();
  const result: GivenUsage = [];
  function add(items: GivenUsage | undefined): void {
    if (!items) return;
    for (const g of items) {
      if (seen.has(g.id)) continue;
      seen.add(g.id);
      result.push(g);
    }
  }
  function visit(segment: PipeSegment): void {
    if (isQuerySegment(segment) || isIndexSegment(segment)) {
      add(segment.expandedGivenUsage);
    }
    if (isQuerySegment(segment)) {
      for (const field of segment.queryFields) {
        if (isTurtle(field)) {
          field.pipeline.forEach(visit);
        }
      }
    }
  }
  pipeline.forEach(visit);
  return result;
}

// Returns every given a SourceDef references — its own filterList plus any
// givens hiding inside an embedded Query. For a persistable source the
// embedded part is `givenUsageOfRelation` (model/sql_compiled.ts), which is
// also what persistence keys a table on; the filterList is added here because
// a query over the source applies it, but a table built from the source does
// not. When a future SourceDef variant grows an embedded Query, teach that
// helper or this one.
//
// Composite sources: composite-source support across the codebase is
// partial; the givens work isn't chasing it. The `composite` arm here is
// defensive — for the top-level `run: composite ->` path it never fires
// because composite resolution runs first and `expandRefUsage` is seeded
// with the resolved branch. If an unresolved `CompositeSourceDef` ever
// reaches here (e.g. composites in join positions if/when those work),
// the conservative union over all branches is the safe fallback.
export function givenUsageOfSource(sd: SourceDef): GivenUsage {
  const fromFilters = (sd.filterList ?? []).flatMap(f =>
    givenUsageFrom(f.refSummary)
  );
  switch (sd.type) {
    case 'query_source':
    case 'sql_select':
      return [...fromFilters, ...givenUsageOfRelation(sd)];
    case 'composite':
      return [
        ...fromFilters,
        ...sd.sources.flatMap(s => givenUsageOfSource(s)),
      ];
    default:
      // table, query_result, finalize, nest_source, virtual — no embedded Query.
      // (query_result/finalize/nest_source are pipeline-internal and only seen
      // within a Query whose segments are walked anyway. virtual is opaque.)
      return fromFilters;
  }
}

function isUngroupedBy(ungrouping: AggregateUngrouping, groupedBy: string[]) {
  if (ungrouping.ungroupedFields === '*') return true;
  return ungrouping.ungroupedFields.some(f => pathEq(f, groupedBy));
}

function _checkRequiredGroupBys(
  nests: NestLevels,
  fields: FieldDef[]
): RequiredGroupBy[] {
  const expanded = expandRefs(nests, fields);
  const unsatisfied = getUnsatisfiedRequiredGroupBys(expanded.result);
  return unsatisfied;
}

export function checkRequiredGroupBys(
  compositeResolvedSourceDef: SourceDef,
  segment: PipeSegment
): RequiredGroupBy[] {
  const nests = extractNestLevels(segment);
  const sourceExtensions = isQuerySegment(segment)
    ? (segment.extendSource ?? [])
    : [];
  const unsatisfied = _checkRequiredGroupBys(
    nests,
    mergeFields(compositeResolvedSourceDef.fields, sourceExtensions)
  );
  return unsatisfied;
}

function getUnsatisfiedRequiredGroupBys(
  level: ExpandedNestLevels
): RequiredGroupBy[] {
  const fields = [
    ...level.fieldsReferencedDirectly.map(f => f.path),
    ...level.singleValueFilters,
  ];
  const requiredGroupBys: RequiredGroupBy[] = [...level.requiredGroupBys];
  for (const nested of level.nested) {
    requiredGroupBys.push(...getUnsatisfiedRequiredGroupBys(nested));
  }

  return [
    ...requiredGroupBys.filter(rgb => !fields.some(f => pathEq(f, rgb.path))),
    ...level.unsatisfiableGroupBys,
  ];
}

export function pathEq(a: string[], b: string[]) {
  return a.length === b.length && a.every((s, i) => b[i] === s);
}

export function pathBegins(path: string[], prefix: string[]) {
  return path.length >= prefix.length && prefix.every((s, i) => path[i] === s);
}

type Namespace = {
  fields: Record<string, FieldDef>;
  nested: Record<string, Namespace>;
};

function buildNamespace(fields: FieldDef[]): Namespace {
  const namespace: Namespace = {
    fields: {},
    nested: {},
  };

  for (const field of fields) {
    const name = activeName(field);
    namespace.fields[name] = field;

    // If it's a join with nested fields, recursively build its hierarchy
    if (isJoined(field) && field.fields) {
      namespace.nested[name] = buildNamespace(field.fields);
    }
  }

  return namespace;
}

function inNamespace(path: string[], space: Namespace): FieldDef | undefined {
  const head = path[0];
  const def = space.fields[head];

  if (def === undefined) return def;

  if (path.length === 1) {
    return def;
  }

  const nested = space.nested[head];
  if (!nested) {
    return undefined;
  }

  return inNamespace(path.slice(1), nested);
}

function lookup(field: string[], fields: FieldDef[]): FieldDef {
  const [head, ...rest] = field;
  const def = fields.find(f => activeName(f) === head);
  if (def === undefined) {
    throw new Error(
      `No definition for ${head} when resolving composite source`
    );
  }
  if (rest.length === 0) {
    return def;
  } else {
    if (isJoined(def)) {
      return lookup(rest, def.fields);
    }
    throw new Error(
      `${head} cannot contian ${rest.join('.')} when resolving composite source`
    );
  }
}

function compareLocations(
  a: DocumentLocation | undefined,
  b: DocumentLocation | undefined
) {
  if (a === undefined) {
    if (b === undefined) return 0;
    return -1;
  }
  if (b === undefined) return 1;
  if (a.range.start.line < b.range.start.line) return -1;
  if (a.range.start.line > b.range.start.line) return 1;
  if (a.range.start.character < b.range.start.character) return -1;
  if (a.range.start.character > b.range.start.character) return 1;
  return 0;
}

function issueLocation(issue: CompositeIssue) {
  if (issue.type === 'missing-field') {
    return issue.field.at;
  } else if (issue.type === 'missing-required-group-by') {
    return issue.requiredGroupBy.at;
  } else {
    return issue.firstUsage.at;
  }
}

function sortIssuesByReferenceLocation(issues: CompositeIssue[]) {
  return issues.sort((a, b) => {
    return compareLocations(issueLocation(a), issueLocation(b));
  });
}

function issueFieldUsage(issue: CompositeIssue): FieldUsageEntry | undefined {
  if (issue.type === 'missing-field') {
    return issue.field;
  } else if (issue.type === 'missing-required-group-by') {
    return issue.requiredGroupBy.fieldUsage;
  } else {
    return undefined;
  }
}

export function logCompositeError(error: CompositeError, logTo: MalloyElement) {
  if (error.code === 'no_suitable_composite_source_input') {
    const firstFails = error.data.failures.map(failure => failure.issues[0]);
    const sorted = sortIssuesByReferenceLocation(firstFails);
    const joinPath = error.data.path;
    const usages = sorted.map(issueFieldUsage);
    const lastIssue = sorted[sorted.length - 1];
    const lastUsage = usages[usages.length - 1];
    const conflictingUsage = firstFails
      .filter(i => i.type === 'missing-field')
      .map(i => i.field);
    const fConflictingUsage = formatFieldUsages(
      joinedFieldUsage(joinPath, conflictingUsage)
    );
    const dConflictingUsage =
      conflictingUsage.length > 0
        ? `there is no composite input source which defines all of ${fConflictingUsage}`
        : undefined;
    const missingGroupBys = firstFails
      .filter(i => i.type === 'missing-required-group-by')
      .map(i => i.requiredGroupBy);
    const fMissingGroupBys = formatRequiredGroupings(missingGroupBys);
    const dGrouping = 'required group by or single value filter';
    const dMissingGroupBys =
      missingGroupBys.length > 0
        ? `there is a missing ${dGrouping} of ${fMissingGroupBys}`
        : undefined;
    const dConflictingUsageAndMissingGroupBys =
      conflictingUsage.length > 0 && missingGroupBys.length > 0
        ? `there is no composite input source which defines ${fConflictingUsage} without having an unsatisfied ${dGrouping} on ${fMissingGroupBys}`
        : undefined;
    const failedJoins = firstFails
      .filter(i => i.type === 'join-failed')
      .map(i => i.path);
    const uniqueFailedJoins = dedupPaths(failedJoins);
    const joinPlural = uniqueFailedJoins.length > 1 ? 'joins' : 'join';
    const dFailedJoins =
      failedJoins.length > 0
        ? `${joinPlural} ${formatPaths(
            uniqueFailedJoins
          )} could not be resolved`
        : undefined;
    const dLastIssue = lastUsage
      ? `uses field ${formatFieldUsages(
          joinedFieldUsage(joinPath, [lastUsage])
        )}, resulting in`
      : 'results in';
    const dIssues = dConflictingUsageAndMissingGroupBys
      ? commaAndList(
          [dConflictingUsageAndMissingGroupBys, dFailedJoins].filter(
            isNotUndefined
          )
        )
      : commaAndList(
          [dConflictingUsage, dMissingGroupBys, dFailedJoins].filter(
            isNotUndefined
          )
        );
    const message = `This operation ${dLastIssue} invalid usage of the composite source, as ${dIssues} (fields required in source: ${formatFieldUsages(
      joinedFieldUsage(joinPath, error.data.usage)
    )})`;

    logTo.logError('could-not-resolve-composite-source', message, {
      at: issueLocation(lastIssue),
    });
  } else {
    logTo.logError(
      'could-not-resolve-composite-source',
      'Could not resolve composite source'
    );
  }
}

function translateFilterExpression(
  ft: string,
  fexpr: Expr
):
  | {kind: 'date' | 'timestamp'; parsed: TemporalFilter}
  | {kind: 'string'; parsed: StringFilter}
  | {kind: 'boolean'; parsed: BooleanFilter}
  | {kind: 'number'; parsed: NumberFilter}
  | undefined {
  if (fexpr.node !== 'filterLiteral') {
    return undefined;
  }
  const fsrc = fexpr.filterSrc;
  if (ft === 'date' || ft === 'timestamp') {
    const result = TemporalFilterExpression.parse(fsrc);
    if (result.parsed) return {kind: ft, parsed: result.parsed};
  } else if (ft === 'string') {
    const result = StringFilterExpression.parse(fsrc);
    if (result.parsed) return {kind: ft, parsed: result.parsed};
  } else if (ft === 'number') {
    const result = NumberFilterExpression.parse(fsrc);
    if (result.parsed) return {kind: ft, parsed: result.parsed};
  } else if (ft === 'boolean') {
    const result = BooleanFilterExpression.parse(fsrc);
    if (result.parsed) return {kind: ft, parsed: result.parsed};
  }
  return undefined;
}
