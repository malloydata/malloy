# Filter Expressions

A filter expression is the text inside `f'...'`, applied to a value with `~` or `!~`. What users can write is documented at [Filter Expressions](https://docs.malloydata.dev/documentation/language/filter-expressions). This package turns that text into filter IR and back.

## One language per type

There are four languages: string, number, boolean, and temporal, which covers `date`, `timestamp` and `timestamptz`. The text doesn't say which language it is in; the type of the value it is applied to decides. `f'1, 2'` is a list of numbers against a number and a list of strings against a string.

The languages look alike but are separate, each with its own parser and its own IR. A change to something they share, like `null` or `none`, is made in each one.

## Combining clauses

Clauses are combined left to right, and no combining operator has precedence over another. Any other grouping takes parentheses.

- **Number and temporal** combine with `and` and `or`. In a number filter a comma separates the values of one clause.
- **String** combines with `;` (and) and `|` (or), and also has comma lists. A comma list says what to match, and `-` marks what to leave out; if every item has a `-`, it matches everything else. Order doesn't matter.
- **Boolean** filters can't be combined.

## From text to SQL

1. **Text to filter IR.** `StringFilterExpression.parse()` in this package, and the same for `Number`, `Boolean` and `Temporal`. The types are in `src/filter_interface.ts`.
2. **Filter IR to SQL.** `FilterCompilers` in `packages/malloy/src/model/filter_compilers.ts`.

A model holds the text, never the filter IR. In the `Expr` IR, `x ~ f'...'` is a `filterMatch` node whose filter is a `filterLiteral` holding the source text, or a parameter or a given which supplies the text later. Whatever needs the meaning of a filter parses the text again, and SQL generation is the first place where the text is always known.

`parse()` returns `parsed: null` both for a syntax error and for an empty filter, which matches everything. Only an error puts something in `log`.

`unparse()` turns filter IR back into text, so a program can edit a filter. It never adds parentheses. A program which puts one combination inside another has to put a `()` node around the inner one, or the text will mean something else.

## Changing a language

The translator also reads filter IR, to decide things about the query. `packages/malloy/src/lang/inner-joins.ts` asks whether a filter can match `NULL`, and `packages/malloy/src/lang/composite-source-utils.ts` asks whether it allows only one value. Check both when a change alters which rows a filter matches: their answers have to agree with the SQL.

A new string, number or temporal operator also goes in the list in `isStringFilter`, `isNumberFilter` or `isTemporalFilter`. If it is missing there, `parse()` returns `parsed: null` with an empty `log`, and the filter matches everything.

The boolean parser is written by hand. The others are [peggy](https://peggyjs.org/) grammars in `src/grammars/`, and `src/lib/` is generated from them.

Tests here check the IR and the round trip through `unparse()`. Which rows a filter matches is tested on real databases, in `test/src/filter_expressions/`.
