/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {ModelDef} from '../../model/malloy_types';
import {
  TestTranslator,
  errorMessage,
  model,
  warningMessage,
} from './test-translator';
import './parse-expects';

// An element warning (logged by `MalloyElement.log`) and a parse-tree visitor
// warning, to suppress.
const nullTyped = warningMessage(
  'null value defaults to type number, use "null::TYPE" to specify correct type'
);
const sqlIsNull = warningMessage(
  "Use 'is null' to check for NULL instead of '= null'"
);

/** The model `t` translates to, with no problems. */
function modelDefOf(t: TestTranslator): ModelDef {
  expect(t).toTranslate();
  const modelDef = t.translate().modelDef;
  if (modelDef === undefined) throw new Error('no model');
  return modelDef;
}

/** The model `src` translates to, with no problems, over `internalModel`. */
function translated(src: string, internalModel?: ModelDef): ModelDef {
  return modelDefOf(
    new TestTranslator(src, internalModel ? {internalModel} : {})
  );
}

describe('file flags', () => {
  test('a flag below the text it governs is in force', () => {
    expect(model`
      source: s(p::number) is a
      ##! experimental.parameters
    `).toTranslate();
  });

  test('a block annotation on route ! is a flag', () => {
    expect(model`
      ##|!
        experimental.parameters
      |##
      source: s(p::number) is a
    `).toTranslate();
  });

  test('a MOTLY error in a file flag is an error', () => {
    expect(model`
      ##! suppress { a =
      source: s is a
    `).toLog(errorMessage('Expected a value'));
  });

  test('an unclosed block is reported as unclosed, not as a flag', () => {
    expect(model`
      ##|! suppress {
      source: s is a
    `).toLog(errorMessage(/Multi-line annotation is not closed/));
  });

  test('an extension starts from every layer before it', () => {
    const base = translated('##! experimental.parameters\nsource: s is a\n');
    const middle = translated(
      '##! suppress { null_typed_field_definition }\nsource: m is s\n',
      base
    );
    expect(middle.compilerFlagSrc).toEqual([
      '##! experimental.parameters\n',
      '##! suppress { null_typed_field_definition }\n',
    ]);
    translated(
      `
source: p(x::number) is a
source: t is m extend { dimension: n is null }
`,
      middle
    );
  });

  test("an imported file's flags do not govern the importer", () => {
    const t = new TestTranslator(`
import "child"
source: t is a extend { dimension: n is null }
`);
    t.update({
      urls: {
        'internal://test/langtests/child':
          '##! suppress { null_typed_field_definition }\nsource: c is a\n',
      },
    });
    expect(t).toLog(nullTyped);
  });

  test("an imported file's flags do not reach an extension of the importer", () => {
    const t = new TestTranslator('import "child"\nsource: t is a\n');
    t.update({
      urls: {
        'internal://test/langtests/child':
          '##! experimental.parameters\nsource: c(p::number) is a\n',
      },
    });
    const def = modelDefOf(t);
    expect(def.compilerFlagSrc).toBeUndefined();
    expect(
      new TestTranslator('source: u(p::number) is a\n', {internalModel: def})
    ).toLog(errorMessage(/parameters/));
  });

  test("the importer's flags do not govern an imported file", () => {
    const t = new TestTranslator(`
##! suppress { null_typed_field_definition }
import "child"
`);
    t.update({
      urls: {
        'internal://test/langtests/child':
          'source: c is a extend { dimension: n is null }\n',
      },
    });
    expect(t).toLog(nullTyped);
  });
});

describe('suppress', () => {
  test('a file flag suppresses a warning anywhere in the file', () => {
    expect(model`
      source: s is a extend { dimension: n is null }
      ##! suppress { null_typed_field_definition }
    `).toTranslate();
  });

  test('a name in backticks is the code as logged', () => {
    expect(model`
      ##! suppress { \`null-typed-field-definition\` }
      source: s is a extend { dimension: n is null }
    `).toTranslate();
  });

  test('a code with dashes and no backticks names nothing', () => {
    expect(model`
      ##! suppress { null-typed-field-definition }
      source: s is a extend { dimension: n is null }
    `).toLog(nullTyped);
  });

  test('suppress.name names a code', () => {
    expect(model`
      ##! suppress.null_typed_field_definition
      source: s is a extend { dimension: n is null }
    `).toTranslate();
  });

  test('a suppress of another code leaves the warning', () => {
    expect(model`
      ##! suppress { some_other_warning }
      source: s is a extend { dimension: n is null }
    `).toLog(nullTyped);
  });

  test('an object flag on a source covers only that source', () => {
    expect(model`
      #! suppress { null_typed_field_definition }
      source: s is a extend { dimension: n is null }
      source: t is a extend { dimension: n is null }
    `).toLog(nullTyped);
  });

  test('an object flag on a field', () => {
    expect(model`
      source: s is a extend {
        dimension:
          #! suppress { null_typed_field_definition }
          n is null
      }
    `).toTranslate();
  });

  test('an object flag on a block of fields', () => {
    expect(model`
      source: s is a extend {
        #! suppress { null_typed_field_definition }
        dimension: n is null, m is null
      }
    `).toTranslate();
  });

  test('an object flag on a query', () => {
    expect(model`
      #! suppress { null_typed_field_definition }
      run: a -> { group_by: n is null }
    `).toTranslate();
  });

  test('an object flag on a source does not reach a source made from it', () => {
    expect(model`
      #! suppress { null_typed_field_definition }
      source: s is a
      source: t is s extend { dimension: n is null }
    `).toLog(nullTyped);
  });

  test('errors are never suppressed', () => {
    expect(model`
      ##! suppress { field_not_found }
      source: s is a extend { dimension: n is nope }
    `).toLog(errorMessage(/nope/));
  });

  test('a warning from the visitor is suppressed by a file flag', () => {
    expect(model`
      source: s is a extend { where: astr = null }
      ##! suppress { sql_is_null }
    `).toTranslate();
  });

  test('a warning from the visitor is not suppressed by an object flag', () => {
    expect(model`
      #! suppress { sql_is_null }
      source: s is a extend { where: astr = null }
    `).toLog(sqlIsNull);
  });
});
