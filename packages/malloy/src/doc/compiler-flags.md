# Compiler flags

An annotation is text attached to a model or an object, kept and handed to any
application that asks for it; each application decides what the annotations
it reads mean. The Malloy translator is one such application, and an
annotation on route `!` is a **compiler flag**: an instruction to the
translator. A flag is stored and travels like any other annotation. What makes
it a flag is how and when the translator reads it. There are two kinds.

- A **file flag**, `##! ...`, is an instruction about the whole file.
- An **object flag**, `#! ...` on a source, query, view, field, or any other
  annotatable object, is an instruction about the text of that object.

A flag is written in MOTLY, like any tag. `##! experimental.parameters` and
`#! suppress { null_typed_field_definition }` are flags.

The translator reads flags once, while it translates the text they are written
in, and gives them no meaning afterwards. Anything a model or an object needs
after translation belongs on a route whose reader reads it then, not on `!`.
The one exception is the two Foundation API checks of
`experimental.persistence` (below), which are to be removed (#3112).

## File flags

The translator gathers a file's flags before it builds the file's AST: a pass
over the parse tree collects every `##` annotation on route `!` that is a
statement of the document, single-line and block alike. (A `##` inside a
source or a query is an error, not a flag.) Every gathered flag is in force for
the whole file, wherever it is written, and every reader sees the same set,
whether it runs while the parse tree is walked into the AST or while the AST is
translated to IR.

The set for a file is the flags recorded on the model it extends, if any,
followed by the flags written in the file. Where two flags disagree, the later
one wins.

A file flag is a pragma. It governs the file it sits in and does not cross
`import`: an imported file's flags have no effect on the importer's text, so a
file never compiles in one place and fails in another because of text it does
not contain. Extension carries flags, because an extension continues the base's
text.

The `ModelDef` a translation produces records the set its text was translated
under, as `compilerFlagSrc`. Extending a model starts from that record, so
each model in a chain of extensions holds the flags of every layer before it,
followed by its own. The record is the only place flags are read from after
translation: a model's annotations record what each file wrote, not what was
in force.

`compilerFlagSrc` is written where the `ModelDef` itself is built
(`Document.modelDef()`), so every way of extending a model sees it. A
`ModelDef` made without translating text has no record, and extending it starts
from no flags. A serialized Explore carries the record, so a round trip through
`toJSON` and `fromJSON` keeps it.

A MOTLY error in a file flag is logged as `tag-parse-error` at that note, once,
by the gathering pass.

The readers of file flags are the experiment checks (`inExperiment`, in the
parse-tree visitor and on `MalloyElement`), the experimental-dialect check, and
warning suppression, all of which read the translation's gathered set, and the
two Foundation API checks of `experimental.persistence`
(`Model.requirePersistence`, and the build-manifest check when a query runs),
which read a model's `compilerFlagSrc` through `hasPersistenceFlag`.

### Experimental dialects

A file acknowledges an experimental dialect with
`##! experimental.dialect.NAME` wherever it takes one on: where it first names
a connection on that dialect in `.table()` or `.sql()`, and at an `import` that
brings in a source or query on one. Each is checked at the statement that does
it, once per dialect per file. The test suites run experimental dialects
without the flag by marking the dialect under test accepted
(`Dialect.acceptExperimental()`), not by adding flags. Nothing reads the flag
after translation: the IR records each source's dialect.

## Object flags

The object flags in force at an element (`objectCompilerFlags()` on
`MalloyElement`) are the route `!` notes in the `notes` and `blockNotes` of
that element and of every element that encloses it, parsed together as one
MOTLY tag, the outermost first, so a flag written closer to the text wins. An
`inherits` chain is never read. Nothing else reads object flags, apart from the
composite-source prototype below.

A flag instructs the translator about the text it is written on. Text written
elsewhere was translated where it was written, under the flags in force there.
So when `source: b is a extend { ... }` is translated, a flag on `a` says
nothing about the text inside `b`'s `extend`, even though `a`'s annotation is
in `b`'s inherited chain; the same holds for a refined view or query, a field
named in a query, a rename, and every other place an annotation inherits.

Two kinds of element hold annotations taken from IR in their own annotation.
A `run:` statement writes its query's inherited chain into it; reading `notes`
and `blockNotes` leaves that chain out. The references a refined query rebuilds
from IR take that field's annotations from the refined view, but a rebuilt
reference never logs a warning, so its notes are never consulted.

Composite sources are a prototype, and one thing the prototype needs is
metadata on a source. While the experiment lasts, that metadata rides on the
source as an object flag, `#! experimental { partition_composite { ... } }`.
This is not how an object reads its compiler flags, and it has to change before
composite sources stop being experimental.

## Suppressing warnings

`suppress` names warnings the translator does not report.

```malloy
##! suppress { null_typed_field_definition }

#! suppress { `null-typed-field-definition` }
source: users is ... extend {
  dimension: unknown is null
}
```

A `suppress` names a code as a property: `suppress { name }`, or
`suppress.name`. A name is a message code, written either in backticks exactly
as it is logged, or with every `-` replaced by `_`. A code with dashes and no
backticks does not parse as one name: MOTLY reads `null-typed-field-definition`
as `null` with `typed`, `field` and `definition` removed, and it suppresses
nothing. Names are not checked against the codes that exist; a name that
matches no code does nothing, and the warning it meant to suppress is still
reported.

A warning with code `c` is suppressed where `c`, or `c` with every `-`
replaced by `_`, is named by a `suppress`:

- in the file's flags, or
- in the object flags in force at the element which logs it.

A `suppress` written on any of the elements enclosing the warned text is
enough. What MOTLY's removal and replacement gestures (`-name`, and
`suppress: { ... }`) do to a `suppress` written further out is whatever
MOTLY's merge of those notes produces; it is not part of this design, and
nothing relies on it.

In a source, `where:`, `primary_key:`, `accept:`/`except:` and `timezone:` take
no annotation: a `#!` written above one is a lone annotation and does nothing.
To suppress a warning in one of them, put the `suppress` on the source.

Only warnings are suppressed: a message logged as a warning, whether its
definition or the code logging it makes it one. Errors and debug messages are
always reported.

### Where suppression happens

The root translator's logger records every message from the whole tree of
files in one log, so file-level suppression happens there. Each translation,
when it has gathered its file flags, gives them to the root logger
(`setFileFlags`), keyed by the file's URL. The logger drops a warning when the
flags of the file at its `at.url` suppress its code. A dropped warning is
never recorded and never sent to the event stream. A message with no `at` is
never dropped. A warning is logged at the location of the element that logs
it, in the file being translated, which is what makes its `at.url` the right
key.

Object-level suppression happens in `MalloyElement.log`, which asks the
element's object flags before it passes a warning to the logger. Both levels
use one rule, `suppresses` in `parse-log.ts`.

A warning logged by the parse-tree visitor has no element yet: the visitor
builds a child before the object that encloses it, and reads that object's
annotations afterwards. Such a warning can be suppressed only by a file flag.
The visitor logs few warnings: SQL-style syntax with a Malloy replacement,
`now()` written as a call, and problems with annotations themselves.
