/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {ParserRuleContext} from 'antlr4ts';
import type {ParseTree, TerminalNode} from 'antlr4ts/tree';
import {AbstractParseTreeVisitor} from 'antlr4ts/tree/AbstractParseTreeVisitor';
import type {MalloyParserVisitor} from './lib/Malloy/MalloyParserVisitor';
import type * as parse from './lib/Malloy/MalloyParser';
import {
  ExprExprContext,
  PartialAllowedFieldExprContext,
} from './lib/Malloy/MalloyParser';
import * as ast from './ast';
import type {
  LogMessageOptions,
  MessageCode,
  MessageLogger,
  MessageParameterType,
} from './parse-log';
import {makeLogMessage} from './parse-log';
import type {MalloyParseInfo} from './malloy-parse-info';
import {Interval as StreamInterval} from 'antlr4ts/misc/Interval';
import {parsePrefix} from './annotation-prefix';
import type {FieldDeclarationConstructor} from './ast';
import {TableSource} from './ast';
import type {HasString, HasID} from './parse-utils';
import {
  getId,
  getOptionalId,
  getStringParts,
  getShortString,
  idToStr,
  getPlainString,
  noteFromAnnotation,
} from './parse-utils';
import type {
  AccessModifierLabel,
  AtomicTypeDef,
  BasicAtomicTypeDef,
  DocumentLocation,
  DocumentRange,
  FilterExprType,
  GivenTypeDef,
  Note,
  ParameterTypeDef,
} from '../model/malloy_types';
import {
  isBasicAtomicType,
  isMatrixOperation,
  isParameterType,
  mkFieldDef,
  mkArrayTypeDef,
} from '../model/malloy_types';
import type {Tag} from '@malloydata/malloy-tag';
import {parseAnnotation} from '@malloydata/malloy-tag';
import {isNotUndefined, rangeFromContext, rangeFromToken} from './utils';
import {isFilterable} from '@malloydata/malloy-filter';
import type * as Malloy from '@malloydata/malloy-interfaces';
import {Timer} from '../timing';
import {extendOwnAnnotation} from './ast/types/noteable';

class ErrorNode extends ast.SourceQueryElement {
  elementType = 'parseErrorSourceQuery';
}

class IgnoredElement extends ast.MalloyElement {
  elementType = 'ignoredByParser';
  malloySrc: string;
  constructor(src: string) {
    super();
    this.malloySrc = src;
  }
}

interface IndirectUserType {
  namedUserType: string;
  arrayDepth: number;
}
type UserTypeFieldTypeResult = AtomicTypeDef | IndirectUserType;
function isIndirectUserType(t: UserTypeFieldTypeResult): t is IndirectUserType {
  return 'namedUserType' in t;
}

const DEFAULT_COMPILER_FLAGS = [];

const LEGAL_FILTER_TYPES =
  'string, number, boolean, date, timestamp, timestamptz';

type AnnotatedCtx = ParserRuleContext & {
  annotation: () => parse.AnnotationContext[];
};

/**
 * ANTLR visitor pattern parse tree traversal. Generates a Malloy
 * AST from an ANTLR parse tree.
 */

// `array -> { ... }` and queries on a join; `row_queries` turns it on too.
const ARRAY_QUERIES = ['array_queries', 'row_queries'];

