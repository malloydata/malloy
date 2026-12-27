/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import './parse-expects';
import {TestTranslator} from './test-translator';
import {mkModelDef} from '../../model/utils';
import {IR_VERSION} from '../../model/malloy_types';

describe('pretranslated models', () => {
  test('one of another IR version is translated again', () => {
    const child = 'internal://test/langtests/child';
    const docParse = new TestTranslator('import "child"');
    expect(docParse.unresolved()).toMatchObject({urls: [child]});
    docParse.update({
      translations: {
        [child]: {...mkModelDef('child', child), irVersion: IR_VERSION - 1},
      },
    });
    expect(docParse.unresolved()).toMatchObject({urls: [child]});
  });

  test('extending a model of another IR version is an error', () => {
    const doc = new TestTranslator('source: x is a', {
      internalModel: {...mkModelDef('base'), irVersion: IR_VERSION - 1},
    });
    const translated = doc.translate();
    expect(translated.problems?.[0]?.code).toBe('extended-model-ir-version');
  });

  test('import of pretranslated', () => {
    const docParse = new TestTranslator('import "child"');
    const xr = docParse.unresolved();
    expect(docParse).toParse();
    expect(xr).toMatchObject({urls: ['internal://test/langtests/child']});
    docParse.update({
      translations: {
        'internal://test/langtests/child': {
          ...mkModelDef('child', 'internal://test/langtests/child'),
          exports: ['foo'],
          contents: {
            foo: {
              type: 'table',
              tablePath: 'foo',
              connection: 'duckdb',
              dialect: 'duckdb',
              name: 'foo',
              fields: [],
            },
          },
          dependencies: {
            'internal://test/langtests/grandchild': {
              'internal://test/langtests/grandgrandchild1': {},
              'internal://test/langtests/grandgrandchild2': {},
            },
          },
        },
      },
    });
    expect(docParse).toTranslate();
    const foo = docParse.getSourceDef('foo');
    expect(foo).toBeDefined();
    const translated = docParse.translate();
    expect(translated.modelDef?.dependencies).toMatchObject({
      'internal://test/langtests/child': {
        'internal://test/langtests/grandchild': {
          'internal://test/langtests/grandgrandchild1': {},
          'internal://test/langtests/grandgrandchild2': {},
        },
      },
    });
    const newDependencies = docParse.newlyTranslatedDependencies();
    expect(newDependencies).toMatchObject([]);
    expect(translated.fromSources).toEqual([
      'internal://test/langtests/root.malloy',
      'internal://test/langtests/child',
      'internal://test/langtests/grandchild',
      'internal://test/langtests/grandgrandchild1',
      'internal://test/langtests/grandgrandchild2',
    ]);
    const child = docParse.translatorForDependency(
      'internal://test/langtests/child'
    );
    const childTranslated = child!.translate();
    expect(childTranslated.modelDef?.dependencies).toMatchObject({
      'internal://test/langtests/grandchild': {
        'internal://test/langtests/grandgrandchild1': {},
        'internal://test/langtests/grandgrandchild2': {},
      },
    });
    expect(childTranslated.fromSources).toEqual([
      'internal://test/langtests/child',
      'internal://test/langtests/grandchild',
      'internal://test/langtests/grandgrandchild1',
      'internal://test/langtests/grandgrandchild2',
    ]);
  });
});
