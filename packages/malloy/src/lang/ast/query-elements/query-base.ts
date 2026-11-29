/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {
  hasCompositesAnywhere,
  resolveCompositeSources,
  logCompositeError,
  getExpandedSegment,
} from '../../composite-source-utils';
import {
  isIndexSegment,
  isQuerySegment,
  type PipeSegment,
  type Query,
  type SourceDef,
} from '../../../model/malloy_types';
import {ErrorFactory} from '../error-factory';
import {getDialect} from '../../../dialect/dialect_map';
import {isStreamableNest} from '../../../model/nest-capability';
import {withStreamedNests} from './streamed-nests';
import {MalloyElement} from '../types/malloy-element';
import type {QueryComp} from '../types/query-comp';

export abstract class QueryBase extends MalloyElement {
  abstract queryComp(isRefOk: boolean, isPartialOk: boolean): QueryComp;

  protected expandRefUsage(
    inputSource: SourceDef,
    pipeline: PipeSegment[]
  ): PipeSegment[] {
    const ret: PipeSegment[] = [];
    let stageInput = inputSource;

    // A nest of more than one stage runs its later stages on its first
    // stage's rows where the dialect cannot run them in place, or wherever
    // the experiment asks for it.
    const streamAll = this.inExperiment('streamed_nests', true);
    const streamed = (pipeline: PipeSegment[]) => {
      if (!isStreamableNest(pipeline)) return false;
      if (streamAll) return true;
      try {
        return !getDialect(stageInput.dialect).supportsPipelinesInViews;
      } catch {
        return false;
      }
    };
    for (const segment of pipeline) {
      const newSegment = withStreamedNests(
        getExpandedSegment(segment, stageInput),
        streamed
      );
      ret.push(newSegment);
      // Get the output struct for the next stage
      stageInput = newSegment.outputStruct || ErrorFactory.structDef;
    }

    return ret;
  }

  protected resolveCompositeSource(
    inputSource: SourceDef,
    pipeline: PipeSegment[]
  ): SourceDef | undefined {
    const stage1 = pipeline[0];
    if (stage1 === undefined) return undefined;
    // TODO some features don't work with composite sources; e.g. sources in `extend:` don't
    // play nicely; here, we skip all the composite checking if there are no composites,
    // which hides the fact that this code doesn't handle sources in `extend:`.
    if (
      (isQuerySegment(stage1) || isIndexSegment(stage1)) &&
      hasCompositesAnywhere(inputSource)
    ) {
      const resolved = resolveCompositeSources(inputSource, stage1);
      if (resolved.error) {
        logCompositeError(resolved.error, this);
      }
      return resolved.sourceDef;
    }
    return undefined;
  }

  query(isRefOk = true): Query {
    return this.queryComp(isRefOk, false).query;
  }
}
