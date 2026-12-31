/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * The refusal of a regular expression match on a dialect which has none. The
 * translator warns with it where the match is written, and the compiler throws
 * it when a query uses the match.
 */
export function regexpMatchUnsupportedMessage(
  dialectName: string,
  op: string
): string {
  return `'${dialectName}' does not support matching a regular expression; match a string with % wildcards, as in ${op} '%text%'`;
}
