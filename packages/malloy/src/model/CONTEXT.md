# Malloy Compiler

Malloy compilation has two phases: the **translator** ([`../lang/CONTEXT.md`](../lang/CONTEXT.md) — `src/lang/`, source → IR) and the **compiler** (this document — `src/model/`, IR → SQL). They live in sibling directories and communicate only through the IR. The dependency runs one way: `lang/` imports from `model/`, and `model/` imports nothing from `lang/` or `api/`, types included; it should not care what produces the IR. The existing exceptions are tracked in [#3308](https://github.com/malloydata/malloy/issues/3308).

This document covers the compiler: it takes the Intermediate Representation (IR) produced by the translator and generates executable SQL for specific database dialects.

## Intermediate Representation (IR)

The compiler consumes **Intermediate Representation (IR)** produced by the translator. IR is defined in `malloy_types.ts` in this directory.

**IR is plain data structures** (not class instances) that are fully serializable. This allows IR to be:
- Cached between compilations
- Transmitted over network
- Persisted to disk
- Reused without re-parsing
- Processed by different compiler versions

### Key IR Types

**Model and Source Definitions:**
- **`ModelDef`** - Complete model definition containing all sources and queries
- **`SourceDef`** - A data source (table or derived table) with its schema and extended fields
- **`StructDef`** - Schema definition for any structured data (records, arrays, tables, query results)

**The `name` / `as` invariant (`AliasedName`):**

Every `StructDef`, `SourceDef`, and `FieldDef` is an `AliasedName` with two name slots:

- **`name`** — the intrinsic name, fixed when the def is created. It is **write-once**: nothing rebinds a def by reassigning `name`. For some def kinds `name` carries identity that must survive every rebinding — e.g. `VirtualSourceDef.name` *is* the `virtual('…')` argument, the key into the `virtualMap`.
- **`as`** — the local binding name. Every rename, `X is …`, join, or `rename:` sets `as`, never `name`.

The name a thing goes by in a given context is therefore **`activeName(x)` = `x.as ?? x.name`** (the one helper for this, defined next to the `AliasedName` interface in `malloy_types.ts`). Always call `activeName` at use sites — never hand-roll `x.as ?? x.name`, which is easy to get wrong (`x.as ?? x.name === n` parses as `x.as ?? (x.name === n)`). You cannot tell from a use site whether this particular def is one whose `name` is load-bearing identity, so you always preserve `name` and always read through `activeName`.

**Corollary for writers:** to rebind a def, set `as`. Never assign `name` and never `delete x.as` to "reset" a name — doing so destroys any identity payload `name` carried. (This was the cause of the joined-virtual-source bug: the join wrote the join name into `name` and deleted `as`, erasing the `virtualMap` key.)

**Source identity (`sourceID` / `referenceID`):**

Every `SourceDef` carries `SourceID` (`name@modelURL`) identity fields, set in
the translator and resolvable through `ModelDef.sourceRegistry` (the "source-id
table", which registers every named source by its `sourceID`):

- **`sourceID`** — the identity of this source's *own definition*. Set for every
  source in `DefineSource`. Unlike `as`, it is captured once at definition and
  preserved across imports, so it is stable identity. The persistence machinery
  reads it (gated by `isPersistableSourceDef`).
- **`extends`** — the `sourceID` of the source this one was made from by
  `extend`, set in `RefinedSource` for every kind of source (a `table()`
  extension too). Persistence follows it only for persistable sources.
- **`ancestors`** — every named source this one derives from, nearest first:
  the source it extends or renames (`source: b is a` too), then that
  source's own `ancestors`. Set in `RefinedSource` and `DefineSource`, so
  the chain is in the IR itself, needs no source-id lookup, and survives
  import (the registry holds only persistable dependencies of an import).
- **`referenceID`** — set *only* when this source was created as an unmodified
  reference to another source (`source: a is b`, or a plain join), holding the
  `sourceID` of the *immediately* referenced source. Set in `NamedSource`
  (`{...entry, referenceID: entry.sourceID}`) and cleared on the modification
  path (`DynamicSpace.structDef`), so a table/sql/query source or an
  `extend`/`include` has no `referenceID`. Thus **`referenceID !== undefined`
  means "created as a reference"** — no `sourceID` comparison, so it is correct
  for joins too — and the value resolves through the source-id table to the
  referenced source and the name it goes by in this model's namespace (the
  immediate target is always a namespace entry, since you could only write
  `is b` where `b` resolved by name). Helpers: `resolveSourceRef` (id →
  SourceDef), `sourceNamespaceReference` (SourceDef → `{name, source}` when it
  references a namespace entry). The Foundation `Explore` exposes two views of
  this without leaking the field name: `referenceSourceID` (a comparable id of
  the referenced source — equal for two sources that refer to the same thing,
  even when it can't be named here) and `referencedSource()` (the referenced
  namespace source, read `.name`). Both are undefined when the source defines
  its own shape.

**Type Definitions:**
- **`BasicAtomicType`** - String union of simple type names (`string | number | boolean | date | timestamp | timestamptz | json | sql native | error`). Guard: `isBasicAtomicType()`.
- **`BasicAtomicTypeDef`** - TypeDef union for basic types (each variant may carry metadata, e.g. `NumberTypeDef` has optional `numberType`)
- **`AtomicTypeDef`** - `BasicAtomicTypeDef | BasicArrayTypeDef | RecordTypeDef | RepeatedRecordTypeDef`
- **`MalloyTypecastExpr`** - IR node for type casts. `dstType` is `AtomicTypeDef` (supports compound types), `srcType` is `BasicAtomicTypeDef` (only used for temporal pattern matching)
- Helper functions: `mkFieldDef(AtomicTypeDef, name)` creates a `FieldDef`, `mkArrayTypeDef(AtomicTypeDef)` wraps a type in an array

**Query Structures:**
- **`Query`** - A complete query with source and pipeline of operations
- **Pipeline** - Array of query operations (group, filter, project, aggregate, etc.)
- Each pipeline stage transforms the source for the next stage

**Field Definitions:**
- **`FieldDef`** - Base type for all field definitions
- Subtypes include:
  - Dimensions (scalar calculations)
  - Measures (aggregations)
  - Joins (references to other sources)
  - Calculations (window functions)

**Expressions:**
- **`Expr`** - Tree of expression nodes representing computations
- Includes:
  - Arithmetic operations (`+`, `-`, `*`, `/`)
  - Logical operations (`AND`, `OR`, `NOT`)
  - Comparisons (`=`, `<`, `>`, `LIKE`)
  - Aggregate expressions (`SUM`, `COUNT`, `AVG`)
  - Function calls
  - Field references and path expressions
- Forms a complete expression tree that can be compiled to SQL

### Shaping an IR type

- **Absence is `undefined`, never `null`,** and when a missing value has a meaning of its own, the field is declared non-optional as `T | undefined` (`Given.default: ConstantExpr | undefined`) so that no read site can forget the case. Keeping `null` out of "absent" leaves it free to mean something real.
- **Expression types float alongside the tree.** The translator tracks an expression's type as it walks; a node carries `typeDef` only when the node alone does not determine it (a literal), using the `typeDef?: AtomicTypeDef` field from `ExprLeaf`, narrowed where the node's type is fixed (`DateLiteralNode`). A reference recovers its type from what it refers to and does not repeat it.
- **Declarations keyed by id live beside the tree, not on each reference.** `ModelDef.givens: Record<GivenID, Given>` is the pattern: the reference node carries the id, the side table carries the declaration.

### Annotations in the IR

Object (`#`) annotations attach to any IR entity via an
`annotations?: AnnotationsDef` field:

```ts
// One bundle type for both `#` object annotations and `##` model annotations.
// Object annotations carry NO model provenance — `##` is model-level, resolved
// by folding `ModelDef.modelAnnotations` keyed by ModelID (see below).
interface AnnotationsDef {
  inherits?: AnnotationsDef; // parent's annotations when this entity is derived
  blockNotes?: Note[];       // notes inherited from a containing block of definitions
  notes?: Note[];            // notes attached directly to this entity
}
// A model's own `##` is just an AnnotationsDef (`ModelAnnotationEntry.ownNotes`);
// there is no separate model-annotation type.
interface Note {
  text: string;
  at: DocumentLocation;
  indentStripped?: number;   // characters dedented per body line (multi-line annotations)
}
```

`text` is the annotation **as stored**: the marker and prefix are kept
verbatim, line endings are LF-normalized, and for multi-line annotations
the body is dedented (`indentStripped` records how many leading characters
were removed per non-blank body line). Routes are derived at retrieval by
`parsePrefix` (`../lang/annotation-prefix.ts`); the Note stores no route.
**Read through the `Annotations` view (`../api/foundation/annotation.ts`)** —
it flattens `inherits` and filters by route. Walking the three buckets
yourself is a smell.

`indentStripped` is what lets payload-parser error columns map back to
source: for a body line, `source_col = indentStripped + parser_col`. The
`Annotations` view's `mapMalloyError` and the `forRoute(route)` door (which
returns `RoutedNote` instances carrying offsets) both surface this —
consumers parsing non-MOTLY content can compute their own source columns
the same way.

`inherits` is populated when an entity *derives* from another (most
prominently `source: child is parent extend { ... }` in
`lang/ast/statements/define-source.ts`, but also model-extends-model in
`malloy-element.ts:initModelDef`, queries in `define-query.ts`, and several
field-space sites). Grep for `inherits:` in `lang/ast/` for the full list.

**One Note, many paths.** `MalloyToAST.getAnnotation` builds each source-level
annotation exactly once; the same `Note` object then appears on every entity
that earns it — directly via `notes`/`blockNotes`, transitively via
`inherits`. Construction-time diagnostics (e.g. the prefix `malformed-route`
/ `reserved-route` warnings) fire once per source annotation, not once per
reachable copy.

### Model-level annotations resolve across files

`##` is **model-level**: a model has exactly one set of model annotations, and
every object resolved in it reports that same set. `ModelDef.modelAnnotations`
maps each involved model's `ModelID` (this model plus everything in its
import/extend closure) to a `ModelAnnotationEntry`:

