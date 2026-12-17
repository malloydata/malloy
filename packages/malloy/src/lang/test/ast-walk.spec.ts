/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {MalloyElement} from '../ast';

class TestElement extends MalloyElement {
  constructor(
    public elementType: string,
    kids: Record<string, MalloyElement | MalloyElement[]> = {},
    readonly reads?: {count: number}
  ) {
    super(kids);
  }

  // Counts the reads of this element's children
  *allChildren(): Generator<MalloyElement> {
    if (this.reads) this.reads.count += 1;
    yield* super.allChildren();
  }
}

describe('MalloyElement.walk()', () => {
  test('visits every element below, each before its children', () => {
    const el = (name: string, kids = {}) => new TestElement(name, kids);
    const tree = el('root', {
      first: el('a', {only: el('a1')}),
      list: [el('b', {x: el('b1'), y: el('b2')}), el('c')],
      last: el('d'),
    });
    const names = [...tree.walk()].map(e => e.elementType);
    expect(names).toEqual(['a', 'a1', 'b', 'b1', 'b2', 'c', 'd']);
  });

  test('a consumer which stops early stops the walk', () => {
    // Ten levels of pairs, which count the reads of their children
    const reads = {count: 0};
    const tree = (depth: number): TestElement =>
      depth === 0
        ? new TestElement('leaf')
        : new TestElement(
            'pair',
            {left: tree(depth - 1), right: tree(depth - 1)},
            reads
          );
    for (const e of tree(10).walk()) {
      if (e.elementType === 'leaf') break;
    }
    // The 10 pairs above the first leaf, of 1,023
    expect(reads.count).toEqual(10);
  });

  test('walks a chain 10,000 elements deep', () => {
    const n = 10_000;
    const leaves: TestElement[] = [];
    let chain = new TestElement('leaf');
    for (let i = 0; i < n; i++) {
      leaves.push(new TestElement('leaf'));
      chain = new TestElement('pair', {left: chain, right: leaves[i]});
    }
    // The pairs below the top one, then the leaves, the deepest first
    const walked = [...chain.walk()];
    expect(walked.length).toEqual(2 * n);
    expect(walked[n]).toBe(leaves[0]);
    expect(walked[2 * n - 1]).toBe(leaves[n - 1]);
  });
});
