/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {CharStreams} from 'antlr4ts';
import {Interval} from 'antlr4ts/misc/Interval';
import {LongTextCharStream} from '../run-malloy-parser';
import {TestTranslator} from './test-translator';
import './parse-expects';

// In V8, antlr4ts throws "Maximum call stack size exceeded" when asked for
// more than about 120,000 characters of source text at once
// (tunnelvisionlabs/antlr4ts#501). Each text below is longer than LONG.
const LONG = 150_000;

// A hundred values of about 1,600 characters. Each has an astral character in
// it, so positions in the stream, which count code points, are not offsets in
// the string.
function values(): string[] {
  const filler = 'x'.repeat(1600);
  return Array.from({length: 100}, (_, i) => `${i} Zoë 北京 🎮𝔘 ${filler}`);
}

describe('source text longer than antlr4ts can read at once', () => {
  test('a where: clause', () => {
    // Long values keep the `or` chain short: past a few thousand terms, the
    // translator's recursion over the chain overflows the stack.
    const clause = values()
      .map(v => `astr = '${v}'`)
      .join(' or ');
    expect(clause.length).toBeGreaterThan(LONG);
    const m = new TestTranslator(`source: s is a extend { where: ${clause} }`);
    expect(m).toTranslate();
    expect(m.getSourceDef('s')?.filterList?.[0].code).toBe(clause);
  });

  // The text of one long token, read by antlr4ts.
  test('a SQL block', () => {
    const sql = `SELECT * FROM aTable WHERE astr IN (${values()
      .map(v => `'${v}'`)
      .join(', ')})`;
    expect(sql.length).toBeGreaterThan(LONG);
    const m = new TestTranslator(`source: s is _db_.sql("""${sql}""")`);
    expect(m.translate().compileSQL?.selectStr).toBe(sql);
  });
});

describe('LongTextCharStream', () => {
  // A stream holds text of one-byte characters as bytes, other text of BMP
  // characters as UTF-16 code units, and text with an astral character as
  // code points; in each, a position is one character.
  const samples = [
    ['one-byte', 'Zoë, Chloé; '],
    ['BMP', 'Zoë, 北京; '],
    ['astral', '🎮 𝔘, 北京; '],
  ];

  test.each(samples)(
    'reads every span of %s text in pieces as antlr4ts reads it whole',
    (_kind, sample) => {
      const text = sample.repeat(3);
      const size = Array.from(text).length;
      const stream = CharStreams.fromString(text);
      const inPieces = new LongTextCharStream(stream, 4);
      for (let a = -2; a <= size + 1; a++) {
        for (let b = a - 1; b <= size + 1; b++) {
          const span = Interval.of(a, b);
          expect(inPieces.getText(span)).toBe(stream.getText(span));
        }
      }
      expect(inPieces.getText(Interval.of(0, size - 1))).toBe(text);
    }
  );

  test('reads a long text 8192 characters at a time', () => {
    const text = '🎮 𝔘, 北京, Zoë; '.repeat(20_000);
    const stream = CharStreams.fromString(text);
    const getText = jest.spyOn(stream, 'getText');
    const inPieces = new LongTextCharStream(stream);
    expect(inPieces.getText(Interval.of(0, inPieces.size - 1))).toBe(text);
    const longest = Math.max(
      ...getText.mock.calls.map(([span]) => span.length)
    );
    expect(longest).toBe(8192);
  });
});
