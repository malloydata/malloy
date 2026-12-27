/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {QueryModel} from '..';
import {IR_VERSION} from '../malloy_types';
import {mkModelDef} from '../utils';

test('the compiler refuses a model of another IR version', () => {
  const old = {...mkModelDef('old'), irVersion: IR_VERSION - 1};
  expect(() => new QueryModel(old)).toThrow(
    `whose IR is version ${IR_VERSION - 1}, and this one reads version ${IR_VERSION}; translate it again`
  );
});