```ts
interface ModelAnnotationEntry {
  ownNotes: AnnotationsDef;      // that model's own `##`
  inheritsFrom: ModelID[];       // DIRECT import/extend edges, extend-base as import₀
}
```

`inheritsFrom` is the lineage **DAG** (direct edges only, not the resolved
order); extend-base is an implicit `import₀` sitting first.
`getModelAnnotations(model, modelID?)` (`model/annotation_utils.ts`) walks
`inheritsFrom` from `modelID` (default `model.modelID`) post-order,
dedup-keep-first, compiling that model's annotations ordered imports-first /
local-last — returned as an `AnnotationsDef` whose `inherits` chain *is* that
order, so the `Annotations` view / `notesInOrder` read it with no new code.
`getModelAnnotations(model)` is the one set every object reports; the renderer
consumes the **run-head's** as `result.model_annotations`. `##` is the same for
every object, so resolution takes no object (last-wins / merge is MOTLY's job,
not the annotation layer's).

Both `import` and the extend-base init funnel through
`Document.contributeModelAnnotations` (`malloy-element.ts`) — they differ only
in namespace/export copying, never in the annotation fold.

### Compiler flags (`##!`)

As annotations, `##!` notes are stored like every other `##` route: they fold
across import and extend, and the annotations API on a model with imports
reports all of them on route `!`. The compiler does not read them through
that API. A translator reads the `!` lines of its own file and nothing else,
so as a compiler flag a `##!` line is a pragma: it governs the file it sits in,
and an imported file's flags have no effect on the importer's text. Once IR
exists no reader of route `!` remains in the compiler.

The seed for an extension is the exception that touches the fold: a query or
notebook cell over a model starts from that model's folded `!` notes, so a
flag in a file the model imports is in force in a query over the model, though
not in the model's own text.

The readers are the `inExperiment` gates in `lang/` and the experimental-dialect
check (`lang/CONTEXT.md`, "Compiler flags and experimental dialects"). Two
runtime readers of `##! experimental.persistence` in the Foundation API are
tracked for removal in #3112.

## Reference summaries and field usage

Every expression value, and every `FieldDef`, `FilterCondition`, join `on`
clause, `TypeDesc` and `QuerySegment`, carries a **`refSummary`**: the record
of what it references. `RefSummary { fieldUsage, givenUsage }`
(`malloy_types.ts`) has two parts, the fields read and the givens read, and the
two always travel together. The translator collects summaries while it builds
IR and, as the last pass over a finished query, expands each segment's into the
four expanded fields below; how it does both is in `lang/CONTEXT.md`,
"Reference summaries: collection and expansion". This section is the contract
the compiler reads: what an entry means, what a path is rooted at, and what the
two readers do with it. The expanded summary is the single source of truth for
"what does this query touch"; the compiler never walks expressions to find out,
with one exception: which arrays a filtered join's subquery reads itself (see
"Arrays beneath a filtered join"), which no segment's summary records.

