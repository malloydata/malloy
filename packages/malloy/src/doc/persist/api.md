# Persistence — the API

**Status:** experimental, gated by `##! experimental.persistence`

Persistence lets an expensive source be computed once, written to a table, and
substituted for its own SQL when a query uses it. Three pieces:

- **The annotation** — `#@ persist` marks a source as one that should be
  materialized. It changes nothing about what the source *means*.
- **The builder** — an application that walks the model, runs `CREATE TABLE`,
  and records what it built in a *manifest*.
- **The manifest** — a map from `BuildID` (a hash of the source's SQL and its
  connection) to a table name. The compiler consults it and substitutes the
  table for the source's SQL.

The core provides exactly those three primitives: annotation, a
dependency-ordered build plan, and compile-time substitution. When to build,
what to name tables, how to invalidate, what to do about failures, and how to
handle environments are all the builder's business — see
[Building persistent sources](#building-persistent-sources).

For the implementation, see [internal.md](internal.md). These two documents
and the code are the design of record; a disagreement between them is resolved
here, in the source tree. The feature's origin is **WN-0022** in the
[whatsnext](https://github.com/malloydata/whatsnext) repository
(`wns/WN-0022-persistence/`), kept for the history of why.

## Malloy syntax

```malloy
##! experimental.persistence

source: flights is duckdb.table('flights.parquet') extend {
  measure: flight_count is count()
}

#@ persist name=by_carrier
source: by_carrier is flights -> {
  group_by: carrier
  aggregate: flight_count
}

// Persistence is inherited through extend
source: enriched_carriers is by_carrier extend {
  dimension: upper_carrier is upper(carrier)
}

// ...and opted out of
#@ -persist
source: not_persisted is by_carrier extend { /* ... */ }

// %{ } interpolation resolves against the manifest too
#@ persist name=embeddings
source: embeddings is conn.sql("""
  SELECT * FROM ML.GENERATE_EMBEDDING(
    MODEL `my_model`,
    (SELECT content, id FROM %{ by_carrier })
  )
""")
```

Only sources backed by a computation can be persisted: `query_source`
(`source: x is y -> {...}`) and `sql_select` (`source: x is conn.sql("...")`).
A table source has nothing to materialize; a composite source is not supported.

`#@` is the persistence route (see [Prefix and route](../../../../../CONTEXT.md)).
The core reads exactly one thing from it: whether `persist` is present.
Everything else in the annotation is builder metadata. `name=` is a convention
of `malloy-cli build`, which uses it as the table name and errors without it;
another builder is free to name tables its own way. The value is MOTLY, so
anything beyond a bare identifier needs quoting — `name="sales.by_carrier"`,
not `name=sales.by_carrier`.

Inheritance falls out of annotation inheritance: an extending source inherits
the base's annotations, so it inherits `persist`. `#@ -persist` removes the
property and breaks the chain.

The `##! experimental.persistence` flag is required, in the model's own text
or in a model it extends; a file the model imports does not lend it. See
[../compiler-flags.md](../compiler-flags.md).

## The manifest file

```json
{
  "entries": {
    "3f9a…": {"tableName": "by_carrier"},
    "b241…": {"tableName": "analytics.origin_summary"}
  },
  "strict": true
}
```

The default location is `<configDir>/MANIFESTS/malloy-manifest.json`, where
`MANIFESTS` is the config's `manifestPath` (ALL CAPS to signal a generated
artifact; no dot prefix so it stays visible). `Manifest.loadText()` also
accepts the legacy flat form — `{"<buildId>": {"tableName": …}, …}` with no
`entries` key.

Every `tableName` must be a canonical table path for its dialect. This is
enforced everywhere a name can enter the system: `Manifest.update()`,
`Manifest.loadText()`, the Runtime's file read, and again at compile time.

`strict` controls what happens when a persist source's BuildID is *not* in the
manifest — see [Strict mode](#strict-mode).

## Running queries against persisted tables

This is the query runner's view: VS Code, a notebook server, a query service.

```typescript
import '@malloydata/malloy-connections'; // registers connection factories
import {Runtime, discoverConfig} from '@malloydata/malloy';

const config = await discoverConfig(startURL, ceilingURL, urlReader);
const runtime = new Runtime({config, urlReader});

const result = await runtime.loadQuery(modelURL).run();
```

That is the whole setup. On the first query that could use persistence, the
Runtime reads `config.manifestURL` through its `URLReader`, caches the result,
and substitutes tables for any persist source it finds an entry for. If the
manifest is absent or empty, sources expand inline and persistence is
invisible.

A manifest can also be supplied directly, which bypasses the auto-read:

```typescript
const runtime = new Runtime({config, urlReader, buildManifest});
// ...or later
runtime.buildManifest = buildManifest;   // undefined clears it
```

and overridden for one query:

```typescript
import {EMPTY_BUILD_MANIFEST} from '@malloydata/malloy';

// The SQL as if nothing had ever been built
const rawSQL = await runtime
  .loadQuery(modelURL, {buildManifest: EMPTY_BUILD_MANIFEST})
  .getSQL();
```

Precedence: per-query `options.buildManifest` > explicit `Runtime` manifest
(constructor or setter) > lazily-read `config.manifestURL` > none. Setting the
Runtime property drops the cached auto-read promise, so the next compile sees
the new value rather than a stale soft miss.

### What happens when things are missing

- **No manifest file** — soft miss. No substitution, no error. This is the
  ordinary case for a project that does not use persistence.
- **Manifest file present but unparseable** — the Runtime yields
  `{entries: {}, loadError}`. Non-strict compiles still fall through to inline
  SQL; strict compiles include the load error in the throw, so the user learns
  *why* every entry appears to be missing.
- **Empty and non-strict** — treated as no manifest at all; persistence checks
  are skipped entirely.
- **Manifest without `##! experimental.persistence` on the model** — an
  explicitly-passed non-empty manifest throws
  (`runtime-manifest-needs-persistence-flag`), because the caller clearly meant
  it. A manifest that merely came from config is silently ignored.
- **A query under given values the table was not built for** — a miss, like
  any other. A persisted source whose SQL reads a `given:` has a table per
  value (see [Givens](#givens)); a query supplying a different value computes
  a different BuildID, and so runs inline, or throws under `strict`.

### Strict mode

When `strict` is true, a persist source whose BuildID is not in the manifest
throws (`runtime-manifest-strict-miss`) instead of falling through to inline
SQL. That is the difference between finding out at compile time that a table
was never built and finding out from the bill for the query that ran instead.

Strict lives in the manifest file so it travels with it, and an application can
override it before handing the manifest to a Runtime:

```typescript
manifest.strict = false;
```

`malloy-cli build` sets `strict: true` on a manifest it creates, and never
changes the flag on one that already exists — so the setting is yours to keep
once made.

The useful spectrum: **no manifest** during development, everything inline;
**partial manifest** for incremental builds, some sources built and some not,
which the compiler does not care about; **full manifest, strict** in
production.

## Building persistent sources

`malloy-cli build` is the production builder;
[`scripts/simple_builder/build.ts`](../../../../../scripts/simple_builder/build.ts)
is a teaching implementation of the same contract with the config discovery,
multi-connection support, and error reporting stripped out. Read it alongside
this section.

### What to build

```typescript
const model = await runtime.loadModel(modelURL).getModel();
const {connections, tagParseLog, unbuildable} =
  await runtime.getBuildTargets(model);
// throws without ##! experimental.persistence
```

A **target** is one table:

| Member | Meaning |
|---|---|
| `buildId` | The manifest key: a hash of `sql` and the connection's digest |
| `connectionName` | Where it gets built |
| `sql` | The BuildID SQL — fully inlined, already hashed. Not the SQL you execute |
| `buildSQL(manifest)` | The SQL you execute: dependencies in `manifest` are read from their tables |
| `readsGivens` | Whether the SQL reads a given, making this one table of possibly several |
| `dependsOn` | The targets that must exist first |
| `sources` | Every persist source in the model that maps onto this table |

**Connections come first** because they are the largest cut of parallelism. A
query cannot cross a connection, so no dependency does either, and each entry
in `connections` is a wholly independent build needing no coordination with any
other.

Within one, `targets` is in dependency order — everything a target depends on
comes before it — so a serial builder is a `for` loop and nothing else. A
builder that wants concurrency reads `target.dependsOn` and starts each target
the moment the things it reads are done, which waits on strictly less than
batching by depth would. `ConnectionBuild` in `types.ts` carries both loops.

`tagParseLog` carries errors from parsing the `#@` annotations. Report them; a
malformed annotation is a build problem.

It compiles every persist source in the model, because a BuildID is a hash of
SQL. A source whose SQL cannot be written — it reads a `given:` the build has
no value for, a virtual source the build's `virtualMap` has no entry for, or
anything else the compiler reports as a problem with the source — is not a
target. It comes back in `unbuildable` with the problem, and so does every
source that reads it, since that source's SQL inlines it. The rest of the model
is planned as usual. Report them; whether an unbuildable source fails the build
is the builder's call. A failure inside the compiler itself still throws.

### Givens

A persisted source whose SQL reads a `given:` is built once per value: the
value is in the SQL, so it is in the BuildID. Both the build and a query compile
the key's SQL under the given values in effect — the build's, or the query's —
so a query running under the values a table was built with finds it, and one
running under other values misses and runs inline, or throws under `strict`.

A build runs under the Runtime's givens (the config givens file and the
constructor's `givens`), with the declaration defaults beneath them, and
whatever `getBuildTargets(model, {givens})` layers on top, the way a query's
`.run({givens})` does. A finalized given is refused there the same way. One
table per value means one call per value:

```typescript
for (const tenant of tenants) {
  const {connections} = await runtime.getBuildTargets(model, {
    givens: {TENANT: tenant},
  });
  // build each connection's targets against the one Manifest
}
```

A source that reads a given with no default and no value in the build is
`unbuildable`, with `runtime-persist-given-no-value`, which names the given.
That given is always one this model can supply: importing a persisted source
whose SQL reads a given the importer does not surface, and that has no
default, is a translate error (`unsatisfied-given-in-persist-source`), since no
build or query from the importer could ever use it. Import the given by name
alongside the source.

`target.readsGivens` says the table is one such variant. It is what a builder
needs to name tables correctly: `name=` is one name for what may be several
tables, so a builder either refuses it on a target that reads givens or works
the BuildID into the name. A given used only in a `where:` added by `extend`
is outside the persisted relation — the table holds every row and each query
reads its own slice — so it neither splits the table nor sets `readsGivens`.

**One table, several sources** is the normal case, not an edge case —
`#@ persist` is inherited and `extend` does not change the SQL a source
compiles to, so extending or renaming a persisted source produces another name
for the same table. `target.sources` holds all of them, which is also the only
place two sources asking for different `name=` values on one table can be seen.

### `getBuildPlan()` — deprecated

`model.getBuildPlan()` was the previous entry point and will be removed once
the builders have moved. It reports *sources* keyed by `sourceID`, and a
sourceID does not name a table — several sources routinely share one — so a
builder on it has to compute the BuildIDs, discover the collisions, and find an
ordering itself. Every builder that tried got some part of it wrong.

Three traps if you are still on it: `BuildGraph.nodes` is typed `BuildNode[][]`
but always holds one entry; the ordering is in each node's `dependsOn`; and its
roots are the sources *nothing depends on*, which for a persisted source with
an extension is the extension, never the source that declared it.

### PersistSource

From `target.sources[]`, or `plan.sources[sourceID]`:

| Member | Meaning |
|---|---|
| `name`, `sourceID` | The source's name, and its stable `"name@modelURL"` identity |
| `connectionName`, `dialectName`, `dialect` | Where and how it will be built |
| `location` | Where it was declared, to report a build problem against |
| `annotations`, `modelAnnotations` | `annotations.parseAsTag('@')` reads the builder's own `#@` properties |

`tagParse()`, `getTaglines()`, and `annotation` are deprecated in favor of
`annotations`. `getSQL()` and `makeBuildId()` are deprecated in favor of the
target's `sql`, `buildId`, and `buildSQL()`: they compile under whatever the
caller passes, so they can disagree with the key the build computed, and the
target's cannot.

### Two SQLs, and why

A target carries two SQL strings for one table, and a builder needs both:

- **BuildID SQL** — `target.sql`. Fully inlined, no substitution. This is what
  gets hashed. Because it never mentions a materialized table, the BuildID is
  the same no matter what has been built already, so build order cannot change
  a cache key.
- **Build SQL** — `target.buildSQL(manifest)`. Dependencies already in the
  manifest are replaced by their table names. This is what you execute: it
  reads from the tables you just built instead of recomputing them inline.

Both are generated under the same given values and `virtualMap`, the build's,
so the table that gets built is the one its key describes. The manifest is the
only thing the builder adds.

Both compile with `finalize=false`, so what comes back is the bare source
`SELECT`. The build-time key must equal the key the compiler recomputes at
serve time; on a dialect with a final stage (Postgres) a finalized SQL would
diverge from it and the table would be materialized under a key nothing ever
looks up.

### The Manifest class

`Manifest` is the builder's handle on manifest state. It does no IO — the
caller reads and writes the file with whatever it already has.

```typescript
const manifest = new Manifest();
manifest.loadText(jsonText);          // replaces all state

manifest.buildManifest;               // live BuildManifest — a stable reference
manifest.strict;                      // get/set
manifest.update(buildId, {tableName});// add or replace, and mark active
manifest.touch(buildId);              // mark active without changing it
manifest.activeEntries;               // only what this run touched or updated
```

Two properties carry the weight:

`buildManifest` is a **stable reference** — `loadText()` and `update()` mutate
the same object. That is what makes a dependency chain work inside one build
run: `update()` a target and the very next `buildSQL(manifest.buildManifest)`
sees its table name instead of its inline SQL. It also means a Runtime handed this
reference always sees current data without reassignment.

`activeEntries` is **how garbage collection works**. Write it, not
`buildManifest`, and entries from previous builds that this run never
referenced are pruned. A separate pass can then drop the orphaned tables.

### The builder contract

1. **Load** the existing manifest, if any, with `Manifest.loadText()`.
2. **Compile** the model. Do not pass the manifest here; substitution happens
   in step 4.
3. **Plan** with `runtime.getBuildTargets(model)`, or
   `getBuildTargets(model, {givens, virtualMap})` to build under values other
   than the Runtime's. Report `unbuildable` as you see fit.
4. **Build** each connection's targets in the order given. Per target: if the
   manifest already has `target.buildId`, `touch()` and move on; otherwise
   `CREATE TABLE` from `target.buildSQL(manifest.buildManifest)` and
   `update()` the manifest immediately, so whatever depends on it sees the
   table.
5. **Write** `manifest.activeEntries`.

Over several model files, keep one `Manifest` for the whole run. `touch()` and
`update()` accumulate across files, so `activeEntries` prunes against
everything the run referenced rather than against the last file.

### Turning a name into a table

`#@ persist name=…` is user-supplied text, and the manifest requires a
canonical table path. `PersistSource.dialect.sqlValidateTableName(name)` is the
bridge — it returns `{ok: true, canonical}` or `{ok: false, error}`.

**Build with the canonical form and record that same form in the manifest.**
For most dialects `canonical` is the input verbatim, so the distinction is easy
to miss; DuckDB's file-path branch is the exception, quoting the input to make
it a legal table reference. Create one name and record the other and the
manifest ends up naming a table that was never created — sometimes loudly, when
the raw text isn't canonical anywhere and `update()` rejects it, and sometimes
silently, when it happens to be canonical in some *other* dialect's grammar.

Note that a name is only consulted when a source is actually built. Because the
BuildID hashes SQL, editing `name=` alone leaves the BuildID unchanged: the
existing entry still matches, gets touched, and keeps its old table name. A
rename takes effect the next time the source's SQL changes, or when you force a
rebuild.

A target that `readsGivens` is one of possibly several tables under one
`name=`; see [Givens](#givens).

### Freshness is yours

The core knows only whether a BuildID is present in the manifest. It has no
notion of age, and no notion of whether the table the entry names still exists.
A manifest routinely outlives its database — a file deleted, a project copied
without its data directory, a restore that skipped it — and a builder that
trusts the entry blindly reports "up to date" over nothing at all.

Staleness detection is entirely the builder's; the core takes no position. A
builder that wants it can probe before trusting a skip — compiling `source: __x
is <conn>.table('<tableName>')` and rebuilding if that fails proves the entry
can actually back a query, rather than that something merely exists in the
catalog. Age limits, schedules, environment rules are all the same: builder
policy, invisible to the core.

## Limitations

- Parameterized sources are not supported with persistence.
- Composite sources were designed out, not overlooked. A composite cannot be
  persisted, and the walk does not follow its `sources[]`, so a persisted
  source reached only through a composite is invisible to a builder and nothing
  says so.
