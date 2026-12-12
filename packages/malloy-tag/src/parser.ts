/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  MOTLYError,
  MOTLYLocation,
  MOTLYNode,
} from '@malloydata/motly-ts-parser';
import {MOTLYSession, isEnvRef} from '@malloydata/motly-ts-parser';
import {Tag} from './tags';
import type {TagParse, TagError, TagLocation} from './tags';

/**
 * Where a MOTLY fragment came from in the host source.
 * Used to resolve MOTLY-relative positions to absolute source locations.
 */
export interface SourceOrigin {
  url: string;
  startLine: number;
  startColumn: number;
}

/**
 * Strip the Malloy annotation prefix (e.g., "# " or "#(docs) ") from source.
 * Annotation text starts with # followed by routing characters and a
 * whitespace delimiter (space, tab, CR, or LF — the same separator class
 * `parsePrefix` uses in core). Everything up to (but not including) the
 * delimiter is stripped; the delimiter itself is part of the returned
 * MOTLY content (MOTLY skips leading whitespace).
 */
function stripPrefix(source: string): string {
  const skipTo = source.search(/[ \t\r\n]/);
  if (skipTo > 0) {
    return source.slice(skipTo);
  }
  return '';
}

/**
 * Map a MOTLYError (from motly-ts parser) to a TagError.
 */
function mapMOTLYError(error: MOTLYError): TagError {
  return {
    code: error.code,
    message: error.message,
    line: error.begin.line,
    offset: error.begin.column,
    parseIndex: error.parseId,
  };
}

/**
 * Resolve a MOTLYLocation to a TagLocation using the source origin map.
 */
function resolveLocation(
  loc: MOTLYLocation,
  origins: Map<number, SourceOrigin>
): TagLocation | undefined {
  const origin = origins.get(loc.parseId);
  if (!origin) return undefined;

  return {
    url: origin.url,
    range: {
      start: {
        line: origin.startLine + loc.begin.line,
        character:
          loc.begin.line === 0
            ? origin.startColumn + loc.begin.column
            : loc.begin.column,
      },
      end: {
        line: origin.startLine + loc.end.line,
        character:
          loc.end.line === 0
            ? origin.startColumn + loc.end.column
            : loc.end.column,
      },
    },
  };
}

/**
 * Convert a MOTLYNode into a Tag tree with parent links. An env reference
 * (@env.NAME) gets no value, as though the variable were unset: annotation
 * text may be written by someone the application does not trust, and an
 * application that reads the tag may return its values to that person.
 */
function hydrate(
  pv: MOTLYNode,
  parent?: Tag,
  origins?: Map<number, SourceOrigin>
): Tag {
  const tag = new Tag({}, parent);

  if (pv.location && origins) {
    tag.location = resolveLocation(pv.location, origins);
  }

  if (pv.eq !== undefined && !isEnvRef(pv.eq)) {
    if (Array.isArray(pv.eq)) {
      tag.eq = pv.eq.map(el => hydrate(el, tag, origins));
    } else if (pv.eq instanceof Date) {
      tag.eq = new Date(pv.eq);
    } else {
      tag.eq = pv.eq;
    }
  }

  if (pv.properties !== undefined) {
    const properties = tag.getProperties();
    for (const [key, val] of Object.entries(pv.properties)) {
      properties[key] = hydrate(val, tag, origins);
    }
  }

  if (pv.deleted) {
    tag.deleted = true;
  }

  return tag;
}

/**
 * Session-based parser for Malloy tag language. Create an instance,
 * call parse() or parseAnnotation() for each line, then finishWithLog()
 * (or finish(), for the Tag alone) to get the final Tag.
 *
 * A MOTLY reference (`$name`) is an error in a Tag and copies nothing.
 */
export class TagParser {
  private session: MOTLYSession;
  private origins = new Map<number, SourceOrigin>();

  constructor() {
    this.session = new MOTLYSession({disableReferences: true});
  }

  /**
   * Parse raw MOTLY text. No prefix stripping is performed.
   */
  parse(source: string, origin?: SourceOrigin): TagParse {
    return this.parseSource(source, 0, origin);
  }

  /**
   * Parse annotation text (starting with #). The annotation prefix
   * is unconditionally stripped before parsing the MOTLY content.
   */
  parseAnnotation(source: string, origin?: SourceOrigin): TagParse {
    const stripped = stripPrefix(source);
    const prefixLen = source.length - stripped.length;
    return this.parseSource(stripped, prefixLen, origin);
  }

  private parseSource(
    source: string,
    prefixLen: number,
    origin?: SourceOrigin
  ): TagParse {
    const {parseId, errors} = this.session.parse(source);
    if (origin) {
      this.origins.set(parseId, {
        url: origin.url,
        startLine: origin.startLine,
        startColumn: origin.startColumn + prefixLen,
      });
    }
    const tagErrors = errors.map(mapMOTLYError);
    return {tag: new Tag(), log: tagErrors};
  }

  /**
   * Build the Tag from everything parsed. The log holds the errors found
   * while building it; syntax errors were already returned by the parse calls.
   */
  finishWithLog(): TagParse {
    const result = this.session.finish();
    const value = result.getValue();
    this.session.dispose();
    return {
      tag: hydrate(value, undefined, this.origins),
      log: result.errors.map(mapMOTLYError),
    };
  }

  finish(): Tag {
    return this.finishWithLog().tag;
  }
}

/**
 * Run each source through `parseOne`, then finish, collecting every error.
 * An error's line is offset by the index of the source it is in.
 */
function parseAll(
  source: string | string[],
  parseOne: (session: TagParser, text: string) => TagParse
): TagParse {
  const session = new TagParser();
  const sources = typeof source === 'string' ? [source] : source;
  const allErrs: TagError[] = [];
  for (const text of sources) {
    allErrs.push(...parseOne(session, text).log);
  }
  const {tag, log} = session.finishWithLog();
  allErrs.push(...log);
  return {
    tag,
    log: allErrs.map(e => ({...e, line: e.parseIndex + e.line})),
  };
}

/**
 * Parse raw MOTLY text into a Tag. No prefix stripping is performed.
 *
 * @param source - A single string or array of strings to parse.
 *   When an array is provided, strings are parsed sequentially and merged.
 * @returns TagParse with the resulting tag and any errors. For arrays,
 *   error line numbers indicate the index in the array where the error occurred.
 */
export function parseTag(source: string | string[]): TagParse {
  return parseAll(source, (session, text) => session.parse(text));
}

/**
 * Parse Malloy annotation text into a Tag. The annotation prefix
 * (e.g., "# ", "#@ ", "#(docs) ") is unconditionally stripped before
 * parsing the MOTLY content.
 *
 * @param source - A single string or array of annotation strings to parse.
 *   When an array is provided, strings are parsed sequentially and merged.
 * @returns TagParse with the resulting tag and any errors. For arrays,
 *   error line numbers indicate the index in the array where the error occurred.
 */
export function parseAnnotation(source: string | string[]): TagParse {
  return parseAll(source, (session, text) => session.parseAnnotation(text));
}