### Field usage entries

`fieldUsage` is a `FieldUsageEntry[]`; each entry is

```ts
interface FieldUsageEntry {
  path: string[];                            // rooted where the expression is written
  at?: DocumentLocation;
  uniqueKeyRequirement?: boolean;            // asymmetric aggregate needs a distinct key
  analyticFunctionUse?: boolean;             // this is a window function
  inPlaceDepth?: number;                     // a weak reference through an array query; see its doc comment
}
```

`givenUsage` is a `GivenUsageEntry[]`, each a `GivenID` and the location of the
reference. An absent `refSummary` means "never set"; an empty `fieldUsage`
means "checked, found nothing".

### The expanded segment — `SegmentUsageSummary`

Beside its collected `refSummary`, every `QuerySegment` and `IndexSegment`
carries four expanded fields, written by the translator's expansion pass and
read by the compiler:

| Field | What it holds |
|---|---|
| `expandedFieldUsage` | every field the segment reaches, transitively, source-rooted |
| `activeJoins` | the joins needed, topologically sorted (dependencies first), each marked `inner` when the segment's filters require a match |
| `expandedGivenUsage` | every `GivenID` reachable from the segment |
| `expandedUngroupings` | `all:`/`exclude:` ungroupings, path-adjusted through nests |

Per query, `computeQueryGivenUsage(pipeline)` is the dedup'd union of every
segment's `expandedGivenUsage`; there is no equivalent roll-up for field usage,
because the first segment's summary already covers the whole base join tree
(see "Rooting", below).

### Rooting — what a path is relative to

Most paths are **source-rooted for the stage that owns the summary**:
`['one','two','three','ai']` names `ai` inside join `one.two.three` of that
stage's input source. Three consequences, and one exception:

- **Stage N > 0 is rooted in stage N-1's output**, so its paths are output
  column names, not base joins. Only `pipeline[0]`'s summary describes the base
  join tree.
