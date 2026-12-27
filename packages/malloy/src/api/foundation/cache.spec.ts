/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {CacheManager, InMemoryModelCache} from './cache';
import {mkModelDef} from '../../model/utils';
import {IR_VERSION} from '../../model/malloy_types';

describe('CacheManager', () => {
  test('checks each dependency once, however many import chains reach it', async () => {
    const modelDef = {
      ...mkModelDef('top', 'file:///top.malloy'),
      dependencies: {
        'file:///a.malloy': {'file:///leaf.malloy': {}},
        'file:///b.malloy': {'file:///leaf.malloy': {}},
      },
    };
    const invalidationKeys = {
      'file:///top.malloy': 'v1',
      'file:///a.malloy': 'v1',
      'file:///b.malloy': 'v1',
      'file:///leaf.malloy': 'v1',
    };
    const cacheManager = new CacheManager(new InMemoryModelCache());
    await cacheManager.setCachedModelDef('file:///top.malloy', {
      modelDef,
      invalidationKeys,
    });

    const checked: string[] = [];
    const urlReader = {
      readURL: async () => '',
      getInvalidationKey: async (url: URL) => {
        checked.push(url.toString());
        return 'v1';
      },
    };
    const cached = await cacheManager.getCachedModelDef(
      urlReader,
      'file:///top.malloy'
    );
    expect(cached).toBeDefined();
    expect(checked.sort()).toEqual(Object.keys(invalidationKeys).sort());
  });

  test('a model of another IR version is a miss', async () => {
    const url = 'file:///old.malloy';
    const cacheManager = new CacheManager(new InMemoryModelCache());
    await cacheManager.setCachedModelDef(url, {
      modelDef: {...mkModelDef('old', url), irVersion: IR_VERSION - 1},
      invalidationKeys: {[url]: 'v1'},
    });
    const urlReader = {
      readURL: async () => '',
      getInvalidationKey: async () => 'v1',
    };
    expect(
      await cacheManager.getCachedModelDef(urlReader, url)
    ).toBeUndefined();
  });
});
