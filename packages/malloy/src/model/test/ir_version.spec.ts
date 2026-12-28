/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {QueryModel} from '..';
import {IR_VERSION} from '../malloy_types';
import {mkModelDef} from '../utils';

test('the compiler refuses a model of another IR version', () => {
  const old = {...mkModelDef('old', 'file:///old.malloy'), irVersion: 3};
  expect(() => new QueryModel(old)).toThrow(
    `Model 'file:///old.malloy' has IR version 3, and this version of Malloy reads IR version ${IR_VERSION}; translate it again from its source`
  );
});

test('a model written before the IR was versioned is version 1', () => {
  const {irVersion: _, ...old} = mkModelDef('old', 'file:///old.malloy');
  expect(() => new QueryModel(old)).toThrow(
    `Model 'file:///old.malloy' has IR version 1, and this version of Malloy reads IR version ${IR_VERSION}; translate it again from its source`
  );
});