- **Nests roll up.** A nested view's own segment gets its own summary, *and*
  everything it references also appears in the enclosing segment's
  `expandedFieldUsage`. Reading the first segment's summary does not miss a
  field that only a nest names.
- **`applyStructFiltersToTurtleDef`** (`query_node.ts`) spreads `pipeline[0]`
  when it concatenates the source's `filterList` onto the segment, so the
  expanded fields survive; the filters it adds were already seeded into the
  walk as the input source's `where:`.
- **`having:` and `calculate:` are output-rooted**, in the same list. They name
  fields of the query's *output*, so `having: t > 0` contributes `['t']`
  whether or not the source has a `t`. Nothing in the entry says which rooting
  it has, and an output name which happens to match a source column resolves
  as though it were one — so a consumer resolving paths against the source must
  treat a name that does not resolve as ordinary, not as a compiler bug.

### A path tail is not always a column

Three kinds of entry share one list:

- **a physical column** — `['one','two','three','ai']`.
- **a computed field** — `['one','two','three','hidden_sum']`, a measure. Its
  own dependencies are expanded alongside it, so the computed name is
  informational; nothing resolves it to a column.
- **a join, with no field at all** — `['one','two','three']` carrying
  `uniqueKeyRequirement`. This is how "this join needs a distinct key" is
  recorded. The empty path `[]` is the same statement about the query's own
  source.

### What the compiler does with it

Two readers. `QueryQuery.dependenciesFromFieldUsage` (`query_query.ts`), called
from `prepare()`, builds the join tree and decides what each join needs:

1. it walks `activeJoins` in order, calling `addDependantPath` →
   `addStructToJoin`, and sets `JoinInstance.inner` on a join marked `inner`.
   Such a join is written `INNER JOIN`. Without a declared key it is not
   `canBeUnmatched` either, which spares it a manufactured key; with one it
   is, so that a row whose key is NULL is skipped however the join is
   written;
2. it walks `expandedFieldUsage` for `uniqueKeyRequirement` (→
   `addStructToJoin` with the requirement, which `calculateSymmetricAggregates`
   later turns into `JoinInstance.makeUniqueKey`) and for `analyticFunctionUse`
   (→ `queryUsesPartitioning`, and on BigQuery `isComplexQuery`);
