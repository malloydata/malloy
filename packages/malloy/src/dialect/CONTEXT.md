# Dialect: Database-Specific SQL Generation

This directory contains dialect implementations — the layer that translates Malloy's database-independent IR into SQL specific to each supported database engine.

## Directory Structure

```
dialect/
├── functions/
│   ├── malloy_standard_functions.ts  # Cross-database standard library definitions
│   ├── util.ts                       # Blueprint types, expansion utilities, def() helper
│   └── CONTEXT.md                    # How to write function templates
├── bigquery/
│   ├── bigquery.ts                   # BigQuery Dialect class
│   ├── function_overrides.ts         # BigQuery overrides for standard functions
│   └── dialect_functions.ts          # BigQuery-only functions
├── duckdb/                           # (same structure per dialect)
├── postgres/
├── snowflake/
├── trino/
├── mysql/
├── databricks/
├── sqlserver/
├── dialect.ts                        # Abstract Dialect base class
└── dialect_map.ts                    # Dialect registry
```

## Functions

Each dialect provides functions through three collections: the cross-database **standard library** (`functions/malloy_standard_functions.ts`), a dialect's **overrides** of standard implementations (`{dialect}/function_overrides.ts`), and its **own functions** (`{dialect}/dialect_functions.ts`). All are declared as blueprints and expanded at startup.

- To **write** a function or dialect SQL for one: [`functions/CONTEXT.md`](./functions/CONTEXT.md).
- To understand how a call is **resolved and emitted** at runtime: [`../doc/functions.md`](../doc/functions.md).

## SQL a dialect returns for an expression

When a dialect writes the SQL for an expression node (`exprToSQL` and the `sql…` methods it
calls), the SQL of each child arrives as a **single term**: text which reads as one operand
whatever is written on either side of it. It can be written beside an operator without adding
parentheses. What the dialect returns is in turn written beside other SQL. The compiler
parenthesizes it for a node with `kids` and for the few others `operandNeedsParens` names; for
every other node (a cast, a truncation, an extraction, a literal) the dialect must return a
single term itself. "Grouping comes from the tree" in
[`../model/CONTEXT.md`](../model/CONTEXT.md) has the whole rule.

## Adding a New Dialect

See [adding-a-new-database.md](../doc/adding-a-new-database.md) for a complete step-by-step guide covering both the Dialect and Connection sides, test data setup, and CI configuration.

A dialect whose database has no boolean value declares `booleanType: 'none'`; what Malloy then accepts and refuses is in [boolean-none.md](../doc/boolean-none.md).

### Escape-function contract

Every dialect must declare three fields that drive identifier and string-literal escaping:

- `identifierQuoteChar` — the character used to quote identifiers, typically `"` or `` ` ``.
- `identifierEscapeStyle` — `EscapeStyle.Doubled` (ANSI: doubling the quote char escapes it; every current dialect except BigQuery) or `EscapeStyle.Backslash` (BigQuery: quoted identifiers use string-literal escape sequences).
- `stringLiteralStyle` — `EscapeStyle.Doubled` for ANSI `''` escaping (Postgres-family) or `EscapeStyle.Backslash` for `\'` escaping (BigQuery, Snowflake, MySQL, Databricks).

`EscapeStyle` is exported from `dialect.ts`; importing it gives the literal-type narrowing for free, so dialect files do not need `as const`.

The base class provides safe implementations of `sqlQuoteIdentifier`, `sqlLiteralString`, and `sqlLiteralRegexp` driven by these flags. If a subclass forgets to set a flag, the base method throws at first use with a message naming the dialect and the missing flag, so a forgotten flag fails CI rather than producing wrong SQL silently.

For `EscapeStyle.Backslash` (BigQuery, Snowflake, MySQL, Databricks), both the literal and identifier paths share `escapeBackslashStyle`, which escapes the backslash, the closing delimiter, and the control characters `\n` / `\r` / `\t`. A raw newline terminates a backslash-style token early in BigQuery ("Unclosed string literal"); the other backslash dialects tolerate it but decode the named escapes to the same bytes, so escaping uniformly keeps values byte-exact. The escape set is deliberately those three control characters — `\0` and the Unicode line/paragraph separators are passed through, since there is no evidence they break these lexers.

A raw newline is also the one value plain `EscapeStyle.Doubled` (`''`) quoting cannot carry safely: the literal is valid SQL, but the SQL indenter (`indent()` in `model/utils.ts`) injects whitespace after every newline, corrupting a multi-line literal. So `PostgresBase.sqlLiteralString` encodes a newline-bearing literal as a Postgres/DuckDB `E'…'` escape string, and `TrinoDialect` overrides that with a Trino/Presto `U&'…'` Unicode-escape literal. These are the only overrides of the base literal methods.