export class MalloyToAST
  extends AbstractParseTreeVisitor<ast.MalloyElement>
  implements MalloyParserVisitor<ast.MalloyElement>
{
  readonly timer: Timer;
  private compilerFlagSrc: string[];
  private compilerFlagTag?: Tag;

  constructor(
    readonly parseInfo: MalloyParseInfo,
    readonly msgLog: MessageLogger,
    compilerFlagSrc: string[],
    readonly restrictedMode: boolean = false
  ) {
    super();
    this.timer = new Timer('generate_ast');
    const parseCompilerFlagsTimer = new Timer('parse_compiler_flags');
    this.compilerFlagSrc = [...DEFAULT_COMPILER_FLAGS, ...compilerFlagSrc];
    this.timer.contribute([parseCompilerFlagsTimer.stop()]);
  }

  getCompilerFlags(): Tag {
    if (!this.compilerFlagTag) {
      this.compilerFlagTag = parseAnnotation(this.compilerFlagSrc).tag;
    }
    return this.compilerFlagTag;
  }

  public run(): {
    ast: ast.MalloyElement;
    compilerFlagSrc: string[];
    timingInfo: Malloy.TimingInfo;
  } {
    const ast = this.visit(this.parseInfo.root);
    return {
      ast,
      compilerFlagSrc: this.compilerFlagSrc,
      timingInfo: this.timer.stop(),
    };
  }

  /**
   * Mostly used to flag a case where the grammar and the type system are
   * no longer in sync. A visitor was written based on a grammar which
   * apparently has changed and now an unexpected element type has appeared.
   * This is a non recoverable error, since the parser and the grammar
   * are not compatible.
   * @return an error object to throw.
   */
  protected internalError(cx: ParserRuleContext, message: string): Error {
    this.contextError(cx, 'internal-translator-error', {message});
    return new Error(`Internal Translator Error: ${message}`);
  }

  /**
   * Log an error message relative to an AST node
   */
  protected astError<T extends MessageCode>(
    el: ast.MalloyElement,
    code: T,
    data: MessageParameterType<T>,
    options?: LogMessageOptions
  ): void {
    this.msgLog.log(makeLogMessage(code, data, {at: el.location, ...options}));
  }

  protected rangeFromContext(cx: ParserRuleContext) {
    return rangeFromContext(this.parseInfo.sourceInfo, cx);
  }

  protected getLocation(cx: ParserRuleContext): DocumentLocation {
    return {
      url: this.parseInfo.sourceURL,
      range: this.rangeFromContext(cx),
    };
  }

  protected getSourceString(cx: ParserRuleContext): string {
    return this.parseInfo.sourceStream.getText(
      new StreamInterval(
        cx.start.startIndex,
        cx.stop ? cx.stop.stopIndex : cx.start.startIndex
      )
    );
  }

  /**
   * Log an error message relative to a parse node
   */
  protected contextError<T extends MessageCode>(
    cx: ParserRuleContext,
    code: T,
    data: MessageParameterType<T>,
    options?: LogMessageOptions
  ): void {
    this.msgLog.log(
      makeLogMessage(code, data, {
        at: this.getLocation(cx),
        ...options,
      })
    );
  }

  protected warnWithReplacement<T extends MessageCode>(
    code: T,
    data: MessageParameterType<T>,
    range: DocumentRange,
    replacement: string
  ): void {
    this.msgLog.log(
      makeLogMessage(code, data, {
        at: {url: this.parseInfo.sourceURL, range},
        severity: 'warn',
        replacement,
      })
    );
  }

  /**
   * Is the experiment on? `experimentId` is its name, or its name and the
   * other names it can be turned on by; an error names the first.
   */
  protected inExperiment(
    experimentId: string | string[],
    cx: ParserRuleContext
  ): boolean {
    const names = Array.isArray(experimentId) ? experimentId : [experimentId];
    const experimental = this.getCompilerFlags().tag('experimental');
    if (
      experimental &&
      (experimental.bare() || names.some(name => experimental.has(name)))
    ) {
      return true;
    }
    this.contextError(cx, 'experiment-not-enabled', {experimentId: names[0]});
    return false;
  }

  protected only<T extends ast.MalloyElement>(
    els: ast.MalloyElement[],
    isGood: (el: ast.MalloyElement) => T | false,
    desc: string
  ): T[] {
    const acceptable: T[] = [];
    for (const el of els) {
      const checked = isGood(el);
      if (checked) {
        acceptable.push(checked);
      } else if (!(el instanceof IgnoredElement)) {
        this.astError(
          el,
          'unexpected-statement-in-translation',
          `Parser enountered unexpected statement type '${el.elementType}' when it needed '${desc}'`
        );
      }
    }
    return acceptable;
  }

  protected getNumber(term: ParseTree): number {
    return Number.parseInt(term.text);
  }

  protected getFieldName(cx: HasID): ast.FieldName {
    return this.astAt(new ast.FieldName(getId(cx)), cx.id());
  }

  protected getModelEntryName(cx: HasID): ast.ModelEntryReference {
    return this.astAt(new ast.ModelEntryReference(getId(cx)), cx.id());
  }

  defaultResult(): ast.MalloyElement {
    return new ast.Unimplemented();
  }

  /**
   * Attach a source location to an AST element and return it. The range
   * is taken from the supplied parse-tree node — either a
   * `ParserRuleContext` (entire rule's token span) or a `TerminalNode`
   * (just that one token).
   */
  protected astAt<MT extends ast.MalloyElement>(
    el: MT,
    cx: ParserRuleContext | TerminalNode
  ): MT {
    const range =
      cx instanceof ParserRuleContext
        ? this.rangeFromContext(cx)
        : rangeFromToken(this.parseInfo.sourceInfo, cx.symbol);
    el.location = {
      url: this.parseInfo.sourceURL,
      range,
    };
    return el;
  }

  protected getSourceCode(cx: ParserRuleContext): string {
    const from = cx.start.startIndex;
    const lastToken = cx.stop || cx.start;
    const sourceRange = new StreamInterval(from, lastToken.stopIndex);
    return this.parseInfo.sourceStream.getText(sourceRange);
  }

  protected getFilterElement(cx: parse.FieldExprContext): ast.FilterElement {
    const expr = this.getFieldExpr(cx);
    const fel = new ast.FilterElement(expr, this.getSourceCode(cx));
    return this.astAt(fel, cx);
  }

  protected getFieldDefs(
    cxList: parse.FieldDefContext[],
    makeFieldDef: ast.FieldDeclarationConstructor
  ): ast.AtomicFieldDeclaration[] {
    return cxList.map(cx => this.getFieldDef(cx, makeFieldDef));
  }

  protected getFieldExpr(
    cx: parse.FieldExprContext | parse.PartialAllowedFieldExprContext
  ): ast.ExpressionDef {
    const element = this.visit(cx);
    if (element instanceof ast.ExpressionDef) {
      // Parentheses make no node, and what they hold keeps its own location.
      // A partial position has located what it holds, parentheses or not.
      return cx instanceof ExprExprContext ||
        cx instanceof PartialAllowedFieldExprContext
        ? element
        : this.astAt(element, cx);
    }
    throw this.internalError(
      cx,
      `expression node unknown type '${element.elementType}'`
    );
  }

  protected getPlainStringFrom(cx: HasString): string {
    const [result, errors] = getPlainString(cx);
    for (const error of errors) {
      if (error instanceof ParserRuleContext) {
        this.contextError(
          error,
          'illegal-query-interpolation-outside-sql-block',
          '%{ query } illegal in this string'
        );
      }
    }
    return result || '';
  }

  protected makeSqlString(
    pcx: parse.SqlStringContext,
    sqlStr: ast.SQLString
  ): void {
    for (const part of getStringParts(pcx)) {
      if (part instanceof ParserRuleContext) {
        sqlStr.push(this.visit(part));
      } else {
        sqlStr.push(part);
      }
    }
    // Until SQL writer properly indents turducken, it actually looks better
    // in the output to NOT de-indent the SQL sources
    // unIndent(sqlStr.elements);
    sqlStr.complete();
    this.astAt(sqlStr, pcx);
  }

  /**
   * Parse a time string into an AST TimeLiteral, if the string fails
   * the parse, make sure it highlights properly
   */
  protected parseTime(
    pcx: ParserRuleContext,
    parse: (s: string) => ast.ExpressionDef | undefined
  ): ast.ExpressionDef {
    let def = parse(pcx.text);
    if (!def) {
      this.contextError(
        pcx,
        'failed-to-parse-time-literal',
        'Time data parse error'
      );
      // return a value node so the parse can continue
      def = new ast.LiteralTimestamp({text: pcx.text});
    }
    return this.astAt(def, pcx);
  }

  protected getAnnotation(cx: parse.AnnotationContext): Note {
    const note = noteFromAnnotation(cx, this.parseInfo);
    this.warnIfMalformedPrefix(note.text, cx);
    return note;
  }

  /**
   * Warn if the annotation prefix is not a well-formed route. The note is still
   * stored either way — the malformation only drives the diagnostic, never the
   * IR. Warnings fire at note construction; inherited annotations carry no
   * malformation marker through the IR and are not re-warned by importers.
   */
  private warnIfMalformedPrefix(text: string, cx: ParserRuleContext): void {
    const parsed = parsePrefix(text);
    if (parsed.malformation === undefined) return;
    // The slice up to contentIndex is "prefix + separator"; trim trailing
    // whitespace to land on the prefix the user wrote. (A no-content single-
    // line note like `#malformed\n` exposes this: contentIndex === text.length
    // but the slice still ends at the `\n`.)
    const prefix = text.slice(0, parsed.contentIndex).replace(/\s+$/, '');
    this.contextError(cx, parsed.malformation, {prefix});
  }

  protected getNotes(cx: AnnotatedCtx): Note[] {
    return cx.annotation().map(a => this.getAnnotation(a));
  }

  protected getIsNotes(cx: parse.IsDefineContext): Note[] {
    const before = this.getNotes(cx._beforeIs);
    return before.concat(this.getNotes(cx._afterIs));
  }

  visitMalloyDocument(pcx: parse.MalloyDocumentContext): ast.Document {
    const stmts = this.only<ast.DocStatement | ast.DocStatementList>(
      pcx.malloyStatement().map(scx => this.visit(scx)),
      x => ast.isDocStatementOrDocStatementList(x) && x,
      'statement'
    );
    return new ast.Document(stmts);
  }

  visitDefineSourceStatement(
    pcx: parse.DefineSourceStatementContext
  ): ast.DefineSourceList {
    const defsCx = pcx.sourcePropertyList().sourceDefinition();
    const defs = defsCx.map(dcx => this.visitSourceDefinition(dcx));
    const blockNotes = this.getNotes(pcx.tags());
    const defList = new ast.DefineSourceList(defs);
    extendOwnAnnotation(defList, {blockNotes});
    return defList;
  }

  visitDefineGivenStatement(
    pcx: parse.DefineGivenStatementContext
  ): ast.DefineGivens {
    this.inExperiment('givens', pcx);
    const defsCx = pcx.givenDefList().givenDef();
    const givens = defsCx.map(dcx => this.visitGivenDef(dcx));
    const blockNotes = this.getNotes(pcx.tags());
    const block = new ast.DefineGivens(givens);
    for (const g of givens) {
      extendOwnAnnotation(g, {blockNotes});
    }
    return this.astAt(block, pcx);
  }

  visitGivenDef(pcx: parse.GivenDefContext): ast.GivenDeclaration {
    const name = getId(pcx.givenNameDef());
    const typeDef = this.getGivenType(pcx.givenType());
    const defaultCx = pcx.fieldExpr();
    let defVal: ast.ConstantExpression | undefined;
    if (defaultCx) {
      defVal = this.astAt(
        new ast.ConstantExpression(this.getFieldExpr(defaultCx)),
        defaultCx
      );
    }
    const isCx = pcx.isDefine();
    if (isCx) {
      // We accept the `tags IS tags` shape syntactically so we can give a
      // targeted error here instead of a confusing parse-level one. Tags
      // belong above the declaration; nothing should sit between `is` and
      // the default expression.
      const afterIs = isCx._afterIs;
      if (afterIs && afterIs.annotation().length > 0) {
        this.contextError(
          afterIs,
          'given-no-tags-after-is',
          'Annotations are not allowed between `is` and the default value of a given; place them above the declaration'
        );
      }
    }
    // The modifier slot accepts any identifier and rejects anything but
    // `inline` at AST-build — this keeps `inline` from being a reserved
    // word elsewhere in the language (fields, sources, view names, etc.
    // can still be called `inline`). The cost: a slightly later error
    // surface if someone misspells the modifier.
    // Case-insensitive match: Malloy keywords are case-insensitive in
    // the lexer, so accept `inline`, `INLINE`, `Inline`, etc.
    const modCx = pcx.givenModifier();
    let inline = false;
    if (modCx) {
      const modText = getId(modCx);
      if (modText.toLowerCase() === 'inline') {
        inline = true;
      } else {
        this.contextError(modCx, 'invalid-given-modifier', {modifier: modText});
      }
    }
    const decl = new ast.GivenDeclaration(name, typeDef, defVal, inline);
    extendOwnAnnotation(decl, {notes: this.getNotes(pcx.tags())});
    return this.astAt(decl, pcx);
  }

  /**
   * Parse the TYPE inside `filter<TYPE>`. Returns the filter type on
   * success; logs `illegal-filter-type` and returns undefined when TYPE
   * is not a filterable type. `getBasicMalloyType` already logs for
   * invalid basic types, so on its `'error'` path we stay silent and
   * return undefined.
   */
  protected getFilterType(
    basicCx: parse.MalloyBasicTypeContext
  ): FilterExprType | undefined {
    const inner = this.getBasicMalloyType(basicCx);
    if (inner.type === 'error') return undefined;
    if (isFilterable(inner.type)) {
      return inner.type;
    }
    this.contextError(
      basicCx,
      'illegal-filter-type',
      `\`filter<${basicCx.text}>\` is not allowed; filtering is only supported for ${LEGAL_FILTER_TYPES}`
    );
    return undefined;
  }

  getGivenType(pcx: parse.GivenTypeContext): GivenTypeDef {
    if (pcx.FILTER()) {
      const basicCx = pcx.malloyBasicType();
      if (basicCx) {
        const filterType = this.getFilterType(basicCx);
        if (filterType) return {type: 'filter expression', filterType};
      }
      return {type: 'error'};
    }
    const mtcx = pcx.malloyType();
    if (mtcx) {
      return this.getMalloyType(mtcx);
    }
    // Unreachable from valid grammar input: `givenType` is exactly
    // `malloyType | FILTER LT malloyBasicType GT`, so one of the branches
    // above must have matched. Surfacing a real error here (rather than
    // throwing) keeps the translator running and gives any AI or human
    // reading the log a hint that the parser and AST builder have drifted.
    this.contextError(
      pcx,
      'unexpected-malloy-type',
      `\`${pcx.text}\` was not recognized as a legal type. This is likely a compiler bug — the grammar admits cases the translator doesn't handle.`
    );
    return {type: 'error'};
  }

  visitDefineUserTypeStatement(
    pcx: parse.DefineUserTypeStatementContext
  ): ast.DefineUserTypeList {
    this.inExperiment('virtual_source', pcx);
    const defsCx = pcx.userTypePropertyList().userTypeDefinition();
    const defs = defsCx.map(dcx => this.visitUserTypeDefinition(dcx));
    const blockNotes = this.getNotes(pcx.tags());
    const defList = new ast.DefineUserTypeList(defs);
    extendOwnAnnotation(defList, {blockNotes});
    return defList;
  }

  visitUserTypeDefinition(
    pcx: parse.UserTypeDefinitionContext
  ): ast.DefineUserType {
    const shape = this.getUserTypeShapeExpr(pcx.userTypeExpr());
    const def = new ast.DefineUserType(
      getId(pcx.userTypeNameDef()),
      shape,
      true
    );
    const notes = this.getNotes(pcx.tags()).concat(
      this.getIsNotes(pcx.isDefine())
    );
    extendOwnAnnotation(def, {notes});
    return this.astAt(def, pcx);
  }

  getUserTypeShapeExpr(cx: parse.UserTypeExprContext): ast.UserTypeShape {
    const result = this.visit(cx);
    if (result instanceof ast.UserTypeShape) {
      return result;
    }
    throw this.internalError(cx, 'Expected a user type shape');
  }

  visitUserTypeRef(pcx: parse.UserTypeRefContext): ast.ExtendedUserTypeShape {
    const name = idToStr(pcx.userTypeName().id());
    return this.astAt(new ast.ExtendedUserTypeShape([], name), pcx);
  }

  visitUserTypeInline(pcx: parse.UserTypeInlineContext): ast.UserTypeShape {
    return this.getUserTypeShape(pcx.userTypeShape());
  }

  visitUserTypeExtend(
    pcx: parse.UserTypeExtendContext
  ): ast.ExtendedUserTypeShape {
    const baseName = idToStr(pcx.userTypeName().id());
    const members = pcx
      .userTypeShape()
      .userTypeField()
      .map(f => this.getUserTypeField(f));
    return this.astAt(new ast.ExtendedUserTypeShape(members, baseName), pcx);
  }

  getUserTypeShape(pcx: parse.UserTypeShapeContext): ast.UserTypeShape {
    const members = pcx.userTypeField().map(f => this.getUserTypeField(f));
    return this.astAt(new ast.UserTypeShape(members), pcx);
  }

  getUserTypeField(pcx: parse.UserTypeFieldContext): ast.UserTypeMember {
    const name = getId(pcx);
    const typeResult = this.getUserTypeFieldType(pcx.userTypeFieldType());
    let member: ast.UserTypeMember;
    if (isIndirectUserType(typeResult)) {
      member = new ast.UserTypeMemberIndirect(
        name,
        typeResult.namedUserType,
        typeResult.arrayDepth
      );
    } else {
      member = new ast.UserTypeMemberDef(name, typeResult);
    }
    const notes = this.getNotes(pcx.tags());
    extendOwnAnnotation(member, {notes});
    return this.astAt(member, pcx);
  }

  getUserTypeFieldType(
    pcx: parse.UserTypeFieldTypeContext
  ): UserTypeFieldTypeResult {
    const basicCx = pcx.malloyBasicType();
    if (basicCx) {
      return this.getBasicMalloyType(basicCx);
    }
    const bodyCx = pcx.userTypeShape();
    if (bodyCx) {
      const fields = bodyCx.userTypeField().map(fieldCx => {
        const name = getId(fieldCx);
        const fieldType = this.getUserTypeFieldType(
          fieldCx.userTypeFieldType()
        );
        if (isIndirectUserType(fieldType)) {
          this.contextError(
            fieldCx,
            'unexpected-malloy-type',
            `Named user type reference '${fieldType.namedUserType}' cannot be used as an inline record field type`
          );
          return mkFieldDef({type: 'error'}, name);
        }
        return mkFieldDef(fieldType, name);
      });
      return {type: 'record', fields};
    }
    const innerCx = pcx.userTypeFieldType();
    if (innerCx) {
      const inner = this.getUserTypeFieldType(innerCx);
      if (isIndirectUserType(inner)) {
        return {...inner, arrayDepth: inner.arrayDepth + 1};
      }
      return mkArrayTypeDef(inner);
    }
    const strCx = pcx.shortString();
    if (strCx) {
      const rawType = getShortString(strCx);
      return {type: 'sql native', rawType};
    }
    const nameCx = pcx.userTypeName();
    if (nameCx) {
      return {namedUserType: idToStr(nameCx.id()), arrayDepth: 0};
    }
    this.contextError(
      pcx,
      'unexpected-malloy-type',
      'Expected a user type field type'
    );
    return {type: 'error'};
  }

  getSourceParameter(
    pcx: parse.SourceParameterContext
  ): ast.HasParameter | null {
    const name = getId(pcx.parameterNameDef());

    let pType: ParameterTypeDef | undefined;
    const typeCx = pcx.legalParamType();
    if (typeCx) {
      if (typeCx.FILTER()) {
        const filterType = this.getFilterType(typeCx.malloyBasicType());
        if (filterType) {
          pType = {type: 'filter expression', filterType};
        }
      } else {
        const t = this.getBasicMalloyType(typeCx.malloyBasicType()).type;
        if (!isParameterType(t)) {
          this.contextError(
            typeCx,
            'parameter-illegal-default-type',
            `Unknown parameter type ${t}`
          );
        } else {
          pType = {type: t};
        }
      }
    }

    const defaultCx = pcx.fieldExpr();
    let defVal;
    if (defaultCx) {
      defVal = this.astAt(
        new ast.ConstantExpression(this.getFieldExpr(defaultCx)),
        defaultCx
      );
    }

    return this.astAt(
      new ast.HasParameter({name, typeDef: pType, default: defVal}),
      pcx
    );
  }

  getSourceParameters(
    pcx: parse.SourceParametersContext | undefined
  ): ast.HasParameter[] {
    if (pcx === undefined) return [];
    this.inExperiment('parameters', pcx);
    function notNullParam(p: ast.HasParameter | null): p is ast.HasParameter {
      return p !== null;
    }
    return pcx
      .sourceParameter()
      .map(param => this.getSourceParameter(param))
      .filter(notNullParam);
  }

  visitSourceDefinition(pcx: parse.SourceDefinitionContext): ast.DefineSource {
    const exploreExpr = this.visit(pcx.sqExplore());
    const params = this.getSourceParameters(pcx.sourceParameters());
    const exploreDef = new ast.DefineSource(
      getId(pcx.sourceNameDef()),
      exploreExpr instanceof ast.SourceQueryElement ? exploreExpr : undefined,
      true,
      params
    );
    const notes = this.getNotes(pcx.tags()).concat(
      this.getIsNotes(pcx.isDefine())
    );
    extendOwnAnnotation(exploreDef, {notes});
    return this.astAt(exploreDef, pcx);
  }

  protected getSourceExtensions(
    extensions: parse.ExplorePropertiesContext
  ): ast.SourceDesc {
    return this.astAt(this.visitExploreProperties(extensions), extensions);
  }

  visitExploreProperties(pcx: parse.ExplorePropertiesContext): ast.SourceDesc {
    const visited = this.only<ast.SourceProperty>(
      pcx.exploreStatement().map(ecx => this.visit(ecx)),
      x => ast.isSourceProperty(x) && x,
      'source property'
    );
    const propList = new ast.SourceDesc(visited);
    return propList;
  }

  visitExploreTable(pcx: parse.ExploreTableContext): ast.TableSource {
    const connId = pcx.connectionId();
    const connectionName = this.astAt(this.getModelEntryName(connId), connId);
    const tablePath = this.getPlainStringFrom(pcx.tablePath());
    return this.astAt(
      new ast.TableMethodSource(connectionName, tablePath),
      pcx
    );
  }

  visitVirtualSource(pcx: parse.VirtualSourceContext): ast.VirtualTableSource {
    this.inExperiment('virtual_source', pcx);
    const connId = pcx.connectionId();
    const connectionName = this.astAt(this.getModelEntryName(connId), connId);
    const virtualName = getShortString(pcx.shortString());
    return this.astAt(
      new ast.VirtualTableSource(connectionName, virtualName),
      pcx
    );
  }

  visitSqlSource(pcx: parse.SqlSourceContext): ast.SQLSource {
    const connId = pcx.connectionId();
    const connectionName = this.astAt(this.getModelEntryName(connId), connId);
    const sqlStr = new ast.SQLString();
    const selCx = pcx.sqlString();
    if (selCx) {
      this.makeSqlString(selCx, sqlStr);
    }
    const shortCX = pcx.shortString();
    if (shortCX) {
      sqlStr.push(getShortString(shortCX));
    }
    const expr = new ast.SQLSource(connectionName, sqlStr);
    return this.astAt(expr, pcx);
  }

  visitDefJoinMany(pcx: parse.DefJoinManyContext): ast.JoinStatement {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const joins: ast.Join[] = [];
    for (const joinCx of pcx.joinList().joinDef()) {
      const join = this.visit(joinCx);
      if (join instanceof ast.Join) {
        joins.push(join);
        if (join instanceof ast.ExpressionJoin) {
          join.joinType = 'many';
          if (join.joinOn === undefined) {
            this.contextError(
              pcx,
              'missing-on-in-join-many',
              'join_many: requires ON expression'
            );
          }
        } else if (join instanceof ast.KeyJoin) {
          this.contextError(
            pcx,
            'foreign-key-in-join-many',
            'Foreign key join not legal in join_many:'
          );
        }
      }
    }
    const joinMany = new ast.JoinStatement(joins, accessLabel);
    extendOwnAnnotation(joinMany, {blockNotes: this.getNotes(pcx.tags())});
    return joinMany;
  }

  visitDefJoinOne(pcx: parse.DefJoinOneContext): ast.JoinStatement {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const joinList = this.getJoinList(pcx.joinList());
    const joins: ast.Join[] = [];
    for (const join of joinList) {
      if (join instanceof ast.Join) {
        joins.push(join);
        if (join instanceof ast.ExpressionJoin) {
          join.joinType = 'one';
        }
      }
    }
    const joinOne = new ast.JoinStatement(joins, accessLabel);
    extendOwnAnnotation(joinOne, {blockNotes: this.getNotes(pcx.tags())});
    return joinOne;
  }

  visitDefJoinCross(pcx: parse.DefJoinCrossContext): ast.JoinStatement {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const joinList = this.getJoinList(pcx.joinList());
    const joins: ast.Join[] = [];
    for (const join of joinList) {
      if (join instanceof ast.Join) {
        joins.push(join);
        if (join instanceof ast.ExpressionJoin) {
          join.joinType = 'cross';
        } else {
          join.logError(
            'foreign-key-in-join-cross',
            'Foreign key join not legal in join_cross:'
          );
        }
      }
    }
    const joinCross = new ast.JoinStatement(joins, accessLabel);
    extendOwnAnnotation(joinCross, {blockNotes: this.getNotes(pcx.tags())});
    return joinCross;
  }

  protected getJoinList(pcx: parse.JoinListContext): ast.Join[] {
    return this.only<ast.Join>(
      pcx.joinDef().map(scx => this.visit(scx)),
      x => x instanceof ast.Join && x,
      'join'
    );
  }

  protected getJoinFrom(cx: parse.JoinFromContext): {
    joinAs: ast.ModelEntryReference;
    joinFrom: ast.SourceQueryElement;
    notes: Note[];
  } {
    const ecx = cx.isExplore();
    const joinAs = this.getModelEntryName(cx.joinNameDef());
    if (ecx) {
      const joinFrom = this.getSqExpr(ecx.sqExpr());
      const notes = this.getNotes(ecx._before_is).concat(
        this.getNotes(ecx._after_is)
      );
      return {joinFrom, notes, joinAs};
    }
    const acx = cx.sourceArguments();
    if (acx) {
      const joinFrom = this.astAt(
        new ast.SQReference(joinAs, this.getSQArguments(acx)),
        cx
      );
      return {joinFrom, notes: [], joinAs};
    }
    return {joinAs, joinFrom: new ast.SQReference(joinAs), notes: []};
  }

  visitQueryJoinStatement(
    pcx: parse.QueryJoinStatementContext
  ): ast.MalloyElement {
    return this.astAt(this.visit(pcx.joinStatement()), pcx);
  }

  visitJoinOn(pcx: parse.JoinOnContext): ast.Join {
    const {joinAs, joinFrom, notes} = this.getJoinFrom(pcx.joinFrom());
    const join = new ast.ExpressionJoin(joinAs, joinFrom);
    const onCx = pcx.joinExpression();
    const mop = pcx.matrixOperation()?.text.toLocaleLowerCase() || 'left';
    if (isMatrixOperation(mop)) {
      join.matrixOperation = mop;
    } else {
      this.contextError(
        pcx,
        'unknown-matrix-operation',
        'Internal Error: Unknown matrixOperation'
      );
    }
    if (onCx) {
      join.joinOn = this.getFieldExpr(onCx);
    }
    extendOwnAnnotation(join, {notes: this.getNotes(pcx.tags()).concat(notes)});
    return this.astAt(join, pcx);
  }

  visitJoinWith(pcx: parse.JoinWithContext): ast.Join {
    const {joinAs, joinFrom, notes} = this.getJoinFrom(pcx.joinFrom());
    const joinOn = this.getFieldExpr(pcx.fieldExpr());
    const join = new ast.KeyJoin(joinAs, joinFrom, joinOn);
    extendOwnAnnotation(join, {notes: this.getNotes(pcx.tags()).concat(notes)});
    return this.astAt(join, pcx);
  }

  getFieldDef(
    pcx: parse.FieldDefContext,
    makeFieldDef: ast.FieldDeclarationConstructor
  ): ast.AtomicFieldDeclaration {
    const defCx = pcx.fieldExpr();
    const fieldName = getId(pcx.fieldNameDef());
    const valExpr = this.getFieldExpr(defCx);
    const def = new makeFieldDef(valExpr, fieldName, this.getSourceCode(defCx));
    const notes = this.getNotes(pcx.tags()).concat(
      this.getIsNotes(pcx.isDefine())
    );
    extendOwnAnnotation(def, {notes});
    return this.astAt(def, pcx);
  }

  visitDefDimensions(pcx: parse.DefDimensionsContext): ast.Dimensions {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const defs = this.getFieldDefs(
      pcx.defList().fieldDef(),
      ast.DimensionFieldDeclaration
    );
    const stmt = new ast.Dimensions(defs, accessLabel);
    extendOwnAnnotation(stmt, {blockNotes: this.getNotes(pcx.tags())});
    return this.astAt(stmt, pcx);
  }

  getAccessLabel(
    pcx: parse.AccessLabelContext | undefined
  ): AccessModifierLabel | undefined {
    if (pcx === undefined) return undefined;
    if (pcx.INTERNAL_KW()) return 'internal';
    if (pcx.PRIVATE_KW()) return 'private';
    if (pcx.PUBLIC_KW()) return 'public';
    throw this.internalError(pcx, `Unknown access modifier label ${pcx.text}`);
  }

  getAccessLabelProp(
    pcx: parse.AccessLabelPropContext | undefined
  ): AccessModifierLabel | undefined {
    if (pcx === undefined) return undefined;
    if (pcx.INTERNAL()) return 'internal';
    if (pcx.PRIVATE()) return 'private';
    if (pcx.PUBLIC()) return 'public';
    throw this.internalError(pcx, `Unknown access modifier label ${pcx.text}`);
  }

  visitDefMeasures(pcx: parse.DefMeasuresContext): ast.Measures {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const defs = this.getFieldDefs(
      pcx.defList().fieldDef(),
      ast.MeasureFieldDeclaration
    );
    const stmt = new ast.Measures(defs, accessLabel);
    extendOwnAnnotation(stmt, {blockNotes: this.getNotes(pcx.tags())});
    return this.astAt(stmt, pcx);
  }

  visitQueryExtend(pcx: parse.QueryExtendContext): ast.ExtendBlock {
    const extensions: ast.QueryExtendProperty[] = [];
    const items = pcx
      .queryExtendStatementList()
      .queryExtendStatement()
      .map(ctx => this.visit(ctx));
    for (const item of items) {
      if (ast.isQueryExtendProperty(item)) {
        extensions.push(item);
      } else {
        throw this.internalError(
          pcx,
          `Query extend matched, but ${item.elementType} found`
        );
      }
    }
    const el = new ast.ExtendBlock(extensions);
    return this.astAt(el, pcx);
  }

  visitRenameEntry(pcx: parse.RenameEntryContext): ast.RenameField {
    const newName = pcx.fieldName(0);
    const oldName = pcx.fieldName(1);
    const rename = new ast.RenameField(
      getId(newName),
      this.getFieldName(oldName)
    );
    const notes = this.getNotes(pcx.tags()).concat(
      this.getIsNotes(pcx.isDefine())
    );
    extendOwnAnnotation(rename, {notes});
    return this.astAt(rename, pcx);
  }

  visitDefExploreRename(pcx: parse.DefExploreRenameContext): ast.Renames {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const rcxs = pcx.renameList().renameEntry();
    const renames = rcxs.map(rcx => this.visitRenameEntry(rcx));
    const stmt = new ast.Renames(renames, accessLabel);
    const blockNotes = this.getNotes(pcx.tags());
    extendOwnAnnotation(stmt, {blockNotes});
    return this.astAt(stmt, pcx);
  }

  visitFilterClauseList(pcx: parse.FilterClauseListContext): ast.Filter {
    return new ast.Filter(pcx.fieldExpr().map(f => this.getFilterElement(f)));
  }

  visitDrillClauseList(pcx: parse.FilterClauseListContext): ast.Drill {
    return new ast.Drill(pcx.fieldExpr().map(f => this.getFilterElement(f)));
  }

  visitWhereStatement(pcx: parse.WhereStatementContext): ast.Filter {
    const where = this.visitFilterClauseList(pcx.filterClauseList());
    where.having = false;
    return this.astAt(where, pcx);
  }

  visitDrillStatement(pcx: parse.DrillStatementContext): ast.Drill {
    const drill = this.visitDrillClauseList(pcx.drillClauseList());
    return this.astAt(drill, pcx);
  }

  visitHavingStatement(pcx: parse.HavingStatementContext): ast.Filter {
    const having = this.visitFilterClauseList(pcx.filterClauseList());
    having.having = true;
    return this.astAt(having, pcx);
  }

  visitDefExploreQuery(pcx: parse.DefExploreQueryContext): ast.Views {
    const accessLabel = this.getAccessLabel(pcx.accessLabel());
    const babyTurtles = pcx
      .subQueryDefList()
      .exploreQueryDef()
      .map(cx => this.visitExploreQueryDef(cx));
    const queryDefs = new ast.Views(babyTurtles, accessLabel);
    const blockNotes = this.getNotes(pcx.tags());
    extendOwnAnnotation(queryDefs, {blockNotes});
    return queryDefs;
  }

  visitDefExplorePrimaryKey(
    pcx: parse.DefExplorePrimaryKeyContext
  ): ast.PrimaryKey {
    const node = new ast.PrimaryKey(this.getFieldName(pcx.fieldName()));
    return this.astAt(node, pcx);
  }

  getFieldNameList(
    pcx: parse.FieldNameListContext,
    makeFieldRef: ast.FieldReferenceConstructor
  ): ast.FieldReferences {
    const members = pcx
      .fieldName()
      .map(cx => this.astAt(new makeFieldRef([this.getFieldName(cx)]), cx));
    return new ast.FieldReferences(members);
  }

  visitDefExploreEditField(
    pcx: parse.DefExploreEditFieldContext
  ): ast.FieldListEdit {
    const action = pcx.ACCEPT() ? 'accept' : 'except';
    return new ast.FieldListEdit(
      action,
      this.getFieldNameList(pcx.fieldNameList(), ast.AcceptExceptFieldReference)
    );
  }

  visitSQInclude(pcx: parse.SQIncludeContext): ast.SQExtend {
    const extendSrc = this.getSqExpr(pcx.sqExpr());
    const includeBlock = pcx.includeBlock();
    const includeList = includeBlock
      ? this.getIncludeItems(includeBlock)
      : undefined;
    const src = new ast.SQExtend(
      extendSrc,
      new ast.SourceDesc([]),
      includeList
    );
    return this.astAt(src, pcx);
  }

  visitDefExploreTimezone(
    cx: parse.DefExploreTimezoneContext
  ): ast.TimezoneStatement {
    return this.visitTimezoneStatement(cx.timezoneStatement());
  }

  visitTimezoneStatement(
    cx: parse.TimezoneStatementContext
  ): ast.TimezoneStatement {
    const timezone = this.astAt(
      new ast.ExprString(this.getPlainStringFrom(cx)),
      cx.string()
    );
    return this.astAt(new ast.TimezoneStatement(timezone), cx);
  }

  visitQueryProperties(pcx: parse.QueryPropertiesContext): ast.QOpDesc {
    const qProps = this.only<ast.QueryProperty>(
      pcx.queryStatement().map(qcx => this.astAt(this.visit(qcx), qcx)),
      x => ast.isQueryProperty(x) && x,
      'query statement'
    );
    return new ast.QOpDesc(qProps);
  }

  getFieldPath(
    pcx: parse.FieldPathContext,
    makeFieldRef: ast.FieldReferenceConstructor
  ): ast.FieldReference {
    const names = pcx.fieldName().map(nameCx => this.getFieldName(nameCx));
    return this.astAt(new makeFieldRef(names), pcx);
  }

  getQueryFieldDef(
    pcx: parse.FieldDefContext,
    makeFieldDef: ast.FieldDeclarationConstructor
  ): ast.QueryItem {
    const dim = this.getFieldDef(pcx, makeFieldDef);
    return this.astAt(dim, pcx);
  }

  getQueryFieldEntry(
    ctx: parse.QueryFieldEntryContext,
    makeFieldDef: ast.FieldDeclarationConstructor,
    makeFieldRef: ast.FieldReferenceConstructor
  ): ast.QueryItem {
    const refCx = ctx.taggedRef();
    if (refCx) {
      return this.getTaggedRef(refCx, makeFieldDef, makeFieldRef);
    }
    const def = ctx.fieldDef();
    if (def) {
      return this.getQueryFieldDef(def, makeFieldDef);
    }
    throw new Error(
      'Expected query field entry to be a field reference or definition'
    );
  }

  protected getQueryItems(
    pcx: parse.QueryFieldListContext,
    makeFieldDef: ast.FieldDeclarationConstructor,
    makeFieldRef: ast.FieldReferenceConstructor
  ): ast.QueryItem[] {
    return this.only<ast.QueryItem>(
      pcx
        .queryFieldEntry()
        .map(e => this.getQueryFieldEntry(e, makeFieldDef, makeFieldRef)),
      x =>
        x instanceof ast.FieldReference ||
        x instanceof ast.AtomicFieldDeclaration
          ? x
          : false,
      'view field'
    );
  }

  visitAggregateStatement(pcx: parse.AggregateStatementContext): ast.Aggregate {
    const agStmt = new ast.Aggregate(
      this.getQueryItems(
        pcx.queryFieldList(),
        ast.AggregateFieldDeclaration,
        ast.AggregateFieldReference
      )
    );
    extendOwnAnnotation(agStmt, {blockNotes: this.getNotes(pcx.tags())});
    return agStmt;
  }

  visitGroupByStatement(pcx: parse.GroupByStatementContext): ast.GroupBy {
    const groupBy = new ast.GroupBy(
      this.getQueryItems(
        pcx.queryFieldList(),
        ast.GroupByFieldDeclaration,
        ast.GroupByFieldReference
      )
    );
    extendOwnAnnotation(groupBy, {blockNotes: this.getNotes(pcx.tags())});
    return groupBy;
  }

  visitCalculateStatement(pcx: parse.CalculateStatementContext): ast.Calculate {
    const stmt = new ast.Calculate(
      this.getQueryItems(
        pcx.queryFieldList(),
        ast.CalculateFieldDeclaration,
        ast.CalculateFieldReference
      )
    );
    extendOwnAnnotation(stmt, {blockNotes: this.getNotes(pcx.tags())});
    return stmt;
  }

  getTaggedRef(
    pcx: parse.TaggedRefContext,
    makeFieldDef: FieldDeclarationConstructor,
    makeFieldRef: ast.FieldReferenceConstructor
  ): ast.FieldReference | ast.AtomicFieldDeclaration {
    const refExpr = pcx.refExpr();
    if (refExpr) {
      const ref = this.getFieldPath(
        pcx.fieldPath(),
        ast.ExpressionFieldReference
      );
      let expr;
      const timeframe = refExpr.timeframe();
      if (timeframe) {
        expr = new ast.ExprGranularTime(
          new ast.ExprIdReference(ref),
          this.visitTimeframe(timeframe).text
        );
      }
      const agg = refExpr.aggregate();
      if (agg) {
        const aggFunc = agg.text.toLowerCase();
        if (aggFunc === 'sum') {
          expr = new ast.ExprSum(undefined, ref);
        } else {
          // TODO this error doesn't have any tests
          this.contextError(
            agg,
            'invalid-reference-only-aggregation',
            `\`${aggFunc}\` is not legal in a reference-only aggregation`
          );
          return ref;
        }
      }
      const def = new makeFieldDef(expr, ref.outputName);
      extendOwnAnnotation(def, {notes: this.getNotes(pcx.tags())});
      return def;
    }
    const ref = this.getFieldPath(pcx.fieldPath(), makeFieldRef);
    extendOwnAnnotation(ref, {notes: this.getNotes(pcx.tags())});
    return ref;
  }

  getFieldCollectionMember(
    pcx: parse.CollectionMemberContext,
    makeFieldDef: FieldDeclarationConstructor,
    makeFieldRef: ast.FieldReferenceConstructor
  ): ast.FieldCollectionMember {
    const fieldDef = pcx.fieldDef();
    if (fieldDef) {
      return this.getFieldDef(fieldDef, makeFieldDef);
    }
    const refCx = pcx.taggedRef();
    if (refCx) {
      return this.getTaggedRef(refCx, makeFieldDef, makeFieldRef);
    }
    const collectionWildcard = pcx.collectionWildCard();
    if (collectionWildcard) {
      return this.visitCollectionWildCard(collectionWildcard);
    }
    throw this.internalError(
      pcx,
      'Unexpected element in fieldCollectionMember'
    );
  }

  // "FieldCollection" can only mean a select statement today
  visitFieldCollection(
    pcx: parse.FieldCollectionContext
  ): ast.ProjectStatement {
    const fields = pcx
      .collectionMember()
      .map(c =>
        this.getFieldCollectionMember(
          c,
          ast.ProjectFieldDeclaration,
          ast.ProjectFieldReference
        )
      );
    return this.astAt(new ast.ProjectStatement(fields), pcx);
  }

  visitProjectStatement(
    pcx: parse.ProjectStatementContext
  ): ast.ProjectStatement {
    const stmt = this.visitFieldCollection(pcx.fieldCollection());
    extendOwnAnnotation(stmt, {blockNotes: this.getNotes(pcx.tags())});
    return stmt;
  }

  visitCollectionWildCard(
    pcx: parse.CollectionWildCardContext
  ): ast.WildcardFieldReference {
    const nameCx = pcx.fieldPath();
    const join = nameCx
      ? this.getFieldPath(nameCx, ast.ProjectFieldReference)
      : undefined;
    const wild = this.astAt(new ast.WildcardFieldReference(join), pcx);
    const exceptStmts = pcx.starQualified()?.fieldNameList() || [];
    for (const except of exceptStmts) {
      for (const exceptThis of except.fieldName()) {
        wild.except.add(getId(exceptThis));
      }
    }
    return wild;
  }

  visitIndexFields(pcx: parse.IndexFieldsContext): ast.FieldReferences {
    const refList = pcx.indexElement().map(el => {
      const pathCx = el.fieldPath();
      if (!pathCx) {
        return this.astAt(new ast.WildcardFieldReference(undefined), pcx);
      }
      const path = this.getFieldPath(pathCx, ast.IndexFieldReference);
      if (!el.STAR()) {
        return this.astAt(path, pcx);
      }
      return this.astAt(new ast.WildcardFieldReference(path), pcx);
    });
    return new ast.FieldReferences(refList);
  }

  visitIndexStatement(pcx: parse.IndexStatementContext): ast.Index {
    const fields = this.visitIndexFields(pcx.indexFields());
    const indexStmt = new ast.Index(fields);
    const weightCx = pcx.fieldName();
    if (weightCx) {
      indexStmt.useWeight(this.getFieldName(weightCx));
    }
    return this.astAt(indexStmt, pcx);
  }

  visitFieldPropertyLimitStatement(
    pcx: parse.FieldPropertyLimitStatementContext
  ): ast.Limit {
    this.inExperiment('aggregate_limit', pcx);
    return this.visitLimitStatement(pcx.limitStatement());
  }

  visitLimitStatement(pcx: parse.LimitStatementContext): ast.Limit {
    return new ast.Limit(this.getNumber(pcx.INTEGER_LITERAL()));
  }

  visitAggregateOrderBySpec(
    pcx: parse.AggregateOrderBySpecContext
  ): ast.FunctionOrderBy {
    const dir = pcx.ASC() ? 'asc' : pcx.DESC() ? 'desc' : undefined;
    const fCx = pcx.fieldExpr();
    const f = fCx ? this.getFieldExpr(fCx) : undefined;
    return this.astAt(new ast.FunctionOrderBy(f, dir), pcx);
  }

  visitAggregateOrderByStatement(pcx: parse.AggregateOrderByStatementContext) {
    return this.visitAggregateOrdering(pcx.aggregateOrdering());
  }

  visitAggregateOrdering(
    pcx: parse.AggregateOrderingContext
  ): ast.FunctionOrdering {
    const orderList = pcx
      .aggregateOrderBySpec()
      .map(o => this.visitAggregateOrderBySpec(o));
    return this.astAt(new ast.FunctionOrdering(orderList), pcx);
  }

  visitOrderBySpec(pcx: parse.OrderBySpecContext): ast.OrderBy {
    const dir = pcx.ASC() ? 'asc' : pcx.DESC() ? 'desc' : undefined;
    const ncx = pcx.INTEGER_LITERAL();
    if (ncx) {
      return new ast.OrderBy(this.getNumber(ncx), dir);
    }
    const pathCx = pcx.possibleBadPath();
    if (!pathCx) {
      throw this.internalError(pcx, "can't parse order_by specification");
    }
    const words = pathCx.badWord();
    const firstField = words[0].fieldName();
    if (words.length === 1 && firstField) {
      // A lone ordinary identifier -- the normal, valid order_by target.
      return new ast.OrderBy(this.getFieldName(firstField), dir);
    }
    // Otherwise illegal: a dotted path, and/or a reserved-word segment that
    // would have to be quoted. Logging an error here prevents translation, so
    // the throwaway OrderBy below is never evaluated -- it only satisfies the
    // visitor's contract.
    const last = words[words.length - 1];
    const lastFieldCx = last.fieldName();
    const lastName = lastFieldCx ? lastFieldCx.text : '`' + last.text + '`';
    const message =
      words.length > 1
        ? `order_by takes the name of a field in the query output, not a path ('${pathCx.text}'). ` +
          `To order by '${last.text}', make it an output field and order by its name` +
          (lastFieldCx === undefined
            ? `, quoting it because '${last.text}' is a reserved word: ${lastName}`
            : `: ${lastName}`) +
          '.'
        : `'${last.text}' is a reserved word, so to order by it you must quote it: ${lastName}`;
    this.contextError(pathCx, 'order-by-bad-reference', message);
    return new ast.OrderBy(new ast.FieldName('internal_error'), dir);
  }

  visitOrdering(pcx: parse.OrderingContext): ast.Ordering {
    const orderList = pcx.orderBySpec().map(o => this.visitOrderBySpec(o));
    return this.astAt(new ast.Ordering(orderList), pcx);
  }

  visitTopStatement(pcx: parse.TopStatementContext): ast.Limit {
    const topN = this.getNumber(pcx.INTEGER_LITERAL());
    return this.astAt(new ast.Limit(topN), pcx);
  }

  visitTopLevelQueryDefs(
    pcx: parse.TopLevelQueryDefsContext
  ): ast.DefineQueryList {
    const stmts = pcx
      .topLevelQueryDef()
      .map(cx => this.visitTopLevelQueryDef(cx));
    const blockNotes = this.getNotes(pcx.tags());
    const queryDefs = new ast.DefineQueryList(stmts);
    extendOwnAnnotation(queryDefs, {blockNotes});
    return queryDefs;
  }

  visitTopLevelQueryDef(pcx: parse.TopLevelQueryDefContext): ast.DefineQuery {
    const queryName = getId(pcx.queryName());
    const queryExpr = this.visit(pcx.sqExpr());
    const notes = this.getNotes(pcx.tags()).concat(
      this.getIsNotes(pcx.isDefine())
    );
    if (queryExpr instanceof ast.SourceQueryElement) {
      const queryDef = new ast.DefineQuery(queryName, queryExpr);
      extendOwnAnnotation(queryDef, {notes});
      return this.astAt(queryDef, pcx);
    }
    throw this.internalError(
      pcx,
      `Expected query definition, got a '${queryExpr.elementType}'`
    );
  }

  visitRunStatement(pcx: parse.RunStatementContext) {
    const defCx = pcx.topLevelAnonQueryDef();
    const query = this.getSqExpr(defCx.sqExpr());
    const theQuery = this.astAt(new ast.AnonymousQuery(query), defCx);
    const notes = this.getNotes(pcx.topLevelAnonQueryDef().tags());
    const blockNotes = this.getNotes(pcx.tags());
    extendOwnAnnotation(theQuery, {notes, blockNotes});
    return this.astAt(theQuery, pcx);
  }

  visitNestStatement(pcx: parse.NestStatementContext): ast.Nests {
    const nests = this.visitNestedQueryList(pcx.nestedQueryList());
    extendOwnAnnotation(nests, {blockNotes: this.getNotes(pcx.tags())});
    return nests;
  }

  visitNestedQueryList(pcx: parse.NestedQueryListContext): ast.Nests {
    return new ast.Nests(
      this.only<ast.NestFieldDeclaration>(
        pcx.nestEntry().map(cx => this.visit(cx)),
        x => x instanceof ast.NestFieldDeclaration && x,
        'query'
      )
    );
  }

  visitNestDef(pcx: parse.NestDefContext): ast.NestFieldDeclaration {
    const nameCx = pcx.queryName();
    let name: string;
    const vExpr = this.getVExpr(pcx.vExpr());
    if (nameCx) {
      name = getId(nameCx);
    } else {
      const implicitName = vExpr.getImplicitName();
      if (implicitName === undefined) {
        this.contextError(
          pcx,
          'anonymous-nest',
          '`nest:` view requires a name (add `nest_name is ...`)'
        );
      }
      name = implicitName ?? '__unnamed__';
    }
    const nestDef = new ast.NestFieldDeclaration(name, vExpr);
    const isDefineCx = pcx.isDefine();
    extendOwnAnnotation(nestDef, {
      notes: this.getNotes(pcx.tags()).concat(
        isDefineCx ? this.getIsNotes(isDefineCx) : []
      ),
    });
    return this.astAt(nestDef, pcx);
  }

  visitExploreQueryDef(
    pcx: parse.ExploreQueryDefContext
  ): ast.ViewFieldDeclaration {
    const name = getId(pcx.exploreQueryNameDef());
    const queryDef = new ast.ViewFieldDeclaration(
      name,
      this.getVExpr(pcx.vExpr())
    );
    const notes = this.getNotes(pcx.tags()).concat(
      this.getIsNotes(pcx.isDefine())
    );
    extendOwnAnnotation(queryDef, {notes});
    return this.astAt(queryDef, pcx);
  }

  visitExprNot(pcx: parse.ExprNotContext): ast.ExprNot {
    return new ast.ExprNot(this.getFieldExpr(pcx.fieldExpr()));
  }

  visitExprBool(pcx: parse.ExprBoolContext): ast.Boolean {
    return new ast.Boolean(pcx.TRUE() ? 'true' : 'false');
  }

  allFieldExpressions(exprList: parse.FieldExprContext[]): ast.ExpressionDef[] {
    return exprList.map(ecx => this.getFieldExpr(ecx));
  }

  visitExprLogicalOr(pcx: parse.ExprLogicalOrContext): ast.ExprLogicalOp {
    const left = this.getFieldExpr(pcx.fieldExpr(0));
    const right = this.getFieldExpr(pcx.fieldExpr(1));
    return new ast.ExprLogicalOp(left, 'or', right);
  }

  visitExprLogicalAnd(pcx: parse.ExprLogicalAndContext): ast.ExprLogicalOp {
    const left = this.getFieldExpr(pcx.fieldExpr(0));
    const right = this.getFieldExpr(pcx.fieldExpr(1));
    return new ast.ExprLogicalOp(left, 'and', right);
  }

  visitExprOrTree(pcx: parse.ExprOrTreeContext): ast.ExprAlternationTree {
    const left = this.getFieldExpr(pcx.fieldExpr());
    const right = this.getFieldExpr(pcx.partialAllowedFieldExpr());
    return this.astAt(new ast.ExprAlternationTree(left, '|', right), pcx);
  }

  visitExprAndTree(pcx: parse.ExprAndTreeContext): ast.ExprAlternationTree {
    const left = this.getFieldExpr(pcx.fieldExpr());
    const right = this.getFieldExpr(pcx.partialAllowedFieldExpr());
    return this.astAt(new ast.ExprAlternationTree(left, '&', right), pcx);
  }

  visitExprCoalesce(pcx: parse.ExprCoalesceContext): ast.ExprCoalesce {
    const left = this.getFieldExpr(pcx.fieldExpr()[0]);
    const right = this.getFieldExpr(pcx.fieldExpr()[1]);
    return this.astAt(new ast.ExprCoalesce(left, right), pcx);
  }

  visitPartialCompare(pcx: parse.PartialCompareContext): ast.PartialCompare {
    const partialOp = pcx.compareOp().text;
    if (ast.isComparison(partialOp)) {
      return this.astAt(
        new ast.PartialCompare(partialOp, this.getFieldExpr(pcx.fieldExpr())),
        pcx
      );
    }
    throw this.internalError(
      pcx,
      `partial comparison '${partialOp}' not recognized`
    );
  }

  visitPartialTest(pcx: parse.PartialTestContext): ast.ExpressionDef {
    const cmp = pcx.partialCompare();
    if (cmp) {
      return this.visitPartialCompare(cmp);
    }
    return this.astAt(new ast.PartialIsNull(pcx.NOT() ? '!=' : '='), pcx);
  }

  visitPartialAllowedFieldExpr(
    pcx: parse.PartialAllowedFieldExprContext
  ): ast.ExpressionDef {
    const exprCx = pcx.fieldExpr();
    if (exprCx) {
      return this.getFieldExpr(exprCx);
    }
    const partialCx = pcx.partialTest();
    if (partialCx) {
      return this.visitPartialTest(partialCx);
    }
    throw this.internalError(pcx, 'impossible partial');
  }

  visitExprString(pcx: parse.ExprStringContext): ast.ExprString {
    const str = this.getPlainStringFrom(pcx);
    return new ast.ExprString(str);
  }

  visitRawString(pcx: parse.RawStringContext): ast.ExprString {
    const str = pcx.text.slice(1).trimStart();
    const lastChar = str[str.length - 1];
    if (lastChar === '\n') {
      const t = str[0] === "'" ? '"' : "'";
      this.contextError(
        pcx,
        'literal-string-newline',
        `Missing ${t}${str[0]}${t} before end-of-line`
      );
    }
    const astStr = new ast.ExprString(str.slice(1, -1));
    return this.astAt(astStr, pcx);
  }

  visitExprRegex(pcx: parse.ExprRegexContext): ast.ExprRegEx {
    const malloyRegex = pcx.HACKY_REGEX().text;
    return new ast.ExprRegEx(malloyRegex.slice(2, -1));
  }

  visitExprNow(pcx: parse.ExprNowContext): ast.ExprNow {
    if (pcx.OPAREN()) {
      // `now` is a value, not a function; accept `now()`, warn, compile as `now`.
      this.contextError(
        pcx,
        'now-is-not-a-function',
        "'now' is a value, not a function; the parentheses are unnecessary. Write 'now'.",
        {severity: 'warn'}
      );
    }
    return new ast.ExprNow();
  }

  visitExprNumber(pcx: parse.ExprNumberContext): ast.ExprNumber {
    return new ast.ExprNumber(pcx.text);
  }

  visitExprFieldPath(pcx: parse.ExprFieldPathContext): ast.ExprIdReference {
    const idRef = new ast.ExprIdReference(
      this.getFieldPath(pcx.fieldPath(), ast.ExpressionFieldReference)
    );
    return this.astAt(idRef, pcx);
  }

  visitExprArrayQuery(pcx: parse.ExprArrayQueryContext): ast.ExpressionDef {
    this.inExperiment(ARRAY_QUERIES, pcx);
    const array = this.astAt(
      new ast.ExprIdReference(
        this.getFieldPath(pcx.fieldPath(), ast.ExpressionFieldReference)
      ),
      pcx.fieldPath()
    );
    // Only `{ ... }` stages: an array's elements have no views to name or
    // refine, and after each closing brace the parser is back in an
    // expression, so a following `+ field` is addition.
    const stages: ast.View[] = pcx
      .queryProperties()
      .map(qp =>
        this.astAt(new ast.QOpDescView(this.visitQueryProperties(qp)), qp)
      );
    const view = stages.reduce((base, op) =>
      this.astAt(new ast.ViewArrow(base, op), pcx)
    );
    const query = new ast.ExprArrayQuery(array, view);
    return this.astAt(query, pcx);
  }

  visitExprExists(pcx: parse.ExprExistsContext): ast.ExpressionDef {
    this.inExperiment(ARRAY_QUERIES, pcx);
    const join = this.astAt(
      new ast.ExprIdReference(
        this.getFieldPath(pcx.fieldPath(), ast.ExpressionFieldReference)
      ),
      pcx.fieldPath()
    );
    const test = this.astAt(
      this.visitQueryProperties(pcx.queryProperties()),
      pcx.queryProperties()
    );
    return this.astAt(new ast.ExprExists(join, test), pcx);
  }

  visitExprGivenRef(pcx: parse.ExprGivenRefContext): ast.GivenReference {
    this.inExperiment('givens', pcx);
    // GIVEN_REF token text is `$NAME`; strip the leading `$`.
    const name = pcx.GIVEN_REF().text.slice(1);
    return this.astAt(new ast.GivenReference(name), pcx);
  }

  visitExprNULL(_pcx: parse.ExprNULLContext): ast.ExprNULL {
    return new ast.ExprNULL();
  }

  visitExprExpr(pcx: parse.ExprExprContext): ast.ExpressionDef {
    return this.getFieldExpr(pcx.fieldExpr());
  }

  visitExprMinus(pcx: parse.ExprMinusContext): ast.ExprMinus {
    return new ast.ExprMinus(this.getFieldExpr(pcx.fieldExpr()));
  }

  visitExprAddSub(pcx: parse.ExprAddSubContext): ast.ExprAddSub {
    const lhs = this.getFieldExpr(pcx.fieldExpr(0));
    const rhs = this.getFieldExpr(pcx.fieldExpr(1));
    const op = pcx.PLUS() ? '+' : '-';
    return new ast.ExprAddSub(lhs, op, rhs);
  }

  visitExprMulDiv(pcx: parse.ExprMulDivContext): ast.ExprMulDiv {
    const op = pcx.STAR() ? '*' : pcx.SLASH() ? '/' : '%';
    return new ast.ExprMulDiv(
      this.getFieldExpr(pcx.fieldExpr(0)),
      op,
      this.getFieldExpr(pcx.fieldExpr(1))
    );
  }

  visitExprCompare(pcx: parse.ExprCompareContext): ast.ExprCompare {
    const op = pcx.compareOp().text;
    const left = this.getFieldExpr(pcx.fieldExpr(0));
    const right = this.getFieldExpr(pcx.fieldExpr(1));
    if (ast.isEquality(op)) {
      const wholeRange = this.rangeFromContext(pcx);
      if (right instanceof ast.ExprNULL) {
        if (op === '=') {
          this.warnWithReplacement(
            'sql-is-null',
            "Use 'is null' to check for NULL instead of '= null'",
            wholeRange,
            `${this.getSourceCode(pcx.fieldExpr(0))} is null`
          );
        } else if (op === '!=') {
          this.warnWithReplacement(
            'sql-is-not-null',
            "Use 'is not null' to check for NULL instead of '!= null'",
            wholeRange,
            `${this.getSourceCode(pcx.fieldExpr(0))} is not null`
          );
        }
      }
      return this.astAt(new ast.ExprEquality(left, op, right), pcx);
    } else if (ast.isComparison(op)) {
      return this.astAt(new ast.ExprCompare(left, op, right), pcx);
    }
    throw this.internalError(pcx, `untranslatable comparison operator '${op}'`);
  }

  visitExprUngroup(pcx: parse.ExprUngroupContext): ast.ExprUngroup {
    const flist = pcx.fieldName().map(fcx => this.getFieldName(fcx));
    const kw = pcx.ungroup().text.toLowerCase();
    return this.astAt(
      new ast.ExprUngroup(
        kw === 'all' ? kw : 'exclude',
        this.getFieldExpr(pcx.fieldExpr()),
        flist
      ),
      pcx
    );
  }

  symmetricAggregateUsageError(aggFunc: string) {
    return `Symmetric aggregate function \`${aggFunc}\` must be written as \`${aggFunc}(expression)\` or \`path.to.field.${aggFunc}()\``;
  }

  asymmetricAggregateUsageError(aggFunc: string) {
    return `Asymmetric aggregate function \`${aggFunc}\` must be written as \`path.to.field.${aggFunc}()\`, \`path.to.join.${aggFunc}(expression)\`, or \`${aggFunc}(expression)\``;
  }

  visitExprAggregate(pcx: parse.ExprAggregateContext): ast.ExpressionDef {
    const pathCx = pcx.fieldPath();
    const path = this.getFieldPath(pathCx, ast.ExpressionFieldReference);
    const source = pathCx && path ? this.astAt(path, pathCx) : undefined;
    const aggFunc = pcx.aggregate().text.toLowerCase();
    const exprDef = pcx.fieldExpr();

    if (pcx.aggregate().COUNT()) {
      if (exprDef) {
        this.contextError(
          exprDef,
          'count-expression-with-locality',
          'Expression illegal inside path.count()'
        );
      }
      return new ast.ExprCount(source);
    }

    const expr = exprDef ? this.getFieldExpr(exprDef) : undefined;

    if (aggFunc === 'min' || aggFunc === 'max') {
      if (expr) {
        this.contextError(
          pcx,
          'invalid-symmetric-aggregate',
          this.symmetricAggregateUsageError(aggFunc)
        );
      } else {
        const idRef = this.astAt(new ast.ExprIdReference(path), pathCx);
        return aggFunc === 'min'
          ? new ast.ExprMin(idRef)
          : new ast.ExprMax(idRef);
      }
    } else if (aggFunc === 'avg') {
      return new ast.ExprAvg(expr, source);
    } else if (aggFunc === 'sum') {
      return new ast.ExprSum(expr, source);
    } else {
      this.contextError(
        pcx,
        'aggregate-parse-error',
        `Cannot parse aggregate function ${aggFunc}`
      );
    }
    return new ast.ExprNULL();
  }

  /*
   * error toodos
   * for an aggregate function being called with no path predeeding ...
   * [X] sum/avg() -- always an error
   * [X] sum/avg(fieldName) -- suggest fieldName.sum
   * [X] sum/avg(expr) -- suggest source.sum(expr)
   * [X] count() -- OK
   * [X] count(anything) OK
   * ?? source.count()
   * [X] min/max() -- always an error
   * [X] min/max(expr) -- OK
   * ?? source.min/max(expr)
   */
  visitExprPathlessAggregate(
    pcx: parse.ExprPathlessAggregateContext
  ): ast.ExpressionDef {
    const exprDef = pcx.fieldExpr();
    const expr = exprDef ? this.getFieldExpr(exprDef) : undefined;
    const source = undefined;
    const aggFunc = pcx.aggregate().text.toLowerCase();

    if (aggFunc === 'count') {
      return this.astAt(
        expr ? new ast.ExprCountDistinct(expr) : new ast.ExprCount(),
        pcx
      );
    } else if (aggFunc === 'min') {
      if (expr) {
        return new ast.ExprMin(expr);
      } else {
        this.contextError(
          pcx,
          'invalid-symmetric-aggregate',
          this.symmetricAggregateUsageError(aggFunc)
        );
      }
    } else if (aggFunc === 'max') {
      if (expr) {
        return new ast.ExprMax(expr);
      } else {
        this.contextError(
          pcx,
          'invalid-symmetric-aggregate',
          this.symmetricAggregateUsageError(aggFunc)
        );
      }
    } else {
      if (expr === undefined) {
        this.contextError(
          pcx,
          'invalid-asymmetric-aggregate',
          this.asymmetricAggregateUsageError(aggFunc)
        );
        return new ast.ExprNULL();
      }
      const explicitSource = pcx.SOURCE_KW() !== undefined;
      if (aggFunc === 'avg') {
        return new ast.ExprAvg(expr, source, explicitSource);
      } else if (aggFunc === 'sum') {
        return new ast.ExprSum(expr, source, explicitSource);
      }
    }
    return new ast.ExprNULL();
  }

  visitExprApply(pcx: parse.ExprApplyContext): ast.Apply {
    return new ast.Apply(
      this.getFieldExpr(pcx.fieldExpr()),
      this.getFieldExpr(pcx.partialAllowedFieldExpr())
    );
  }

  visitExprRange(pcx: parse.ExprRangeContext): ast.Range {
    return new ast.Range(
      this.getFieldExpr(pcx.fieldExpr(0)),
      this.getFieldExpr(pcx.fieldExpr(1))
    );
  }

  visitExprCast(pcx: parse.ExprCastContext): ast.ExpressionDef {
    const type = this.getMalloyOrSQLType(pcx.malloyOrSQLType());
    return new ast.ExprCast(this.getFieldExpr(pcx.fieldExpr()), type);
  }

  getBasicMalloyType(pcx: parse.MalloyBasicTypeContext): BasicAtomicTypeDef {
    const type = pcx.text;
    if (isBasicAtomicType(type)) {
      return {type};
    }
    this.contextError(pcx, 'unexpected-malloy-type', `Unknown type '${type}'`);
    return {type: 'error'};
  }

  getMalloyType(pcx: parse.MalloyTypeContext): AtomicTypeDef {
    const basicCx = pcx.malloyBasicType();
    if (basicCx) {
      return this.getBasicMalloyType(basicCx);
    }
    const recordCx = pcx.malloyRecordType();
    if (recordCx) {
      const fields = recordCx.malloyRecordField().map(fieldCx => {
        const name = getId(fieldCx);
        const fieldType = this.getMalloyType(fieldCx.malloyType());
        return mkFieldDef(fieldType, name);
      });
      return {type: 'record', fields};
    }
    const innerCx = pcx.malloyType();
    if (innerCx) {
      return mkArrayTypeDef(this.getMalloyType(innerCx));
    }
    this.contextError(pcx, 'unexpected-malloy-type', 'Expected a type');
    return {type: 'error'};
  }

  getMalloyOrSQLType(
    pcx: parse.MalloyOrSQLTypeContext
  ): AtomicTypeDef | {raw: string} {
    const mtcx = pcx.malloyType();
    if (mtcx) {
      return this.getMalloyType(mtcx);
    }
    const rtcx = pcx.string();
    if (rtcx) {
      return {raw: this.getPlainStringFrom({string: () => rtcx})};
    }
    throw this.internalError(
      pcx,
      'Expected Malloy or SQL type to either be a Malloy type or a string'
    );
  }

  visitExprSafeCast(pcx: parse.ExprSafeCastContext): ast.ExpressionDef {
    const type = this.getMalloyOrSQLType(pcx.malloyOrSQLType());
    return new ast.ExprCast(this.getFieldExpr(pcx.fieldExpr()), type, true);
  }

  visitExprTimeTrunc(pcx: parse.ExprTimeTruncContext): ast.ExprGranularTime {
    return new ast.ExprGranularTime(
      this.getFieldExpr(pcx.fieldExpr()),
      this.visitTimeframe(pcx.timeframe()).text
    );
  }

  visitTimeframe(pcx: parse.TimeframeContext): ast.Timeframe {
    return new ast.Timeframe(pcx.text);
  }

  visitExprForRange(pcx: parse.ExprForRangeContext): ast.ForRange {
    const begin = this.getFieldExpr(pcx._startAt);
    const duration = this.getFieldExpr(pcx._duration);
    const units = this.visitTimeframe(pcx.timeframe());
    return new ast.ForRange(begin, duration, units);
  }

  visitExprAggFunc(pcx: parse.ExprAggFuncContext): ast.ExpressionDef {
    const argsCx = pcx.argumentList();
    const args = argsCx ? this.allFieldExpressions(argsCx.fieldExpr()) : [];

    const fn = getId(pcx);

    const pathCx = pcx.fieldPath();
    const path = pathCx
      ? this.getFieldPath(pathCx, ast.ExpressionFieldReference)
      : undefined;
    const source = pathCx && path ? this.astAt(path, pathCx) : undefined;

    if (ast.ExprTimeExtract.extractor(fn)) {
      return this.astAt(new ast.ExprTimeExtract(fn, args), pcx);
    }
    return this.astAt(
      new ast.ExprFunc(fn, args, false, undefined, source),
      pcx
    );
  }

  visitExprFunc(pcx: parse.ExprFuncContext): ast.ExpressionDef {
    const argsCx = pcx.argumentList();
    const args = argsCx ? this.allFieldExpressions(argsCx.fieldExpr()) : [];

    const isRaw = pcx.EXCLAM() !== undefined;
    const malloyTypeCx = pcx.malloyType();
    const explicitType = malloyTypeCx
      ? this.getMalloyType(malloyTypeCx)
      : undefined;

    let fn = getOptionalId(pcx) || pcx.timeframe()?.text;
    if (fn === undefined) {
      this.contextError(
        pcx,
        'failed-to-parse-function-name',
        'Function name error'
      );
      fn = 'FUNCTION_NAME_ERROR';
    }

    if (ast.ExprTimeExtract.extractor(fn)) {
      return this.astAt(new ast.ExprTimeExtract(fn, args), pcx);
    }
    return this.astAt(new ast.ExprFunc(fn, args, isRaw, explicitType), pcx);
  }

  visitExprDuration(pcx: parse.ExprDurationContext): ast.ExprDuration {
    return new ast.ExprDuration(
      this.getFieldExpr(pcx.fieldExpr()),
      this.visitTimeframe(pcx.timeframe()).text
    );
  }

  visitCaseStatement(pcx: parse.CaseStatementContext): ast.Case {
    const valueCx = pcx._valueExpr;
    const value = valueCx ? this.getFieldExpr(valueCx) : undefined;
    const whenCxs = pcx.caseWhen();
    const whens = whenCxs.map(whenCx => {
      return new ast.CaseWhen(
        this.getFieldExpr(whenCx._condition),
        this.getFieldExpr(whenCx._result)
      );
    });
    const elseCx = pcx._caseElse;
    const theElse = elseCx ? this.getFieldExpr(elseCx) : undefined;
    this.warnWithReplacement(
      'sql-case',
      'Use a `pick` statement instead of `case`',
      this.rangeFromContext(pcx),
      `${[
        ...(valueCx ? [`${this.getSourceCode(valueCx)} ?`] : []),
        ...whenCxs.map(
          whenCx =>
            `pick ${this.getSourceCode(
              whenCx._result
            )} when ${this.getSourceCode(whenCx._condition)}`
        ),
        elseCx ? `else ${elseCx.text}` : 'else null',
      ].join(' ')}`
    );
    return new ast.Case(value, whens, theElse);
  }

  visitPickStatement(pcx: parse.PickStatementContext): ast.Pick {
    const picks = pcx.pick().map(pwCx => {
      let pickExpr: ast.ExpressionDef | undefined;
      if (pwCx._pickValue) {
        pickExpr = this.getFieldExpr(pwCx._pickValue);
      }
      return new ast.PickWhen(pickExpr, this.getFieldExpr(pwCx._pickWhen));
    });
    if (pcx.ELSE()) {
      return new ast.Pick(picks, this.getFieldExpr(pcx._pickElse));
    }
    return new ast.Pick(picks);
  }

  visitExprFieldProps(pcx: parse.ExprFieldPropsContext) {
    const statements = this.only<ast.FieldPropStatement>(
      pcx
        .fieldProperties()
        .fieldPropertyStatement()
        .map(scx => this.visit(scx)),
      x => ast.isFieldPropStatement(x) && x,
      'field property statement'
    );
    return new ast.ExprProps(this.getFieldExpr(pcx.fieldExpr()), statements);
  }

  visitPartitionByStatement(pcx: parse.PartitionByStatementContext) {
    return this.astAt(
      new ast.PartitionBy(
        pcx
          .id()
          .map(idCx =>
            this.astAt(
              new ast.PartitionByFieldReference([
                this.astAt(new ast.FieldName(idToStr(idCx)), idCx),
              ]),
              idCx
            )
          )
      ),
      pcx
    );
  }

  visitGroupedByStatement(pcx: parse.GroupedByStatementContext) {
    this.inExperiment('grouped_by', pcx);
    return this.astAt(
      new ast.GroupedBy(
        pcx
          .id()
          .map(idCx =>
            this.astAt(
              new ast.GroupedByReference([
                this.astAt(new ast.FieldName(idToStr(idCx)), idCx),
              ]),
              idCx
            )
          )
      ),
      pcx
    );
  }

  visitLiteralTimestamp(pcx: parse.LiteralTimestampContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralTimestamp.parse);
  }

  visitLiteralHour(pcx: parse.LiteralHourContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralHour.parse);
  }

  visitLiteralDay(pcx: parse.LiteralDayContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralDay.parse);
  }

  visitLiteralWeek(pcx: parse.LiteralWeekContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralWeek.parse);
  }

  visitLiteralMonth(pcx: parse.LiteralMonthContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralMonth.parse);
  }

  visitLiteralQuarter(pcx: parse.LiteralQuarterContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralQuarter.parse);
  }

  visitLiteralYear(pcx: parse.LiteralYearContext): ast.ExpressionDef {
    return this.parseTime(pcx, ast.LiteralYear.parse);
  }

  visitExportStatement(pcx: parse.ExportStatementContext): ast.ExportStatement {
    const items = pcx.exportItem().map(itemCx => {
      const idCx = itemCx.id();
      return this.astAt(new ast.ExportItem(idToStr(idCx)), idCx);
    });
    return this.astAt(new ast.ExportStatement(items), pcx);
  }

  visitImportStatement(pcx: parse.ImportStatementContext): ast.ImportStatement {
    const url = this.getPlainStringFrom(pcx.importURL());
    const importStmt = this.astAt(
      new ast.ImportStatement(url, this.parseInfo.importBaseURL),
      pcx
    );
    const selectCx = pcx.importSelect();
    if (selectCx) {
      for (const item of selectCx.importItem()) {
        const ids = item.id();
        const oldName = ids[1]
          ? this.astAt(new ast.ImportSourceName(idToStr(ids[1])), ids[1])
          : undefined;
        importStmt.push(
          this.astAt(new ast.ImportSelect(idToStr(ids[0]), oldName), ids[0])
        );
      }
    }
    return importStmt;
  }

  visitDebugExpr(pcx: parse.DebugExprContext): ast.ExpressionDef {
    return this.getFieldExpr(pcx.fieldExpr());
  }

  visitSampleStatement(pcx: parse.SampleStatementContext): ast.SampleProperty {
    const rowCx = pcx.sampleSpec().INTEGER_LITERAL();
    if (rowCx) {
      return new ast.SampleProperty({rows: this.getNumber(rowCx)});
    }
    const limitCx = pcx.sampleSpec().PERCENT_LITERAL();
    if (limitCx) {
      return new ast.SampleProperty({percent: this.getNumber(limitCx)});
    }
    const enabled = pcx.sampleSpec().TRUE() !== undefined;
    return new ast.SampleProperty({enable: enabled});
  }

  updateCompilerFlags(tags: ast.ModelAnnotation) {
    const parseCompilerFlagsTimer = new Timer('parse_compiler_flags');
    if (this.restrictedMode) {
      // `##!` lines in restricted text never become active flags. The
      // user-facing rejection is logged at execute time (see
      // ModelAnnotation.execute) so it doesn't short-circuit ASTStep,
      // which lets every other restricted-mode violation in the same
      // compile log its own diagnostic.
      this.timer.contribute([parseCompilerFlagsTimer.stop()]);
      return;
    }
    const newNotes = tags.getCompilerFlagNotes();
    if (newNotes.length > 0) {
      const oldLength = this.compilerFlagSrc.length;
      this.compilerFlagSrc.push(...newNotes.map(note => note.text));
      const {tag, log} = parseAnnotation(this.compilerFlagSrc);
      this.compilerFlagTag = tag;
      for (const err of log) {
        if (err.parseIndex >= oldLength) {
          this.msgLog.log({
            code: 'tag-parse-error',
            severity: 'error',
            message: err.message,
            at: newNotes[err.parseIndex - oldLength].at,
          });
        }
      }
    }
    this.timer.contribute([parseCompilerFlagsTimer.stop()]);
  }

  visitDocAnnotations(pcx: parse.DocAnnotationsContext): ast.ModelAnnotation {
    for (const a of pcx.docAnnotation()) {
      const block = a.docBlockAnnotation();
      if (block && !block.BLOCK_ANNOTATION_END()) {
        this.contextError(
          pcx,
          'unclosed-block-annotation',
          'Multi-line annotation is not closed, add correctly indented "|##"'
        );
      }
    }
    const allNotes: Note[] = pcx.docAnnotation().map(a => {
      const note = noteFromAnnotation(a, this.parseInfo);
      this.warnIfMalformedPrefix(note.text, a);
      return note;
    });
    const tags = new ast.ModelAnnotation(allNotes);
    this.updateCompilerFlags(tags);
    return tags;
  }

  visitIgnoredObjectAnnotations(
    pcx: parse.IgnoredObjectAnnotationsContext
  ): IgnoredElement {
    const hasUnclosedBlock = pcx.annotation().some(a => {
      const block = a.blockAnnotation();
      return block && !block.BLOCK_ANNOTATION_END();
    });
    if (hasUnclosedBlock) {
      this.contextError(
        pcx,
        'unclosed-block-annotation',
        'Multi-line annotation is not closed, add correctly indented "|#"'
      );
    } else {
      this.contextError(
        pcx,
        'orphaned-object-annotation',
        'Object annotation not connected to any object'
      );
    }
    return new IgnoredElement(pcx.text);
  }

  visitIgnoredModelAnnotations(
    pcx: parse.IgnoredModelAnnotationsContext
  ): IgnoredElement {
    const hasUnclosedBlock = pcx.docAnnotation().some(a => {
      const block = a.docBlockAnnotation();
      return block && !block.BLOCK_ANNOTATION_END();
    });
    if (hasUnclosedBlock) {
      this.contextError(
        pcx,
        'unclosed-block-annotation',
        'Multi-line annotation is not closed, add correctly indented "|##"'
      );
    } else {
      this.contextError(
        pcx,
        'misplaced-model-annotation',
        'Model annotations not allowed at this scope'
      );
    }
    return new IgnoredElement(pcx.text);
  }

  visitDefExploreAnnotation(
    pcx: parse.DefExploreAnnotationContext
  ): ast.ObjectAnnotation {
    const allNotes = this.getNotes(pcx);
    return new ast.ObjectAnnotation(allNotes);
  }

  getSQArgument(pcx: parse.SourceArgumentContext): ast.Argument {
    const id = pcx.argumentId();
    const ref = id
      ? this.astAt(
          new ast.PartitionByFieldReference([
            this.astAt(new ast.FieldName(idToStr(id.id())), id),
          ]),
          id
        )
      : undefined;
    return this.astAt(
      new ast.Argument({
        id: ref,
        value: this.getFieldExpr(pcx.fieldExpr()),
      }),
      pcx
    );
  }

  getSQArguments(
    pcx: parse.SourceArgumentsContext | undefined
  ): ast.Argument[] | undefined {
    if (pcx === undefined) return undefined;
    this.inExperiment('parameters', pcx);
    return pcx.sourceArgument().map(arg => this.getSQArgument(arg));
  }

  visitSQID(pcx: parse.SQIDContext) {
    const ref = this.getModelEntryName(pcx);
    const args = this.getSQArguments(pcx.sourceArguments());
    return this.astAt(new ast.SQReference(ref, args), pcx.id());
  }

  protected getSqExpr(cx: parse.SqExprContext): ast.SourceQueryElement {
    const result = this.visit(cx);
    if (result instanceof ast.SourceQueryElement) {
      return result;
    }
    this.contextError(
      cx,
      'unexpected-non-source-query-expression-node',
      `Expected a source/query expression, not '${result.elementType}'`
    );
    return new ErrorNode();
  }

  visitSQExtendedSource(pcx: parse.SQExtendedSourceContext) {
    const extendSrc = this.getSqExpr(pcx.sqExpr());
    const includeBlock = pcx.includeBlock();
    const includeList = includeBlock
      ? this.getIncludeItems(includeBlock)
      : undefined;
    const src = new ast.SQExtend(
      extendSrc,
      this.getSourceExtensions(pcx.exploreProperties()),
      includeList
    );
    return this.astAt(src, pcx);
  }

  visitSQTypedSource(pcx: parse.SQTypedSourceContext) {
    this.inExperiment('virtual_source', pcx);
    const sqSrc = this.getSqExpr(pcx.sqExpr());
    const userTypes = pcx
      .sourceTypeConstraints()
      .userTypeName()
      .map(nameCx => this.astAt(this.getModelEntryName(nameCx), nameCx));
    return this.astAt(new ast.SQTypedSource(sqSrc, userTypes), pcx);
  }

  getIncludeItems(pcx: parse.IncludeBlockContext): ast.IncludeItem[] {
    this.inExperiment('access_modifiers', pcx);
    return pcx
      .includeItem()
      .map(item => this.getIncludeItem(item))
      .filter(isNotUndefined);
  }

  getIncludeItem(pcx: parse.IncludeItemContext): ast.IncludeItem | undefined {
    const tagsCx = pcx.tags();
    const blockNotes = tagsCx ? this.getNotes(tagsCx) : [];
    const exceptList = pcx.includeExceptList();
    if (exceptList) {
      if (tagsCx && blockNotes.length > 0) {
        this.contextError(
          tagsCx,
          'cannot-tag-include-except',
          'Tags on `except:` are ignored',
          {severity: 'warn'}
        );
      }
      const fieldList = this.getExcludeList(exceptList);
      return this.astAt(new ast.IncludeExceptItem(fieldList), pcx);
    } else {
      const listCx = pcx.includeList();
      if (listCx === undefined) {
        this.contextError(
          pcx.orphanedAnnotation() ?? pcx,
          'orphaned-object-annotation',
          'This tag is not attached to anything',
          {severity: 'warn'}
        );
        return undefined;
      }
      const kind = this.getAccessLabelProp(pcx.accessLabelProp());
      const fieldList = this.getIncludeList(listCx);
      const item = this.astAt(new ast.IncludeAccessItem(kind, fieldList), pcx);
      extendOwnAnnotation(item, {blockNotes});
      return item;
    }
  }

  getIncludeList(pcx: parse.IncludeListContext): ast.IncludeListItem[] {
    const listCx = pcx.includeField();
    if (listCx === undefined) {
      throw this.internalError(pcx, 'Expected a field name list');
    }
    return listCx.map(fieldCx => this.getIncludeListItem(fieldCx));
  }

  getExcludeList(
    pcx: parse.IncludeExceptListContext
  ): (ast.AccessModifierFieldReference | ast.WildcardFieldReference)[] {
    return pcx.includeExceptListItem().map(fcx => {
      if (fcx.tags().annotation().length > 0) {
        this.contextError(
          fcx.tags(),
          'cannot-tag-include-except',
          'Tags on `except:` are ignored',
          {severity: 'warn'}
        );
      }
      const fieldNameCx = fcx.fieldPath();
      if (fieldNameCx) {
        return this.astAt(
          this.getFieldPath(fieldNameCx, ast.AccessModifierFieldReference),
          fieldNameCx
        ) as ast.AccessModifierFieldReference;
      }
      const wildcardCx = fcx.collectionWildCard();
      if (wildcardCx) {
        return this.astAt(this.visitCollectionWildCard(wildcardCx), wildcardCx);
      }
      throw this.internalError(fcx, 'Expected a field name or wildcard');
    });
  }

  getIncludeListItem(pcx: parse.IncludeFieldContext): ast.IncludeListItem {
    const wildcardCx = pcx.collectionWildCard();
    const wildcard = wildcardCx
      ? this.visitCollectionWildCard(wildcardCx)
      : undefined;
    const as = pcx._as ? this.getFieldName(pcx._as) : undefined;
    const tags1cx = pcx.tags();
    const tags1 = tags1cx ? this.getNotes(tags1cx) : [];
    const tags2cx = pcx.isDefine();
    const tags2 = tags2cx ? this.getIsNotes(tags2cx) : [];
    const notes = [...tags1, ...tags2];
    const name = pcx._name
      ? (this.astAt(
          this.getFieldPath(pcx._name, ast.AccessModifierFieldReference),
          pcx._name
        ) as ast.AccessModifierFieldReference)
      : undefined;
    const reference = name ?? wildcard;
    if (reference === undefined) {
      throw this.internalError(pcx, 'Expected a field name or wildcard');
    }
    const item = this.astAt(
      new ast.IncludeListItem(reference, as?.refString),
      pcx
    );
    extendOwnAnnotation(item, {notes});
    return item;
  }

  visitSQParens(pcx: parse.SQParensContext) {
    // TODO maybe implement a pass-through SQParens node
    const sqExpr = this.getSqExpr(pcx.sqExpr());
    return this.astAt(sqExpr, pcx);
  }

  visitSQCompose(pcx: parse.SQComposeContext) {
    const sources = pcx.sqExpr().map(sqExpr => this.getSqExpr(sqExpr));
    this.inExperiment('composite_sources', pcx);
    return this.astAt(new ast.SQCompose(sources), pcx);
  }

  visitSQArrow(pcx: parse.SQArrowContext) {
    const applyTo = this.getSqExpr(pcx.sqExpr());
    const headCx = pcx.segExpr();
    const sqExpr = new ast.SQArrow(applyTo, this.getVExpr(headCx));
    return this.astAt(sqExpr, pcx);
  }

  getVExpr(pcx: ParserRuleContext) {
    const expr = this.visit(pcx);
    if (expr instanceof ast.View) {
      return expr;
    }
    throw this.internalError(pcx, `Expected view, got a '${expr.elementType}'`);
  }

  visitSegField(pcx: parse.SegFieldContext) {
    return new ast.ReferenceView(
      this.getFieldPath(pcx.fieldPath(), ast.ViewOrScalarFieldReference)
    );
  }

  visitSegOps(pcx: parse.SegOpsContext) {
    return new ast.QOpDescView(
      this.visitQueryProperties(pcx.queryProperties())
    );
  }

  visitSegParen(pcx: parse.SegParenContext) {
    // TODO maybe make an actual pass-through node in the AST
    return this.visit(pcx.vExpr());
  }

  visitVSeg(pcx: parse.VSegContext) {
    return this.visit(pcx.segExpr());
  }

  visitSegRefine(pcx: parse.SegRefineContext) {
    return new ast.ViewRefine(this.getVExpr(pcx._lhs), this.getVExpr(pcx._rhs));
  }

  visitVArrow(pcx: parse.VArrowContext) {
    return new ast.ViewArrow(this.getVExpr(pcx._lhs), this.getVExpr(pcx._rhs));
  }

  visitSQRefinedQuery(pcx: parse.SQRefinedQueryContext) {
    const refineThis = this.getSqExpr(pcx.sqExpr());
    const refine = pcx.segExpr();
    const refined = new ast.SQRefine(refineThis, this.getVExpr(refine));
    return this.astAt(refined, pcx);
  }

  visitSQTable(pcx: parse.SQTableContext) {
    const theTable = this.visit(pcx.exploreTable());
    if (theTable instanceof TableSource) {
      const sqTable = new ast.SQSource(theTable);
      return this.astAt(sqTable, pcx);
    }
    return new ErrorNode();
  }

  visitSQVirtual(pcx: parse.SQVirtualContext) {
    const theVirtual = this.visitVirtualSource(pcx.virtualSource());
    const sqVirtual = new ast.SQSource(theVirtual);
    return this.astAt(sqVirtual, pcx);
  }

  visitSQSQL(pcx: parse.SQSQLContext) {
    const sqExpr = new ast.SQSource(this.visitSqlSource(pcx.sqlSource()));
    return this.astAt(sqExpr, pcx);
  }

  visitExperimentalStatementForTesting(
    pcx: parse.ExperimentalStatementForTestingContext
  ) {
    this.inExperiment('compilerTestExperimentParse', pcx);
    return this.astAt(
      new ast.ExperimentalExperiment('compilerTestExperimentTranslate'),
      pcx
    );
  }

  visitRecordRef(pcx: parse.RecordRefContext) {
    const idRef = new ast.ExprIdReference(
      this.getFieldPath(pcx.fieldPath(), ast.ExpressionFieldReference)
    );
    return this.astAt(new ast.RecordElement({path: idRef}), pcx);
  }

  visitRecordExpr(pcx: parse.RecordExprContext) {
    const value = this.getFieldExpr(pcx.fieldExpr());
    const keyCx = pcx.recordKey();
    const recInit = keyCx ? {key: getId(keyCx), value} : {value};
    return this.astAt(new ast.RecordElement(recInit), pcx);
  }

  visitExprLiteralRecord(pcx: parse.ExprLiteralRecordContext) {
    const els = this.only<ast.RecordElement>(
      pcx.recordElement().map(elCx => this.astAt(this.visit(elCx), elCx)),
      visited => visited instanceof ast.RecordElement && visited,
      'a legal record property description'
    );
    return new ast.RecordLiteral(els);
  }

  visitExprArrayLiteral(pcx: parse.ExprArrayLiteralContext): ast.ArrayLiteral {
    const contents = pcx.fieldExpr().map(fcx => this.getFieldExpr(fcx));
    const literal = new ast.ArrayLiteral(contents);
    return this.astAt(literal, pcx);
  }

  visitExprWarnLike(pcx: parse.ExprWarnLikeContext): ast.ExprCompare {
    let op: ast.CompareMalloyOperator = '~';
    const left = pcx.fieldExpr(0);
    const right = pcx.fieldExpr(1);
    const wholeRange = this.rangeFromContext(pcx);
    if (pcx.NOT()) {
      op = '!~';
      this.warnWithReplacement(
        'sql-not-like',
        "Use Malloy operator '!~' instead of 'NOT LIKE'",
        wholeRange,
        `${this.getSourceCode(left)} !~ ${this.getSourceCode(right)}`
      );
    } else {
      this.warnWithReplacement(
        'sql-like',
        "Use Malloy operator '~' instead of 'LIKE'",
        wholeRange,
        `${this.getSourceCode(left)} ~ ${this.getSourceCode(right)}`
      );
    }
    return this.astAt(
      new ast.ExprCompare(
        this.getFieldExpr(left),
        op,
        this.getFieldExpr(right)
      ),
      pcx
    );
  }

  visitExprNullCheck(pcx: parse.ExprNullCheckContext): ast.ExprIsNull {
    const expr = pcx.fieldExpr();
    return this.astAt(
      new ast.ExprIsNull(this.getFieldExpr(expr), pcx.NOT() ? '!=' : '='),
      pcx
    );
  }

  visitExprInGiven(pcx: parse.ExprInGivenContext): ast.ExprInGiven {
    this.inExperiment('givens', pcx);
    const lhs = this.getFieldExpr(pcx.fieldExpr());
    const isNot = !!pcx.NOT();
    const givenName = pcx.GIVEN_REF().text.slice(1);
    const givenRef = this.astAt(
      new ast.GivenReference(givenName),
      pcx.GIVEN_REF()
    );
    return this.astAt(new ast.ExprInGiven(lhs, isNot, givenRef), pcx);
  }

  visitExprWarnIn(pcx: parse.ExprWarnInContext): ast.ExprLegacyIn {
    const expr = this.getFieldExpr(pcx.fieldExpr());
    const isNot = !!pcx.NOT();
    const from = pcx.fieldExprList().fieldExpr();
    const inStmt = this.astAt(
      new ast.ExprLegacyIn(
        expr,
        isNot,
        from.map(f => this.getFieldExpr(f))
      ),
      pcx
    );
    this.warnWithReplacement(
      'sql-in',
      `Use = (a|b|c) instead of${isNot ? ' NOT' : ''} IN (a,b,c)`,
      this.rangeFromContext(pcx),
      `${this.getSourceCode(pcx.fieldExpr())} ${isNot ? '!=' : '='} (${from
        .map(f => this.getSourceCode(f))
        .join(' | ')})`
    );
    return inStmt;
  }

  visitTickFilterString(
    pcx: parse.TickFilterStringContext
  ): ast.ExprFilterExpression {
    const fString = pcx.text.slice(1).trimStart(); // remove fSPACE
    const lastChar = fString[fString.length - 1];
    if (lastChar === '\n') {
      const t = fString[0] === "'" ? '"' : "'";
      this.contextError(
        pcx,
        'literal-string-newline',
        `Missing $${t}${fString[0]}${t} before end-of-line`
      );
    }
    const filterText = fString.slice(1, -1);
    const mfe = new ast.ExprFilterExpression(filterText);
    return this.astAt(mfe, pcx);
  }

  visitTripFilterString(
    pcx: parse.TripFilterStringContext
  ): ast.ExprFilterExpression {
    const fString = pcx.text.slice(1).trimStart();
    const filterText = fString.slice(3, -3);
    const mfe = new ast.ExprFilterExpression(filterText);
    return this.astAt(mfe, pcx);
  }
}