3. it walks `expandedUngroupings` to mark the result sets that need ungrouped
   partitions, and registers their compute-only group sets (see "Ungrouped
   aggregates read compute-only group sets" below).

It reads no field names — each entry collapses to which join it is and whether
that join needs a key. `QueryQuery.packedColumnsByJoin` is the reader that does
use the names: it resolves each path to the column the innermost join on it has
to supply, which is how a filtered join's subquery knows what to pack for each
join below it. An array on a path is a column of the join above it, as a record
is, so a path through an array, weak or not, needs the array itself.

**What the compiler reaches for that no entry names** is a join's distinct key
(see "Distinct keys", below), so the SQL can read `two_0."ai"` with no
expression in the query having named `ai`. When the key is a computed
dimension the SQL reads not its name but the columns its expression reads, so
anything deciding what a join must supply adds the primary key's own field
usage, not the key's name.

### Paths and join aliases

`FieldInstanceResultRoot.joins` is a `Map<string, JoinInstance>` keyed by **SQL
alias** (`two_0`), not by Malloy path, so a consumer holding usage paths has to
cross between the two. `addDependantPath` crosses one way with
`getFieldByName(path)`; `packedColumnFor` crosses the other by walking the
`QueryStruct` tree a name at a time, because it needs the join *and* the member
of it, and because a record or an array on the path is a column of the join
above it rather than a join of its own.

### Arrays beneath a filtered join

A join with a `where:` (on a dialect with `supportsComplexFilteredSources`) is
written as a subquery, and every join beneath it is packed into a struct
column of that subquery. An array beneath it is unnested **outside** the
subquery, from the packed column of the join above it, so its element and row
number are columns of the outer query like any other array's. The exception is
an array the subquery reads itself, in the filtered join's own `where:` or in
the `on` or `where:` of a join inside it: that array, and any array inside it,
is unnested **inside**, since the filter applies there. The subquery selects
what the outer query reads of it, named the way the outer query refers to an
unnested array (`Dialect.sqlSelectUnnestedArray`), so the outer query reads it
as though the array were unnested there. Read from outside, such an array has
only the elements the filter keeps.

The placement is decided once per query (`placeArraysBeneathSubqueries`,
read through `QueryQuery.arrayPlacement`), and two places must agree with it:
`generateSQLJoinBlock` writes each array where it is placed, and selects what
the outer query reads of the ones placed inside; and `packedColumnFor` packs
the array's column into the join above it. Which arrays a subquery reads is
found by walking the filter and `on` expressions (`arrayAliasesReadIn`),
since no reference summary records them per join.

`this.firstSegment` is set in the `QueryQuery` constructor, so
`this.firstSegment.expandedFieldUsage` is in hand in any method of the class,
including SQL generation.

## Distinct keys

A symmetric aggregate needs one value per row of the source it is computed at:
the **distinct key**. `QueryStruct.getDistinctKey` (`query_node.ts`) finds the
field that holds it, and `generateDistinctKeySQL` (`expression_compiler.ts`)
writes its SQL. Where the key comes from depends on the struct:

- **a source or join with a `primary_key`** — that field.
- **a source or join without one** — a manufactured UUID column,
  `__distinct_key`, added to its SQL (`JoinInstance.makeUniqueKey`) whenever an
  asymmetric aggregate is computed at it and it is fanned out or can be
  unmatched.
- **an array** — its parent's key joined to the element's row number
  (`Dialect.sqlMakeUnnestKey`). It is never a column, so nothing can read an
  array's key from a table or a packed struct.
- **a record** — none of its own. A record is a column of its parent row, so it
  has that row's grain and that row's key.

The key is also how an aggregate tells a source's rows from the rows where that
source is **unmatched** — the row of NULLs an outer join writes where nothing
matched. An aggregate computed at a source aggregates that source's rows only,
so where the source can be unmatched (`JoinInstance.canBeUnmatched`), `count()`
counts the key and every other asymmetric aggregate makes its operand NULL
where the key is NULL (`withSourceRowFilter`); a new aggregate path has to do
the same.

## Compilation Pipeline

```
IR → QueryQuery → Expression Compiler → Dialect-Specific SQL + Metadata
```

## Core Components

### 1. QueryQuery (query_query.ts)

`QueryQuery` is the root of the compilation process.

**Responsibilities:**
- Takes IR query definition as input
- Orchestrates the overall compilation process
- Manages query pipeline transformations
- Coordinates with dialect-specific SQL generators
- Produces final SQL and execution metadata

**Process:**
1. Reads IR query structure
2. Processes pipeline operations in order
3. Generates appropriate SQL constructs (CTEs, subqueries, etc.)
4. Ensures proper scoping and aliasing
5. Produces executable SQL string

#### Nests, the `group_set` fan-out, and the column-name trap

A query and its nests compile to **one scan**, cross-joined against a `group_set`
integer table (`sqlGroupSetTable`) that replicates each base row once per grouping
grain. Each grain owns a `group_set` number (0 = top query, 1 = a nest, 2 = a deeper
nest); per group_set, scalars become `CASE WHEN group_set=N …` and nests an array-agg
`… FILTER (WHERE group_set=N)`. `computeGroups` (`field_instance.ts`) assigns the
numbers — a `reduce` nest recurses and gets its own group_set; a `project` nest rides
the enclosing group_set (it's grain-preserving, one element per in-scope row).

**Ungrouped aggregates read compute-only group sets.** `all()` and `exclude()` are
windows (`MAX(CASE WHEN group_set=K …) OVER (PARTITION BY …)`) over the rows of one
group set. A field-less `all(x)` reads its parent's (at the top level, group set 0);
`all(x, f)`, `exclude()`, and a field-less `all(x)` in a nest with a `where:` read
*compute-only* group sets of their own (`ungroupedSets`, `computeOnlyGroups`), which no
result keeps. Those rows have to stand for exactly the rows the aggregate means, which
takes two rules:

- **A filter reaches them.** A nest's `where:` filters its own group sets
  (`childGroups`) and the compute-only group sets of the nest and of every nest in it
  (`generateSQLWhereChildren`, `ungroupedGroupSets`). A `having:` on a dimension is a
  scalar too, but reads output fields (`outputField`) and keeps or drops result rows:
  it filters `childGroups` only, in a nest and at the top level
  (`generateSQLWhereTurtled`), so it changes no ungrouped aggregate. `filterKind`
  tells the two apart.
- **A dimension is gated by the group sets that keep it.** A dimension is `CASE WHEN
  group_set IN (childGroups, additionalGroupSets) …`; `additionalGroupSets` are the
  compute-only group sets whose partitions include it (`assignFieldsToGroups`,
  `getUngroupPartitions`), so a group set that ungroups it has NULL there and its rows
  are not split by it. The top level's dimensions are gated too when a compute-only
  group set ungroups them, which is always the case when the top level has an
  ungrouped aggregate of its own: its group set 0 keeps no dimension.

**A late `having:` and `calculate:` can't share a stage.** A `having:` that reads
`all()` or `exclude()` (`havingReadsUngrouped`), or one in a result with a nest that
has a group set of its own (`nestHasOwnGroupSet`), drops its rows in a stage after the
grouping, after the windows of `calculate:` have run. `ReduceBuilder` refuses the two
together, and the compiler throws if they get through.

**One group set, no fan-out.** When the only nests are single-stage grain-preserving
projections — no `reduce` nest, ungrouping, or total, so `maxGroupSet === 0` — there is
nothing to demux: the cross-join, the `group_set` column, the `FILTER`/`CASE WHEN
group_set=N`, and the combine stage are all degenerate. `canUseSingleGroupSetSQL` detects
this and routes to `generateSimpleSQL` (the emitter a non-nested query uses, extended to
emit each projection nest as an array-agg in the one `SELECT`). That array-agg passes
`groupSet: undefined` to `sqlAggregateTurtle` (no `FILTER (WHERE group_set=N)`), and
`FieldInstanceResultRoot.emitsGroupSet = false` keeps aggregate/window expressions from
gating on a `group_set` column that isn't there. The output is the single `GROUP BY` a
person would write by hand — no CTE, no fan-out.

**The trap:** grouped stages emit columns named `name__groupSet` (`f1__0`, `m__0`) plus
a literal `group_set` column; only the final combine stage renames them to user names
(`"f1__0" as "f1"`). So a follow-on stage must reference the names the prior stage
**actually emitted** (suffixed), not the final names — getting this wrong was #2899. To
keep it straight, a stage's SELECT is built as one `StageOutputColumn[]` (`{sql, name,
isDimension}`); the SELECT list, the `GROUP BY` positions, the pipelined carry-forward
list, and the group_set remap list are **all derived from that one array**, so a
column's downstream name can't drift from what the stage emitted.

**Multi-stage nests — "compile the first stage, then stop."** For a nest pipeline of
length > 1, `generateTurtlePipelineSQL` compiles `pipeline[0]` to its array-agg, then
unnests that array and compiles the rest as a fresh recursive `QueryQuery`. Stitching
the remainder back is a dialect fork: `supportUnnestArrayAgg` dialects (duckdb) inline a
correlated subquery; others (Trino) push it through `generatePipelinedStages`, which
emits a carry-forward CTE — `SELECT * replace (…)` when `supportsSelectReplace`, else an
explicit column list.

**Tail queries — a multi-stage nest where it can't run in place.** A dialect
without `supportsPipelinesInViews` which `supportsTailQueries` (Snowflake, MySQL)
runs a nest `P1 -> P2 -> … -> Pk` whose first stage is grouped as a query of P1's
rows (`runsAsTailQuery`, `generateTailQueries`). A dialect with neither (Presto,
Databricks) refuses a multi-stage nest.
Just before the pass that aggregates the nest's depth, those rows R are the nest's
group set in the stream, each carrying the dimensions K of every result the nest is
in. `R -> {group_by: K; nest: __tail is P2 -> … -> Pk}` is compiled like any query,
a tail of more than one stage in turn; its rows go back into the stream in place of
R by `UNION ALL` (`spliceTailRows`), and the pass that aggregates the nest takes each
parent's `__tail` (`tailValueSQL`). A later `select:` stage runs over the rows before
it, keeping K (`selectOverRows`).

Rules that hold across files:

- The stream is read twice, for R and in the `UNION ALL`. Both reads have to see
  the same rows, or a `limit:` that cuts a tie, in the stream or anything that
  feeds it (a source or joined query, an earlier stage), keeps different rows in
  each and a nest disagrees with its parent row. The compiler doesn't make the
  SQL repeatable; a dialect sets `supportsTailQueries` only where the engine
  computes a CTE once, even when the query reads it twice. Snowflake does (its plan has one
  WithClause and two WithReferences); MySQL materializes a CTE with GROUP BY, a
  window or LIMIT once per query. Presto recomputes it unless the server turns on
  CTE materialization, and Databricks always does.
- Some nests can run in place but not as a tail query: `nestStrategy` refuses, on
  these dialects, a `select:` or `index:` first stage with a stage after it, an
  `index:` stage after the first, and `calculate:` in a `select:` stage after
  the first.
- A tail query's segments are built in `query_query.ts` (`tailQuerySegment`,
  `selectOverRows`), not by the translator: a field the translator adds to a
  `QuerySegment` (usage summaries, joins, ungroupings) has to be carried there
  too, or it is lost on these dialects only.

`test/src/nesting/nest_tail_queries.spec.ts` (core) runs each query in place and
as a tail query on DuckDB, with its flags flipped, and compares the results.

**Verifying nest codegen needs the right dialect.** These paths are gated by dialect
flags that `precheck` (duckdb) does not exercise: the explicit carry-forward list is
reached **only** by Trino (`supportsSelectReplace=false`), the group_set remap **only**
by Databricks (`hasLateralColumnAliasInSelect`), the lateral-join-bag `GROUP BY` by
BigQuery/standardsql and Databricks (`cantPartitionWindowFunctionsOnExpressions`), and
tail queries on a real engine by Snowflake and MySQL (`supportsTailQueries`). A green
duckdb precheck says nothing about them — run `npm run dbtest trino`/`databricks`/
`bigquery`/`snowflake`/`mysql` (or a single-dialect connection).

### 2. Expression Compiler (expression_compiler.ts)

Compiles IR expression trees into SQL expressions.

**Responsibilities:**
- Traverses IR expression trees (`Expr` nodes)
- Generates SQL for arithmetic, logical, and aggregate expressions
- Handles function calls and special SQL constructs
- Manages type coercion and casting
- Ensures proper operator precedence and parenthesization

**Expression types handled:**
- Arithmetic operations (`+`, `-`, `*`, `/`, etc.)
- Logical operations (`AND`, `OR`, `NOT`, etc.)
- Comparisons (`=`, `<`, `>`, `LIKE`, etc.)
- Aggregates (`SUM`, `COUNT`, `AVG`, etc.)
- Window functions
- Function calls
- Field references and path expressions

**A boolean on a dialect without boolean values.** On a dialect with `booleanType: 'none'`
(SQL Server) a boolean is a condition and never a value: a declared boolean compiles to its
comparison, and nothing converts a condition into a `1`/`0`. Malloy's NULL rules for `not`,
`!=` and `!~` (true where SQL says NULL) go through `Dialect.sqlNot` / `sqlNullIsTrue`, which
keep the `COALESCE` spelling on every dialect with booleans and write the test as a condition
on one without. The translator refuses a boolean anywhere SQL would want a value, so the
compiler does not look for one; the design and the list of refused uses are in
[`doc/boolean-none.md`](../doc/boolean-none.md).

**Grouping comes from the tree, never from SQL precedence.** The translator
writes no record of the source's parentheses into the IR: the shape of the
tree is the grouping. So the SQL for a node must be a **single term** wherever
it is written beside other SQL: text which reads as one operand whatever is
on either side of it, such as a name, a literal, a function call, or anything
inside parentheses. `compileExpr` makes it so for the children of a node: it
parenthesizes a node with `kids`, and the few others `operandNeedsParens`
names. Everything else which writes a node's SQL into other SQL keeps the
rule for itself:

- a reference to a field, an output field, a parameter or a given writes the
  expression it stands for as a single term;
- `expandFunctionCall` does so for an argument substituted into a function's
  SQL template;
- the expression of a record is parenthesized in front of a field access;
- a whole condition written beside `AND` — a join's `on`, each filter of a
  joined source, a `where:` or `having:` after a `group_set` test — is
  parenthesized there;
- a computed field of a nested `select:` is parenthesized in the field list
  handed to the dialect.

A dialect or a function template which writes SQL around an expression can
rely on that expression being a single term. A dialect which *returns* SQL for
a node must return a single term, unless the node is one `compileExpr`
parenthesizes.

The `'()'` node is written as parentheses around what it holds. The compiler
makes one around a function argument; the translator makes none; and one
found in IR, wherever that IR came from, is honored.

### 3. Dialect System

The compiler supports multiple SQL dialects through a plugin architecture.

**Dialect-specific concerns:**
- SQL syntax variations
- Function name differences
- Type casting syntax
- Date/time handling
- String operations
- Aggregation functions
- Window function support

**Supported dialects:**
- BigQuery
- DuckDB
- PostgreSQL
- MySQL
- Snowflake
- Trino/Presto
- SQL Server (experimental)

Each dialect has its own implementation in `packages/malloy/src/dialect/`.

## Relation bindings: one relation map

`PrepareResultOptions.relationBindings` is the relation map: for each base
relation a query reads (the FROM, each join, and each persistable source a
`%{ }` embeds) it decides which relation answers. `virtualMap` and
`buildManifest` are normalized into it by `relationMapOf`
(`relation_bindings.ts`): a `virtualMap` entry becomes a `virtual:` entry, a
manifest entry a `build:` entry. The map-level rule `onMissingBuild`
(`'refuse' | 'live'`, default `'live'`) says what a persistent source with no
`build:` entry does; `buildManifest.strict: true` normalizes to `'refuse'`,
and an explicit `onMissingBuild` wins when both are given. An explicit
`relationBindings` entry wins a key a legacy option also supplies. Keys are
made only with the helpers (`sourceBindingKey`, `buildBindingKey`,
`tableBindingKey`, `virtualBindingKey`), which escape `\` and `:` in every
part, so two different parts never spell one key. `QueryModelImpl.getStructFromRef` attaches the map to the options
once per query; `lookupRelation` (`sql_compiled.ts`) is the one lookup, and
`QueryQuery.relationSQL` and `expandPersistableSource` both call it.

- **Keys**, tried in order, first hit wins: `source:<sourceID>` of the
  relation's own source, then of each of its `ancestors` (nearest first);
  then `build:<BuildID>` for a persistent source (computed only when the map
  has `build:` entries or `onMissingBuild: 'refuse'`, and the connection has
  a digest; the Runtime computes digests, and applies the persistence-flag
  gate, whenever either holds, manifest or not);
  then `table:<connection>:<tablePath>` for a `table()` relation, or
  `virtual:<connection>:<name>` for a virtual one. The keys come from the
  relation's IR alone, so a FROM, a join, a `%{ }` embed and an imported
  source all resolve the same way. A composite is not a relation:
  resolution replaces it with the chosen input's IR, so its own `source:`
  key binds nothing; bind its inputs.
- **Misses.** A persistent source with no entry under
  `onMissingBuild: 'refuse'` is refused with `runtime-manifest-strict-miss`
  and today's strict message. A virtual source with no entry
  is `runtime-virtual-map-missing`. Anything else is read as declared.
- Each entry remembers which option supplied it, so a bad `virtualMap` path
  keeps `runtime-virtual-map-invalid`, and a manifest table name is not
  re-checked per dialect (the Runtime checks it when it loads the manifest).
- A malformed `relationBindings` entry (not an object, an unknown `kind`, a
  field its kind does not take, a `table` with no `tablePath`, a `refused`
  with no `message`, a bad snapshot) is `runtime-relation-binding-invalid`,
  never read as live.
- A `table` entry with no `snapshot` reads a bare table path, whichever
  input supplied it, so it is a base table to a dialect that samples only
  base tables. A snapshot read is a subquery, and is sampled as one. On SQL
  Server, a sampled `index` query over a source served from the manifest, or
  over a virtual source served from the `virtualMap`, gets `TABLESAMPLE`;
  before the map, both were read as derived relations and the sample was
  ignored.
- **`table`** reads another canonical table path, checked with
  `sqlValidateTableName`. With a `snapshot`, the compiler validates and
  normalizes it and `Dialect.sqlTableSnapshot` renders the read, wrapped as
  `(SELECT * FROM …)`; a dialect that returns undefined is
  `runtime-relation-snapshot-unsupported`.
- **`live`** computes the relation from its own definition; no later key is
  consulted, so a strict rule does not refuse it. On a virtual source it is
  an error.
- **`refused`** throws `runtime-relation-refused` with the host's message.
- **Only `virtual:` entries enter a BuildID**, as `virtualMap` entries always
  have: `buildIdOptions` keeps them and drops every other kind, so a BuildID
  is the same whatever a host binds by `source:`, `build:` or `table:`. A
  `virtual:` entry a persistent source depends on is read while its BuildID
  is computed: a different table changes the BuildID, and a `refused` or
  `live` entry throws there, even when the source has a stored table. A
  missing `virtualMap` entry throws there today in the same way.

## Compilation Output

The compiler produces two key outputs:

### 1. SQL String
Executable SQL that can be run on the target database.

**Characteristics:**
- Dialect-specific syntax
- Properly aliased and scoped
- Optimized where possible
- Includes necessary CTEs and subqueries

### 2. Metadata
Information needed to process query results.

**Includes:**
- Field names and types
- Rendering hints
- Data structure information
- Annotations and tags
- Required for proper result interpretation and visualization

## SafeRecord Pattern

IR types use `Record<string, V>` (aliased as `SafeRecord<V>`) as string-keyed maps in several places — notably `ModelDef.contents`, `SourceDef.parameters`, `SourceDef.arguments`, and `CompiledQuery.connectionDigests`.

**The problem:** Direct bracket access (`record[key]`) is **unsafe** because `Object.prototype` property names like `"constructor"`, `"toString"`, `"valueOf"` return inherited functions instead of `undefined`. A user naming a source `constructor` would collide with the prototype.

**The solution:** Three utilities in `malloy_types.ts`:

- **`SafeRecord<V>`** — Type alias for `Record<string, V>`. Documents that the record requires safe access patterns.
- **`safeRecordGet(record, key)`** — Returns `record[key]` only if it's an own property; otherwise `undefined`. All read sites must use this (or a `Map`-based lookup) instead of raw bracket access.
- **`mkSafeRecord<V>()`** — Creates a null-prototype object (`Object.create(null)`) typed as `SafeRecord<V>`. All initialization sites that create empty SafeRecords should use this so that even raw bracket reads won't hit prototype properties.

## File Organization

```
src/model/
├── malloy_types.ts               # IR type definitions, SafeRecord utilities
├── query_query.ts                # Root compilation orchestrator (QueryQuery)
├── query_node.ts                 # Query node types used during compilation
├── query_model.ts                # QueryModel interface (entry point from API)
├── query_model_impl.ts           # QueryModel implementation
├── query_model_contract.ts       # Contract types for QueryModel
├── expression_compiler.ts        # Expression tree → SQL expressions
├── constant_expression_compiler.ts # Constant expression evaluation
├── filter_compilers.ts           # Filter compilation
├── stage_writer.ts               # SQL stage/CTE writing
├── sql_block.ts                  # SQL block handling
├── sql_compiled.ts               # Compiled SQL output types
├── field_instance.ts             # Field instances during compilation
├── join_instance.ts              # Join instances during compilation
├── persist_utils.ts              # Persistence/build-plan utilities ([doc/persist/internal.md](../doc/persist/internal.md))
├── relation_bindings.ts          # Host relation bindings: keys, lookup, bound SQL
├── source_def_utils.ts           # SourceDef manipulation utilities
├── utils.ts                      # General compilation utilities (mkModelDef, etc.)
├── index.ts                      # Barrel exports
└── test/                         # Compiler tests
```

## Important Notes

- The compiler is **read-only** with respect to IR - it never modifies IR structures
- Compilation is **stateless** - same IR always produces same SQL (for a given dialect)
- The compiler must handle all valid IR produced by the translator
- SQL generation is deterministic to support caching and testing
- Metadata generation is as important as SQL generation for proper result handling
