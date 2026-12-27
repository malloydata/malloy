/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/**
 * The refusal of a regular expression match on a dialect which has none. The
 * translator logs it where the match is written; the compiler throws it for
 * a match in a parameter or given value, which has no dialect until it is
 * used.
 */
export function regexpMatchUnsupportedMessage(
  dialectName: string,
  op: string
): string {
  return `'${dialectName}' does not support matching a regular expression; match a string with % wildcards, as in ${op} '%text%'`;
}