The contract is verified at two levels. `packages/malloy/src/dialect/escape.spec.ts` (connection-free) asserts, for every registered dialect, the byte-exact encoding, fail-fast on a missing flag, field-name injection containment, and the table-path grammar. `test/src/quoting/quoting.db-all.spec.ts` round-trips an adversarial corpus through the real engines — the only honest decode check. A new dialect is covered automatically once registered in `dialect_map.ts`; extend the e2e corpus when you add a character class the escapers must handle.

### Table-path validation contract

Table paths from `connection.table('…')` are checked during translation; virtual-map paths are checked at SQL substitution. Both use the destination dialect's method:

```ts
sqlValidateTableName(input: string):
  | {ok: true; canonical: string}
  | {ok: false; error: string};
```

On success, `canonical` is the SQL fragment that gets pasted directly into `FROM` clauses and stored in `StructDef.tablePath`. There is no separate "quote this table path" step — the validator's canonical form is the SQL form. We never rewrite, auto-quote, or fold the user's input.

**Scope.** `sqlValidateTableName` accepts *names of tables* and the file-path shapes that DuckDB's replacement scans treat as tables. It deliberately rejects table-valued function calls (`read_parquet(...)`, `range(10)`), `LATERAL`, aliases, subqueries, and other things that are valid in a `FROM` clause but compose tables rather than name them. Users who want those use a SQL block (`connection.sql("""SELECT * FROM …""")`).

**Default implementation handles every well-behaved dialect.** Seven of the eight dialects we ship (Postgres, MySQL, Snowflake, Trino, Databricks, BigQuery, SQL Server) all use the same dotted-segment grammar:

```
TablePath = Segment ( '.' Segment )* EOF
Segment   = BareIdent | QuotedIdent
```

