/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {BailErrorStrategy, CharStreams, CommonTokenStream} from 'antlr4ts';
import type {ANTLRErrorListener, CharStream, Token} from 'antlr4ts';
import {PredictionMode} from 'antlr4ts/atn/PredictionMode';
import {Interval} from 'antlr4ts/misc/Interval';
import {ParseCancellationException} from 'antlr4ts/misc/ParseCancellationException';
import type {ParseTree} from 'antlr4ts/tree';
import {MalloyLexer} from './lib/Malloy/MalloyLexer';
import {MalloyParser} from './lib/Malloy/MalloyParser';
import {MalloyErrorStrategy} from './syntax-errors/malloy-error-strategy';
import type {MessageLogger} from './parse-log';
import type {ParseInfo, SourceInfo} from './utils';
import {MalloyParserErrorListener} from './syntax-errors/malloy-parser-error-listener';

/**
 * This ignores a -> popMode when the mode stack is empty, which is a hack,
 * but it let's us parse }%
 */
class HandlesOverpoppingLexer extends MalloyLexer {
  popMode(): number {
    if (this._modeStack.isEmpty) {
      return this._mode;
    }
    return super.popMode();
  }
}

/**
 * A CharStream whose getText can return any length of text.
 *
 * antlr4ts' getText passes each character to String.fromCodePoint (or
 * fromCharCode) as a separate argument, so in V8 a read of more than about
 * 120,000 characters throws "Maximum call stack size exceeded"
 * (tunnelvisionlabs/antlr4ts#501, closed unfixed). All source text is read
 * through getText: the text of every token, and the translator's slices of
 * source, such as a `where:` clause. This reads a long span a piece at a
 * time; the pieces join to exactly the text of the span.
 *
 * @param pieceLength The most characters to ask `stream` for at once.
 */
export class LongTextCharStream implements CharStream {
  constructor(
    private readonly stream: CharStream,
    private readonly pieceLength = 8192
  ) {}

  getText(interval: Interval): string {
    const start = interval.a;
    const stop = Math.min(interval.b, this.stream.size - 1);
    // A token the parser makes up while recovering from an error starts at
    // -1. antlr4ts reads a negative start from the end of its buffer; passing
    // it through keeps the result the same.
    if (start < 0 || stop - start < this.pieceLength) {
      return this.stream.getText(interval);
    }
    let text = '';
    for (let from = start; from <= stop; from += this.pieceLength) {
      const to = Math.min(from + this.pieceLength - 1, stop);
      text += this.stream.getText(Interval.of(from, to));
    }
    return text;
  }

  consume(): void {
    this.stream.consume();
  }

  LA(i: number): number {
    return this.stream.LA(i);
  }

  mark(): number {
    return this.stream.mark();
  }

  release(marker: number): void {
    this.stream.release(marker);
  }

  get index(): number {
    return this.stream.index;
  }

  seek(index: number): void {
    this.stream.seek(index);
  }

  get size(): number {
    return this.stream.size;
  }

  get sourceName(): string {
    return this.stream.sourceName;
  }
}

export interface MalloyParserSetupOptions {
  // Replace the lexer's default error listener (writes to stderr) with a
  // collector or rewriter. If omitted, default antlr4ts listener is used.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  lexerErrorListener?: ANTLRErrorListener<any>;
  // Replace the parser's default error listener. Same shape as above.
  parserErrorListener?: ANTLRErrorListener<Token>;
}

/**
 * Build a Malloy lexer/token-stream/parser triplet ready to invoke a grammar
 * rule on `code`. Centralises the lexer fix (HandlesOverpoppingLexer for
 * unmatched `}%`), the input-stream fix (LongTextCharStream for long text)
 * and the project's MalloyErrorStrategy so callers can't accidentally diverge
 * on those.
 *
 * The token stream is NOT pre-filled. Callers that need all tokens up front
 * (e.g. the prettifier's leaf walker) should call `tokenStream.fill()` before
 * iterating; callers that only need parser-driven access can leave it alone
 * — the parser pulls tokens as it consumes the rule.
 */
export function makeMalloyParser(
  code: string,
  options: MalloyParserSetupOptions = {}
): {
  inputStream: CharStream;
  tokenStream: CommonTokenStream;
  parser: MalloyParser;
} {
  const inputStream = new LongTextCharStream(CharStreams.fromString(code));
  const lexer = new HandlesOverpoppingLexer(inputStream);
  if (options.lexerErrorListener) {
    lexer.removeErrorListeners();
    lexer.addErrorListener(options.lexerErrorListener);
  }
  const tokenStream = new CommonTokenStream(lexer);
  const parser = new MalloyParser(tokenStream);
  if (options.parserErrorListener) {
    parser.removeErrorListeners();
    parser.addErrorListener(options.parserErrorListener);
  }
  parser.errorHandler = new MalloyErrorStrategy();
  return {inputStream, tokenStream, parser};
}

/**
 * ANTLR's two-stage parse. SLL prediction with BailErrorStrategy either
 * returns the tree LL would or throws; only then reset() and parse again with
 * the parser's own prediction mode (LL), error strategy and listeners, so
 * syntax errors are reported exactly as a one-stage parse reports them.
 * `rule` must end with EOF, as malloyDocument and debugExpr do.
 */
function parseInTwoStages(
  parser: MalloyParser,
  rule: () => ParseTree
): ParseTree {
  const predictionMode = parser.interpreter.getPredictionMode();
  const errorHandler = parser.errorHandler;
  const errorListeners = parser.getErrorListeners();
  parser.interpreter.setPredictionMode(PredictionMode.SLL);
  parser.errorHandler = new BailErrorStrategy();
  parser.removeErrorListeners();
  try {
    return rule();
  } catch (e) {
    if (!(e instanceof ParseCancellationException)) {
      throw e;
    }
  } finally {
    parser.interpreter.setPredictionMode(predictionMode);
    parser.errorHandler = errorHandler;
    for (const listener of errorListeners) {
      parser.addErrorListener(listener);
    }
  }
  // Back to the first token, with no syntax errors counted.
  parser.reset();
  return rule();
}

export function runMalloyParser(
  code: string,
  sourceURL: string,
  sourceInfo: SourceInfo,
  logger: MessageLogger,
  grammarRule = 'malloyDocument'
): ParseInfo {
  const {inputStream, tokenStream, parser} = makeMalloyParser(code, {
    parserErrorListener: new MalloyParserErrorListener(
      logger,
      sourceURL,
      sourceInfo
    ),
  });

  // Admitted code smell here, testing likes to parse from an arbitrary
  // node and this is the simplest way to allow that.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const parseFunc = (parser as any)[grammarRule];
  if (!parseFunc) {
    throw new Error(`No such parse rule as ${grammarRule}`);
  }

  // Stage 1 may lex further than LL would, and checkTokenSequenceMatch reads
  // tokens with get(i), which throws for one not yet lexed: lex them all.
  tokenStream.fill();

  return {
    root: parseInTwoStages(parser, () => parseFunc.call(parser) as ParseTree),
    tokenStream,
    sourceStream: inputStream,
    sourceInfo,
    sourceURL,
    // TODO some way to not forget to update this
    malloyVersion: '4.0.0',
  };
}
