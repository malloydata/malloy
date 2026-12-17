/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

// Choosing between charts, checked against the built renderer with all of
// its built-in plugins registered: an explicit `viz` wins over every chart
// tag, and two chart tags without `viz` log an error.

import {coreDatabase} from '../test_database';

const core = coreDatabase();
const runtime = core.runtime;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let MalloyRenderer: any;

beforeAll(async () => {
  // The renderer bundle reads `window` while loading (see render-validator).
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  global.window = global.document.defaultView;
  MalloyRenderer = (await import('@malloydata/render')).MalloyRenderer;
});

afterAll(async () => {
  // eslint-disable-next-line @typescript-eslint/ban-ts-comment
  // @ts-ignore
  delete global.window;
  await core.shutdown();
});

const SQL_SOURCE = 'db.sql("SELECT 1 as val, \'a\' as str")';

/**
 * Compile query `q`, set it on a renderer, and return the `renderAs()` value
 * of its top-level field `fieldName` plus every log message for the result.
 */
async function renderAs(
  malloySource: string,
  fieldName: string
): Promise<{renderAs: string; logs: string[]}> {
  const pr = await runtime
    .loadModel(malloySource)
    .loadQueryByName('q')
    .getPreparedResult();
  const viz = new MalloyRenderer().createViz();
  viz.setResult(pr.toStableResult());
  const field = viz
    .getMetadata()
    .getRootField()
    .fields.find((f: {name: string}) => f.name === fieldName);
  return {
    renderAs: field.renderAs(),
    logs: viz.getLogs().map((l: {message: string}) => l.message),
  };
}

function nestTagged(tags: string): string {
  return `
    query: q is ${SQL_SOURCE} -> {
      group_by: str
      ${tags}
      nest: by_val is { group_by: val; aggregate: c is count() }
    }
  `;
}

describe('explicit viz wins over every chart tag', () => {
  test.each([
    ['# shape_map viz=table', 'table'],
    ['# segment_map viz=table', 'table'],
    ['# scatter_chart viz=table', 'table'],
    ['# big_value viz=table', 'table'],
    ['# bar_chart viz=scatter', 'scatter_chart'],
    ['# line_chart viz=big_value', 'big_value'],
    ['# big_value viz=bar', 'bar'],
  ])('%s renders as %s', async (tags, expected) => {
    expect((await renderAs(nestTagged(tags), 'by_val')).renderAs).toBe(
      expected
    );
  });

  test.each([
    '# shape_map viz=table',
    '# segment_map viz=table',
    '# scatter_chart viz=table',
    '# scatter_chart viz=bar',
  ])('%s logs nothing (the turned-off tag is not unknown)', async tags => {
    expect((await renderAs(nestTagged(tags), 'by_val')).logs).toEqual([]);
  });

  test.each(['big_value', 'scatter', 'shape_map', 'segment_map'])(
    'viz=%s is a valid viz type',
    async viz => {
      const {logs} = await renderAs(nestTagged(`# viz=${viz}`), 'by_val');
      expect(logs.filter(m => /Invalid viz type/.test(m))).toEqual([]);
    }
  );
});

describe('two chart tags without viz log an error', () => {
  // Logs cover the whole result, so keep only this field's chart-tag errors.
  const chartTagErrors = (logs: string[], field = 'by_val') =>
    logs.filter(
      m => m.startsWith('Chart tags ') && m.includes(`field '${field}'`)
    );

  test('names both tags and the field, and suggests viz=', async () => {
    const {logs} = await renderAs(
      nestTagged('# bar_chart\n# big_value'),
      'by_val'
    );
    expect(chartTagErrors(logs)).toEqual([
      "Chart tags 'bar_chart' and 'big_value' both apply to field 'by_val'. Add viz= to choose one, e.g. # viz=big_value",
    ]);
  });

  test('names every tag when there are more than two', async () => {
    const {logs} = await renderAs(
      nestTagged('# line_chart scatter_chart shape_map'),
      'by_val'
    );
    expect(chartTagErrors(logs)).toEqual([
      "Chart tags 'line_chart', 'scatter_chart' and 'shape_map' all apply to field 'by_val'. Add viz= to choose one, e.g. # viz=shape_map",
    ]);
  });

  test('the error is the only message; no tag is reported as unknown', async () => {
    const {logs} = await renderAs(
      nestTagged('# bar_chart scatter_chart'),
      'by_val'
    );
    expect(logs).toEqual([
      "Chart tags 'bar_chart' and 'scatter_chart' both apply to field 'by_val'. Add viz= to choose one, e.g. # viz=scatter",
    ]);
  });

  test('an explicit viz clears it', async () => {
    const {logs} = await renderAs(
      nestTagged('# bar_chart\n# big_value\n# viz=bar'),
      'by_val'
    );
    expect(chartTagErrors(logs)).toEqual([]);
  });

  test("a view's tag plus the nest's own tag logs it; -tag removal clears it", async () => {
    const source = `
      source: s is ${SQL_SOURCE} extend {
        # bar_chart
        view: by_str is { group_by: str; aggregate: c is count() }
      }
      query: q is s -> {
        group_by: str
        # big_value
        nest: inherited is by_str
        # -bar_chart big_value
        nest: removed is by_str
      }
    `;
    expect(
      chartTagErrors((await renderAs(source, 'inherited')).logs, 'inherited')
    ).toEqual([
      "Chart tags 'bar_chart' and 'big_value' both apply to field 'inherited'. Add viz= to choose one, e.g. # viz=big_value",
    ]);
    const removed = await renderAs(source, 'removed');
    expect(chartTagErrors(removed.logs, 'removed')).toEqual([]);
    expect(removed.renderAs).toBe('big_value');
  });
});