What varies between them is purely lexical:
- the **quote character** for `QuotedIdent` (`"` for the ANSI-style dialects, `` ` `` for MySQL, Databricks, BigQuery),
- the **escape style** inside the quoted body (doubled-quote `""` for most, backslash `\X` for BigQuery),
- the **bare-segment character set** (Postgres allows `$`, MySQL allows digit-start, BigQuery allows dashes, Trino is strict ANSI, …).

All three are exposed as `Dialect` properties already: `identifierQuoteChar`, `identifierEscapeStyle`, and `tablePathBareIdentRegex`. The base `sqlValidateTableName` reads them and calls `validateDottedTablePath` from `dialect/table-path.ts`. A new well-behaved dialect just declares its bare-segment regex (and uses the existing escape/quote properties) and inherits the rest:

```ts
// e.g. postgres/postgres.ts
override tablePathBareIdentRegex = /^[A-Za-z_][A-Za-z0-9_$]*/;
// No sqlValidateTableName override needed.
```

The per-dialect regexes were derived empirically by probing the live engines.

**SQL Server wraps the method** to read `[bracketed]` segments as the ANSI-quoted ones they stand for, then hands the ANSI spelling to the default; the canonical form is always ANSI. **One dialect overrides the method outright: DuckDB.** Its grammar isn't a pure dotted-segment shape — it accepts file-path-shaped inputs (`arrests-latest.parquet`, `s3://…`, globs) and explicit single-quoted literals (`'foo.csv'`) in addition to identifier paths. See `duckdb/table-path-parser.ts`. **Do not look at DuckDB as a reference for a normal SQL dialect** — its grammar is intentionally richer than what ANSI SQL allows.

**Defense in depth: `;` and `--` are forbidden in any decoded segment.** Even when a segment is legally quoted, the parser rejects it if the decoded value contains `;` or `--`. Real table names don't contain those, and the rule shuts down a class of injection scenarios in callers that splice the canonical form into other string contexts.

When the validator rejects an input:
- `ImportsAndTablesStep` silently skips the reference (no schemaZone register, no schema-fetch needs-request).
- The AST step (`TableMethodSource.getSourceDef`) re-validates and logs the error at the AST element's source location — the user sees a squiggle on the `connection.table(...)` expression.

Tests:
- `packages/malloy/src/dialect/escape.spec.ts` — per-dialect unit tests with corpora reflecting the live engines' actual behavior.
- `packages/malloy/src/lang/test/table-path-validation.spec.ts` — end-to-end translator-error tests with source-range assertions.
- `test/src/duckdb/table_paths.db-duckdb_all.spec.ts` — DuckDB-specific shapes (file paths, globs).

## Queries on arrays

`array -> { ... }` (experimental) runs a query on the elements of an array of the current row. A dialect declares how in `arrayQueries` (`ArrayQuerySupport`, in `dialect.ts`); undefined means the translator refuses the arrow. It has two forms:

- **One value**: one stage of `aggregate:` with one field (`arrayQueryReturnsValue`), on every dialect with `arrayQueries`. Where `value` is `'lambdas'` it is computed in place by `sqlArrayAggregate`; Trino, Presto and Databricks share `array_lambdas.ts`; DuckDB uses its `flattenNested` too. An aggregate of an array inside the elements (`tags.count()` or `tags.weight.max()` on `items`) is computed in place too: the compiler reads the inner array through a lambda element of its own (`ArrayAggregate.nested`), found from the aggregate's locality or, for `min`, `max` and `count(x)`, which have none, from the array its value reads. Conditions joined by a top-level `and` are placed separately: one which reads the inner array goes in a lambda inside the lambda (`flattenNested`), the rest filter the outer elements. Where `innerLambdaReadsOuter` is false (Snowflake), one condition, or the value, which reads both an element's own fields and the inner array is refused. Where `value` is `'subquery'` it is a correlated subquery over the elements: `sqlUnnestPipelineHead` with `isScalarArray` is its FROM, read `AS base`.
- **An array**: any other query returns its rows as an array of records, only where `arrays` is true, and always as a correlated subquery, whose rows `sqlCreateFunctionCombineLastStage` collects in the stage's order.

The rule is enforced in two places:

- the translator (`ExprArrayQuery`) refuses an array where `arrays` is false, and, where array functions are the only route, a value which is not one aggregate or has a `having:` or `qualify:` (`arrayValueNotOneAggregate`); it also refuses an arrow on an output field of the query;
- the compiler (`QueryQuery.arrayQuerySQL`) computes a value in place where it can. One which reads something other than an element's own fields is a correlated subquery where the dialect has one (`Dialect.arrayQueryHasSubquery`: it computes values that way, or returns arrays), and otherwise a compile error naming what it reads, located at the array the arrow queries.

A correlated subquery's head may be wrapped to add a distinct key (`QueryQuery.generateSQLJoins`), so a dialect whose fields of a nest source read `base` itself must read a named column instead: Postgres's heads all make a JSONB column `value`.

| Dialect | One value | Arrays | Why |
|---|---|---|---|
| DuckDB | lambdas | yes | A correlated subquery over `UNNEST` is a full join, so list functions come first |
| BigQuery | subquery | yes | |
| Postgres | subquery | no | No list lambdas. Its subquery could return arrays; it does not, to keep arrays to two dialects |
| MySQL | subquery | no | No lambdas; a table function's argument cannot reference an outer table from inside a subquery, so an array a subquery made could only be selected |
| Trino | lambdas | no | Its optimizer rewrites only a plain grouping's correlated subquery as a join |
| Presto | lambdas | no | No correlated subquery over an array |
| Snowflake | lambdas | no | No correlated subquery over `FLATTEN`; an inner lambda cannot read the outer one's parameter |
| Databricks | lambdas | no | A correlated subquery cannot feed `EXPLODE` or a higher-order function |

`test/src/datatypes/compound_atomic.db-all.spec.ts` gates each array-query test on these facts.

## Key Source Files

| File | Purpose |
|---|---|
| `functions/malloy_standard_functions.ts` | Standard library: signatures + default implementations |
| `functions/util.ts` | Blueprint types, expansion logic, `def()`, `arg()`, `spread()`, `sql()` helpers |
| `{dialect}/function_overrides.ts` | Dialect's overrides for standard library |
| `{dialect}/dialect_functions.ts` | Dialect-unique function definitions |
| `dialect.ts` | Abstract Dialect base class |
| `array_lambdas.ts` | Aggregates over an array in place, shared by the lambda dialects |
| `shifty_sum_distinct.ts` | Symmetric SUM for the dialects whose hash is a 92 bit integer in a 38 digit decimal (Trino, Presto, Databricks, Snowflake); its header explains the method and states its limits |
| `dialect_map.ts` | Dialect registry |
| `../lang/ast/expressions/expr-func.ts` | Parser-side: function call AST, overload resolution |
| `../lang/ast/types/global-name-space.ts` | Assembles standard functions + overrides across all dialects |
| `../lang/ast/types/dialect-name-space.ts` | Loads dialect-specific functions |
| `../model/expression_compiler.ts` | SQL generation: template expansion, aggregate/analytic handling |
