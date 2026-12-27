/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  DocumentLocation,
  DocumentPosition,
  DocumentReference,
  ImportLocation,
  ModelDef,
  Note,
  SourceDef,
  SQLSourceDef,
  DependencyTree,
  DocumentRange,
  VirtualMap,
} from '../model/malloy_types';
import {IR_VERSION, mkSafeRecord} from '../model/malloy_types';
import {dependencyURLs, mkModelDef, mkModelID} from '../model/utils';
import * as ast from './ast';
import {MalloyToAST} from './malloy-to-ast';
import type {
  LogMessage,
  LogMessageOptions,
  MessageCode,
  MessageParameterType,
} from './parse-log';
import {BaseMessageLogger, makeLogMessage} from './parse-log';
import type {FindReferencesData} from './parse-tree-walkers/find-external-references';
import {findReferences} from './parse-tree-walkers/find-external-references';
import {getDialect} from '../dialect';
import type {ZoneData} from './zone';
import {Zone} from './zone';
import {walkForDocumentSymbols} from './parse-tree-walkers/document-symbol-walker';
import type {DocumentCompletion} from './parse-tree-walkers/document-completion-walker';
import {walkForDocumentCompletions} from './parse-tree-walkers/document-completion-walker';
import type {DocumentHelpContext} from './parse-tree-walkers/document-help-context-walker';
import {walkForDocumentHelpContext} from './parse-tree-walkers/document-help-context-walker';
import {ReferenceList} from './reference-list';
import type {
  ResponseBase,
  ASTResponse,
  CompletionsResponse,
  DataRequestResponse,
  ProblemResponse,
  FatalResponse,
  FinalResponse,
  HelpContextResponse,
  MetadataResponse,
  ModelDataRequest,
  NeedURLData,
  TranslateResponse,
  TablePathResponse,
} from './translate-response';
import {isNeedResponse} from './translate-response';
import {
  getSourceInfo,
  locationContainsPosition,
  rangeFromContext,
} from './utils';
import type {Tag} from '@malloydata/malloy-tag';
import {parseAnnotation} from '@malloydata/malloy-tag';
import type {MalloyParseInfo} from './malloy-parse-info';
import {walkForTablePath} from './parse-tree-walkers/find-table-path-walker';
import {
  annotationToTag,
  collectAnnotations,
} from '../api/foundation/annotation';
import {MalloyDocumentContext} from './lib/Malloy/MalloyParser';
import {isUnclosedBlock, noteFromAnnotation} from './parse-utils';
import type {EventStream} from '../runtime_types';
import {runMalloyParser} from './run-malloy-parser';
import type {ParserRuleContext} from 'antlr4ts';
import {Timer} from '../timing';

export type StepResponses =
  | DataRequestResponse
  | ASTResponse
  | TranslateResponse
  | ParseResponse
  | MetadataResponse
  | PretranslatedResponse;

/**
 * A Translation is a series of translation steps. Each step can depend
 * on other steps, in which case the preceeding steps will be passed
 * to the constructor. The translator methods will then ask the final
 * step for the answer, and it will call up the chain asking all the
 * steps that it depends on for their answers.
 *
 * Any step can return a result which will be ...
 *   "I had errors, go no further"
 *   "I hit a spot where I need more data before I can continue"
 *   "I am done, here is the result of this step"
 */
interface TranslationStep {
  step(that: MalloyTranslation): StepResponses;
}

interface ParseData
  extends ResponseBase, ProblemResponse, NeedURLData, FinalResponse {
  parse: MalloyParseInfo;
}

export type ParseResponse = Partial<ParseData>;

interface PretranslatedData {
  translation: ModelDef;
}

export type PretranslatedResponse = PretranslatedData | null;

/**
 * What the host supplied for an imported URL: its text, or a model it
 * translated earlier.
 */
export type ImportedCode = ImportedText | ImportedModel;

interface ImportedText {
  kind: 'text';
  text: string;
}

interface ImportedModel {
  kind: 'model';
  modelDef: ModelDef;
}

/**
 * ParseStep -- Parse the source URL
 */
interface SourceInfo {
  lines: string[];
  at: {begin: number; end: number}[];
  length: number;
}
class ParseStep implements TranslationStep {
  response?: ParseResponse;
  sourceInfo?: SourceInfo;

  step(that: MalloyTranslation): ParseResponse {
    const stepTimer = new Timer('parse_step');
    if (this.response) {
      return this.response;
    }

    if (!that.urlIsFullPath) {
      return that.fatalResponse();
    }

    const srcEnt = that.root.importZone.getEntry(that.sourceURL);
    if (srcEnt.status !== 'present') {
      if (srcEnt.status === 'error') {
        const at = srcEnt.firstReference || that.defaultLocation();
        that.root.logError(
          'import-error',
          {
            message: srcEnt.message,
            url: that.sourceURL,
          },
          {at}
        );
        this.response = that.fatalResponse();
        return this.response;
      }
      return {urls: [that.sourceURL]};
    }
    if (srcEnt.value.kind === 'model') {
      throw new Error(
        `INTERNAL COMPILER ERROR: asked to parse '${that.sourceURL}', which was supplied already translated; this is likely a compiler bug`
      );
    }
    const parseModelTimer = new Timer('parse_malloy');
    const text = srcEnt.value.text;
    const source = text === '' ? '\n' : text;
    this.sourceInfo = getSourceInfo(source);

    let parse: MalloyParseInfo | undefined;
    try {
      parse = this.runParser(source, this.sourceInfo, that);
    } catch (parseException) {
      that.root.logError('parse-exception', {message: parseException.message});
      parse = undefined;
    }

    stepTimer.contribute([parseModelTimer.stop()]);

    if (that.root.logger.hasErrors()) {
      this.response = {
        parse,
        ...that.fatalResponse(),
      };
    } else {
      this.response = {parse};
    }
    return {...this.response, timingInfo: stepTimer.stop()};
  }

  private runParser(
    source: string,
    sourceInfo: SourceInfo,
    that: MalloyTranslation
  ): MalloyParseInfo {
    const parse = runMalloyParser(
      source,
      that.sourceURL,
      sourceInfo,
      that.root.logger,
      that.grammarRule
    );

    return {
      ...parse,
      importBaseURL: that.importBaseURL || that.sourceURL,
    };
  }
}

/**
 * Parse one URL's text and register what it refers to: the URLs it imports,
 * the connections and tables it names. The root runs this for every URL in
 * the translation; see `MalloyTranslator.resolveImports`.
 */
class ImportsAndTablesStep implements TranslationStep {
  parseReferences: FindReferencesData | undefined = undefined;
  constructor(readonly parseStep: ParseStep) {}

  step(that: MalloyTranslation): DataRequestResponse | ParseResponse {
    const parseReq = this.parseStep.step(that);
    if (parseReq.parse === undefined) {
      return parseReq;
    }

    // Every reference this step would register — connection dialects,
    // imports, table schemas — is for a construct that's forbidden in
    // restricted code.
    if (that.root.restrictedMode) {
      return {timingInfo: parseReq.timingInfo};
    }

    if (!this.parseReferences) {
      this.parseReferences = findReferences(
        that,
        parseReq.parse.tokenStream,
        parseReq.parse.root
      );

      // Register connection dialects and imports immediately. Table
      // references are deferred until dialects are resolved, because
      // validating a table path requires knowing its dialect's grammar.

      for (const [connName, need] of this.parseReferences.connectionDialects) {
        that.root.connectionDialectZone.reference(connName, {
          url: that.sourceURL,
          range: need.firstReference,
        });
      }

      for (const [relativeRef, firstRef] of this.parseReferences.urls) {
        try {
          const ref = decodeURI(
            new URL(
              relativeRef,
              that.importBaseURL || that.sourceURL
            ).toString()
          );
          that.root.addURLTranslator(ref);
          that.imports.push({
            importURL: ref,
            location: {url: that.sourceURL, range: firstRef},
          });
          that.root.importZone.reference(ref, {
            url: that.sourceURL,
            range: firstRef,
          });
        } catch (err) {
          // This import spec is so bad the URL library threw up, this
          // may be impossible, because it will append any garbage
          // to the known good rootURL assuming it is relative
          that.root.logError(
            'invalid-import-url',
            `Malformed URL '${relativeRef}'"`,
            {at: {url: that.sourceURL, range: firstRef}}
          );
        }
      }
    }

    if (that.root.logger.hasErrors()) {
      // Since we knew we parsed without errors, this would only be from
      // having a malformed URL on an import reference.
      return {timingInfo: parseReq.timingInfo};
    }

    let allMissing: DataRequestResponse = {};

    // A path can only be canonicalized once its dialect is known; references
    // whose dialect isn't resolved yet are skipped and re-scanned next round.
    // Invalid paths are dropped here and re-reported by the AST step.
    // tableRequests feeds the missing-table loop below.
    const tableRequests: Record<
      string,
      {connectionName: string; tablePath: string}
    > = {};
    for (const info of this.parseReferences.tables.values()) {
      const dialectName = that.root.connectionDialectZone.get(
        info.connectionName
      );
      if (dialectName === undefined) continue;
      const result = getDialect(dialectName).sqlValidateTableName(
        info.tablePath
      );
      if (!result.ok) continue;
      const key = `${info.connectionName}:${result.canonical}`;
      tableRequests[key] = {
        connectionName: info.connectionName,
        tablePath: result.canonical,
      };
      that.root.schemaZone.reference(key, {
        url: that.sourceURL,
        range: info.firstReference,
      });
    }

    const missingTables = that.root.schemaZone.getUndefined();
    if (missingTables) {
      const tables = {};
      for (const key of missingTables) {
        const request = tableRequests[key];
        if (request === undefined) continue;
        tables[key] = request;
      }
      if (Object.keys(tables).length > 0) {
        allMissing = {tables};
      }
    }

    const missingDialects = that.root.connectionDialectZone.getUndefined();
    if (missingDialects) {
      // Keyed by connection name, user text: a plain `{}` would turn a
      // connection named `__proto__` into a prototype and drop the request.
      const connectionDialects = mkSafeRecord<{connectionName: string}>();
      for (const connName of missingDialects) {
        connectionDialects[connName] = {connectionName: connName};
      }
      allMissing = {...allMissing, connectionDialects};
    }

    const missingImports = that.root.importZone.getUndefined() ?? [];
    if (missingImports.length > 0) {
      allMissing = {
        ...allMissing,
        urls: missingImports,
      };
    }

    if (isNeedResponse(allMissing)) {
      return {...allMissing, timingInfo: parseReq.timingInfo};
    }

    return {timingInfo: parseReq.timingInfo};
  }
}

/**
 * A document's own `##` statements, in the order written. An unclosed block
 * is left out; the visitor reports it.
 */
function documentModelNotes(parseInfo: MalloyParseInfo): Note[] {
  const doc = parseInfo.root;
  if (!(doc instanceof MalloyDocumentContext)) {
    return [];
  }
  return doc
    .malloyStatement()
    .flatMap(stmt => stmt.docAnnotations()?.docAnnotation() ?? [])
    .filter(cx => !isUnclosedBlock(cx))
    .map(cx => noteFromAnnotation(cx, parseInfo));
}

class ASTStep implements TranslationStep {
  response?: ASTResponse;
  private walked = false;
  constructor(readonly importStep: ImportsAndTablesStep) {}

  /**
   * Gather the file's compiler flags, once, before anything reads them: those
   * of the model it extends, then its own `##!` lines. See
   * `src/doc/compiler-flags.md`.
   */
  private gatherCompilerFlags(
    that: MalloyTranslation,
    parse: MalloyParseInfo,
    extendingModel: ModelDef | undefined,
    stepTimer: Timer
  ): void {
    if (that.compilerFlags !== undefined) {
      return;
    }
    const timer = new Timer('parse_compiler_flags');
    that.compilerFlagSrc.push(...(extendingModel?.compilerFlagSrc ?? []));
    // Restricted text's own flags are never applied; `ModelAnnotation`
    // reports each one.
    if (!that.root.restrictedMode) {
      const own = {notes: documentModelNotes(parse)};
      for (const err of annotationToTag(own, '!').log) {
        that.root.logger.log(err);
      }
      that.compilerFlagSrc.push(
        ...collectAnnotations(own, '!').map(note => note.text)
      );
    }
    that.compilerFlags = parseAnnotation(that.compilerFlagSrc).tag;
    that.root.logger.setFileFlags(that.sourceURL, that.compilerFlags);
    stepTimer.contribute([timer.stop()]);
  }

  /**
   * A file acknowledges an experimental dialect with
   * `##! experimental.dialect.NAME` wherever it names a connection on that
   * dialect. Every connection name in this file is already resolved to a
   * dialect by the time the AST exists, and the file's compiler flags are
   * known only now, so this is the first moment the check can run. The
   * other place a file takes on a dialect is `import`, checked by
   * `ImportStatement`.
   */
  private checkExperimentalDialects(that: MalloyTranslation): void {
    const connections = this.importStep.parseReferences?.connectionDialects;
    if (!connections) {
      return;
    }
    for (const [connName, need] of connections) {
      const dialect = that.root.connectionDialectZone.get(connName);
      if (dialect !== undefined) {
        that.checkExperimentalDialect(dialect, {
          url: that.sourceURL,
          range: need.firstReference,
        });
      }
    }
  }

  step(that: MalloyTranslation, extendingModel?: ModelDef): ASTResponse {
    const stepTimer = new Timer('ast_step');
    if (this.response) {
      return this.response;
    }

    const mustResolve = that.root.resolveImports();
    stepTimer.incorporate(mustResolve?.timingInfo);
    if (isNeedResponse(mustResolve)) {
      return mustResolve;
    }
    const parseResponse = that.parseStep.response;
    // Errors in this URL or anything it imports will show up here ..
    if (that.root.logger.hasErrors()) {
      this.response = that.fatalResponse();
      return this.response;
    }

    const parse = parseResponse?.parse;
    if (!parse) {
      throw new Error(
        'TRANSLATOR INTERNAL ERROR: Translator parse response had no errors, but also no parser'
      );
    }
    stepTimer.incorporate(parseResponse.timingInfo);
    this.gatherCompilerFlags(that, parse, extendingModel, stepTimer);
    const secondPass = new MalloyToAST(
      parse,
      that.root.logger,
      that.getCompilerFlags()
    );
    const {ast: newAST, timingInfo} = secondPass.run();
    stepTimer.contribute([timingInfo]);
    this.checkExperimentalDialects(that);

    if (newAST.elementType === 'unimplemented') {
      newAST.logError(
        'untranslated-parse-node',
        'INTERNAL COMPILER ERROR: Untranslated parse node'
      );
    }

    if (!this.walked) {
      // The DocumentStatement.needs method has largely replaced the need to walk
      // the AST once it has been translated, this one check remains, though
      // it should probably never be hit
      for (const walkedTo of newAST.walk()) {
        if (walkedTo instanceof ast.Unimplemented) {
          walkedTo.logError(
            'untranslated-parse-node',
            'INTERNAL COMPILER ERROR: Untranslated parse node'
          );
        }
      }
      this.walked = true;
    }

    if (that.root.logger.hasErrors()) {
      this.response = that.fatalResponse();
      return this.response;
    }

    for (const imported of that.importedTranslators()) {
      if (that.root.pretranslatedModel(imported.sourceURL)) {
        continue;
      }
      const importNeeds = imported.astStep.step(imported);
      if (isNeedResponse(importNeeds)) {
        return importNeeds;
      }
    }

    newAST.setTranslator(that);
    this.response = {
      ...that.problemResponse(), // these problems will by definition all be warnings
      ast: newAST,
      final: true,
    };
    return {...this.response, timingInfo: stepTimer.stop()};
  }
}

class MetadataStep implements TranslationStep {
  response?: MetadataResponse;
  constructor(readonly parseStep: ParseStep) {}

  step(that: MalloyTranslation): MetadataResponse {
    if (!this.response) {
      const tryParse = this.parseStep.step(that);
      if (!tryParse.parse) {
        return tryParse;
      } else {
        // Wrap the parse tree walker in a try block -- if the parse is bad, this walk
        // could result in unexpected errors due to the parse tree not looking as expected.
        // We still want to attempt to walk the tree, to preserve document symbols even
        // when there's a bad parse, but we also want to be safe about it.
        let symbols;
        try {
          symbols = walkForDocumentSymbols(
            that,
            tryParse.parse.tokenStream,
            tryParse.parse.root
          );
        } catch {
          // Do nothing, symbols already `undefined`
        }
        this.response = {
          symbols,
          final: true,
        };
      }
    }
    return this.response;
  }
}

class CompletionsStep implements TranslationStep {
  constructor(readonly parseStep: ParseStep) {}

  step(
    that: MalloyTranslation,
    position?: {line: number; character: number}
  ): CompletionsResponse {
    const tryParse = this.parseStep.step(that);
    if (!tryParse.parse) {
      return tryParse;
    } else {
      let completions: DocumentCompletion[] = [];
      if (position !== undefined) {
        try {
          completions = walkForDocumentCompletions(
            tryParse.parse.tokenStream,
            tryParse.parse.root,
            position
          );
        } catch {
          /* Do nothing */
        }
      }
      return {
        ...tryParse,
        completions,
      };
    }
  }
}

class HelpContextStep implements TranslationStep {
  constructor(readonly parseStep: ParseStep) {}

  step(
    that: MalloyTranslation,
    position?: {line: number; character: number}
  ): HelpContextResponse {
    const tryParse = this.parseStep.step(that);
    if (!tryParse.parse) {
      return tryParse;
    } else {
      let helpContext: DocumentHelpContext | undefined;
      if (position !== undefined) {
        try {
          helpContext = walkForDocumentHelpContext(
            tryParse.parse.root,
            position
          );
        } catch {
          /* Do nothing */
        }
      }
      return {
        ...tryParse,
        helpContext,
      };
    }
  }
}

class TablePathInfoStep implements TranslationStep {
  response?: TablePathResponse;
  constructor(readonly parseStep: ParseStep) {}

  step(that: MalloyTranslation): TablePathResponse {
    if (!this.response) {
      const tryParse = this.parseStep.step(that);
      if (!tryParse.parse) {
        return tryParse;
      } else {
        const tablePath = walkForTablePath(
          that,
          tryParse.parse.tokenStream,
          tryParse.parse
        );
        this.response = {
          pathInfo: tablePath,
        };
      }
    }
    return this.response;
  }
}

class TranslateStep implements TranslationStep {
  response?: TranslateResponse;
  constructor(readonly astStep: ASTStep) {}

  step(that: MalloyTranslation, extendingModel?: ModelDef): TranslateResponse {
    const stepTimer = new Timer('translate_step');
    if (this.response) {
      return this.response;
    }

    const pretranslate = that.root.pretranslatedModel(that.sourceURL);
    if (pretranslate !== undefined) {
      that.modelDef = pretranslate;
      return {
        modelDef: pretranslate,
        final: true,
        fromSources: that.getDependencies(),
        modelWasModified: false,
      };
    }

    const astResponse = this.astStep.step(that, extendingModel);
    stepTimer.incorporate(astResponse.timingInfo);
    if (isNeedResponse(astResponse)) {
      return astResponse;
    }
    if (!astResponse.ast) {
      this.response = astResponse;
      return this.response;
    }

    if (that.grammarRule === 'malloyDocument') {
      if (astResponse.ast instanceof ast.Document) {
        const doc = astResponse.ast;
        doc.initModelDef(extendingModel);
        const translateModelTimer = new Timer('compile_malloy');
        const docCompile = doc.compile();
        const translateTiming = translateModelTimer.stop();
        stepTimer.contribute([translateTiming]);
        if (docCompile.needs) {
          return {
            ...docCompile.needs,
            timingInfo: stepTimer.stop(),
          };
        } else {
          that.modelDef = docCompile.modelDef;
          that.modelWasModified = docCompile.modelWasModified;
        }
      } else {
        that.root.logError(
          'parsed-non-malloy-document',
          {url: that.sourceURL},
          {at: that.defaultLocation()}
        );
      }
    }

    if (that.root.logger.hasErrors()) {
      this.response = {
        fromSources: that.getDependencies(),
        ...that.fatalResponse(),
      };
    } else {
      this.response = {
        modelDef: {
          ...that.modelDef,
          dependencies: that.getDependencyTree(),
          references: that.references.toArray(),
          imports: [...that.imports],
        },
        fromSources: that.getDependencies(),
        modelWasModified: that.modelWasModified,
        ...that.problemResponse(),
        final: true,
      };
    }
    return {...this.response, timingInfo: stepTimer.stop()};
  }
}

export abstract class MalloyTranslation {
  abstract root: MalloyTranslator;
  sqlSources: SQLSourceDef[] = [];
  modelDef: ModelDef;
  modelWasModified = false;
  imports: ImportLocation[] = [];
  compilerFlagSrc: string[] = [];
  /** `compilerFlagSrc` parsed, once the AST step has gathered it. */
  compilerFlags?: Tag;

  getCompilerFlags(): Tag {
    if (this.compilerFlags === undefined) {
      throw new Error(
        `Compiler flags of ${this.sourceURL} read before they were gathered (likely a compiler bug)`
      );
    }
    return this.compilerFlags;
  }

  readonly parseStep: ParseStep;
  readonly importsAndTablesStep: ImportsAndTablesStep;
  readonly astStep: ASTStep;
  readonly metadataStep: MetadataStep;
  readonly completionsStep: CompletionsStep;
  readonly helpContextStep: HelpContextStep;
  readonly tablePathInfoStep: TablePathInfoStep;
  readonly translateStep: TranslateStep;

  readonly references: ReferenceList;

  constructor(
    readonly sourceURL: string,
    readonly importBaseURL: string | null = null,
    public grammarRule = 'malloyDocument'
  ) {
    this.modelDef = mkModelDef(sourceURL, mkModelID(sourceURL));
    /**
     * This is sort of the makefile for the translation, all the steps
     * and the dependencies of the steps are declared here. Then when
     * a translator method is called which needs the result of a step,
     * it asks the step what it needs to complete, and all the right
     * things will happen automatically.
     */
    this.parseStep = new ParseStep();
    this.metadataStep = new MetadataStep(this.parseStep);
    this.completionsStep = new CompletionsStep(this.parseStep);
    this.helpContextStep = new HelpContextStep(this.parseStep);
    this.importsAndTablesStep = new ImportsAndTablesStep(this.parseStep);
    this.astStep = new ASTStep(this.importsAndTablesStep);
    this.tablePathInfoStep = new TablePathInfoStep(this.parseStep);
    this.translateStep = new TranslateStep(this.astStep);
    this.references = new ReferenceList(sourceURL);
  }

  _urlIsFullPath: boolean | undefined = undefined;
  get urlIsFullPath(): boolean {
    if (this._urlIsFullPath === undefined) {
      try {
        const _checkFull = new URL(this.sourceURL);
        this._urlIsFullPath = true;
      } catch (e) {
        const msg = e instanceof Error ? e.message : '';
        this._urlIsFullPath = false;
        this.root.logError(
          'failed-to-compute-absolute-import-url',
          `Could not compute full path URL: ${msg}`
        );
      }
    }
    return this._urlIsFullPath;
  }

  /**
   * The translators for the URLs this one imports. A URL has one translator
   * per translation, held on the root and shared by every importer.
   */
  importedTranslators(): MalloyTranslation[] {
    const translators: MalloyTranslation[] = [];
    for (const url of new Set(this.imports.map(i => i.importURL))) {
      const translator = this.root.urlTranslators.get(url);
      if (translator) {
        translators.push(translator);
      }
    }
    return translators;
  }

  getDependencies(): string[] {
    const dependencies = this.getDependencyTree();
    return [this.sourceURL, ...dependencyURLs(dependencies)];
  }

  getDependencyTree(): DependencyTree {
    const pretranslated = this.root.pretranslatedModel(this.sourceURL);
    if (pretranslated !== undefined) {
      return pretranslated.dependencies;
    }
    const dependencies: DependencyTree = {};
    for (const imported of this.importedTranslators()) {
      dependencies[imported.sourceURL] = imported.getDependencyTree();
    }
    return dependencies;
  }

  addReference(reference: DocumentReference): void {
    this.references.add(reference);
  }

  referenceAt(position: DocumentPosition): DocumentReference | undefined {
    return this.references.find(position);
  }

  /**
   * This returns a *final* response containing all problems, for when there are
   * errors and the translation needs to stop and report errors. When doing so,
   * it also reports warnings.
   */
  fatalResponse(): FatalResponse {
    return {
      final: true,
      ...this.problemResponse(),
    };
  }

  /**
   * The problem log can grow as progressively deeper questions are asked.
   * When returning "problems so far", make a snapshot.
   */
  problemResponse(): ProblemResponse {
    return {problems: this.problems()};
  }

  problems(): LogMessage[] {
    return [...this.root.logger.getLog()];
  }

  getLineMap(url: string): string[] | undefined {
    if (url === this.sourceURL) {
      return this.parseStep.sourceInfo?.lines;
    }
    return this.root.urlTranslators.get(url)?.parseStep.sourceInfo?.lines;
  }

  codeAtLocation(location: DocumentLocation) {
    const lines = this.getLineMap(location.url) || [];
    if (location.range.start.line === location.range.end.line) {
      return lines[location.range.start.line].slice(
        location.range.start.character,
        location.range.end.character
      );
    }
    let result = '';
    result += lines[location.range.start.line].slice(
      location.range.start.character
    );
    for (
      let lineNumber = location.range.start.line + 1;
      lineNumber < location.range.end.line;
      lineNumber++
    ) {
      result += lines[lineNumber];
    }
    result += lines[location.range.end.line].slice(
      0,
      location.range.end.character
    );
    return result;
  }

  prettyErrors(): string {
    let lovely = '';
    let inFile = '';
    for (const entry of this.root.logger.getLog()) {
      let cooked = entry.message;
      let errorURL = this.sourceURL;
      if (entry.at) {
        errorURL = entry.at.url;
        const lineNo = entry.at.range.start.line;
        const charFrom = entry.at.range.start.character;
        const lines = this.getLineMap(entry.at.url);
        if (lines) {
          const errorLine = lines[lineNo];
          cooked = `line ${lineNo + 1}: ${entry.message}\n  | ${errorLine}`;
          if (charFrom > 0) {
            cooked = cooked + `\n  | ${' '.repeat(charFrom)}^`;
          }
        } else {
          cooked = `line ${lineNo + 1}: char ${charFrom}: ${entry.message}`;
        }
      }
      if (inFile !== errorURL) {
        cooked = `FILE: ${errorURL}\n` + cooked;
        inFile = errorURL;
      }
      if (lovely !== '') {
        lovely = `${lovely}\n${cooked}`;
      } else {
        lovely = cooked;
      }
    }
    return lovely;
  }

  importNeeds(importURL: string): ModelDataRequest {
    const url = decodeURI(new URL(importURL, this.sourceURL).toString());
    const ret = this.root.urlTranslators.get(url)?.translate();
    if (ret?.compileSQL) {
      return {
        compileSQL: ret.compileSQL,
      };
    }
  }

  importModelDef(importURL: string): ModelDef | undefined {
    const url = decodeURI(new URL(importURL, this.sourceURL).toString());
    const imported = this.root.urlTranslators.get(url);
    if (imported) {
      const result = imported.translate();
      return result.modelDef;
    }
    return undefined;
  }

  private finalAnswer?: TranslateResponse;
  translate(extendingModel?: ModelDef): TranslateResponse {
    if (this.finalAnswer) {
      return this.finalAnswer;
    }
    const attempt = this.translateStep.step(this, extendingModel);
    if (attempt.final) {
      this.finalAnswer = attempt;
    }
    return attempt;
  }

  importAt(position: DocumentPosition): ImportLocation | undefined {
    // Here we assume that imports DO NOT overlap. And then we do a linear
    // search to find the one we're looking for.
    for (let index = 0; index < this.imports.length; index++) {
      const imp = this.imports[index];
      if (locationContainsPosition(imp.location, position)) {
        return imp;
      }
    }
    return undefined;
  }

  metadata(): MetadataResponse {
    return this.metadataStep.step(this);
  }

  tablePathInfo(): TablePathResponse {
    return this.tablePathInfoStep.step(this);
  }

  completions(position: {
    line: number;
    character: number;
  }): CompletionsResponse {
    return this.completionsStep.step(this, position);
  }

  helpContext(position: {
    line: number;
    character: number;
  }): HelpContextResponse {
    return this.helpContextStep.step(this, position);
  }

  defaultLocation(): DocumentLocation {
    return {
      url: this.sourceURL,
      range: {
        start: {line: 0, character: 0},
        end: {line: 0, character: 0},
      },
    };
  }

  rangeFromContext(pcx: ParserRuleContext): DocumentRange {
    return rangeFromContext(this.parseStep.sourceInfo, pcx);
  }

  /*
   Experimental dialect support, not confident this is how this should work.

   To prevent cascading errors, each translator will only warn once about use of an experimental dialect.

   To enable tests to run without having to enabled experimental dialects, there is a hook here for
   the owner of a Translator object to decide if we check the experimental flag.

   Not sure where the logic for this needs to go, this is just my first guess
   */

  private dialectAlreadyChecked: Record<string, boolean> = {};
  firstReferenceToDialect(dialect: string): boolean {
    if (this.dialectAlreadyChecked[dialect]) {
      return false;
    }
    this.dialectAlreadyChecked[dialect] = true;
    return true;
  }

  experimentalDialectEnabled(dialect: string): boolean {
    const experimental = this.getCompilerFlags().tag('experimental');
    return (
      experimental !== undefined &&
      (experimental.bare() || experimental.has('dialect', dialect))
    );
  }

  /**
   * Log, once per dialect per file, that this file uses an experimental
   * dialect without acknowledging it.
   */
  checkExperimentalDialect(dialect: string, at: DocumentLocation): void {
    if (
      this.firstReferenceToDialect(dialect) &&
      getDialect(dialect).isExperimental() &&
      !this.experimentalDialectEnabled(dialect)
    ) {
      this.root.logError('experimental-dialect-not-enabled', {dialect}, {at});
    }
  }
}

export class MalloyImportTranslator extends MalloyTranslation {
  constructor(
    url: string,
    readonly root: MalloyTranslator
  ) {
    super(url);
  }
}

/**
 * The main interface to Malloy translation. It has a call pattern
 * similar to a server. Once a translator is instantiated
 * you can request translations repeatedly. Responses to that request
 * will either be "NeedResponse" or "TranslateResponse" objects. The
 * correct pattern is to call "translation" in a loop, calling
 * "update" in response to each "NeedResponse" until a "TranslateResponse"
 * is returned. If you get a response with "final:true", there is
 * no need to call again, the translation is finished or error'd.
 */
export class MalloyTranslator extends MalloyTranslation {
  schemaZone = new Zone<SourceDef>();
  importZone = new Zone<ImportedCode>();
  /** One translator per URL for the whole translation, this one's included. */
  urlTranslators = new Map<string, MalloyTranslation>();
  private importsResolved = false;
  sqlQueryZone = new Zone<SQLSourceDef>();
  connectionDialectZone = new Zone<string>();
  logger: BaseMessageLogger;
  readonly root: MalloyTranslator;
  constructor(
    rootURL: string,
    importURL: string | null = null,
    preload: ParseUpdate | null = null,
    private readonly eventStream: EventStream | null = null,
    readonly restrictedMode: boolean = false,
    public virtualMap?: VirtualMap
  ) {
    super(rootURL, importURL);
    this.root = this;
    this.urlTranslators.set(rootURL, this);
    this.logger = new BaseMessageLogger(eventStream);
    if (preload) {
      this.update(preload);
    }
  }

  update(dd: ParseUpdate): void {
    this.schemaZone.updateFrom(dd.tables, dd.errors?.tables);
    const imported: ZoneData<ImportedCode> = {};
    for (const [url, text] of Object.entries(dd.urls ?? {})) {
      imported[url] = {kind: 'text', text};
    }
    for (const [url, modelDef] of Object.entries(dd.translations ?? {})) {
      // One of another IR version is translated again, from its text.
      if (modelDef.irVersion === IR_VERSION) {
        imported[url] = {kind: 'model', modelDef};
      }
    }
    this.importZone.updateFrom(imported, dd.errors?.urls);
    this.sqlQueryZone.updateFrom(dd.compileSQL, dd.errors?.compileSQL);
    this.connectionDialectZone.updateFrom(
      dd.connectionDialects,
      dd.errors?.connectionDialects
    );
  }

  addURLTranslator(url: string): void {
    if (!this.urlTranslators.has(url)) {
      this.urlTranslators.set(url, this.newURLTranslator(url));
    }
  }

  protected newURLTranslator(url: string): MalloyTranslation {
    return new MalloyImportTranslator(url, this);
  }

  pretranslatedModel(url: string): ModelDef | undefined {
    const imported = this.importZone.get(url);
    return imported?.kind === 'model' ? imported.modelDef : undefined;
  }

  /**
   * Every imported URL this translation translated, as opposed to received already
   * translated, with the model to cache for it.
   */
  newlyTranslatedDependencies(): {url: string; modelDef: ModelDef}[] {
    const newModels: {url: string; modelDef: ModelDef}[] = [];
    for (const [url, translator] of this.urlTranslators) {
      if (translator === this || this.pretranslatedModel(url) !== undefined) {
        continue;
      }
      const result = translator.translate();
      if (result.modelDef) {
        newModels.push({
          url,
          modelDef: {
            ...result.modelDef,
            references: translator.references.toArray(),
            imports: [...translator.imports],
          },
        });
      }
    }
    return newModels;
  }

  /**
   * Parse this URL and every URL it imports, directly or not, asking the
   * host for whatever they need. URLs join `urlTranslators` as their
   * importers are parsed, and the loop reaches them in turn. Once nothing is
   * missing, the import graph is complete and is checked for loops.
   */
  resolveImports(): DataRequestResponse | ParseResponse {
    if (this.importsResolved) {
      return {};
    }
    const own = this.importsAndTablesStep.step(this);
    if (isNeedResponse(own) || this.logger.hasErrors()) {
      return own;
    }
    for (const translator of this.urlTranslators.values()) {
      if (
        translator === this ||
        this.pretranslatedModel(translator.sourceURL)
      ) {
        continue;
      }
      // After an error, keep parsing whatever has arrived, so every URL's
      // errors are reported, but ask the host for nothing more.
      const needs = translator.importsAndTablesStep.step(translator);
      if (isNeedResponse(needs) && !this.logger.hasErrors()) {
        return needs;
      }
    }
    if (this.logger.hasErrors()) {
      return own;
    }
    this.logCircularImport();
    this.importsResolved = true;
    return own;
  }

  private logCircularImport(): void {
    const done = new Set<MalloyTranslation>();
    const chain: MalloyTranslation[] = [];
    const visit = (translator: MalloyTranslation): boolean => {
      if (done.has(translator)) {
        return false;
      }
      const loopStart = chain.indexOf(translator);
      if (loopStart >= 0) {
        const importer = chain[chain.length - 1];
        const at = importer.imports.find(
          i => i.importURL === translator.sourceURL
        )?.location;
        this.logError(
          'circular-import',
          {loop: [...chain.slice(loopStart), translator].map(t => t.sourceURL)},
          {at}
        );
        return true;
      }
      chain.push(translator);
      for (const imported of translator.importedTranslators()) {
        if (visit(imported)) {
          return true;
        }
      }
      chain.pop();
      done.add(translator);
      return false;
    };
    visit(this);
  }

  private lockZonesIfRestricted(): void {
    if (!this.restrictedMode) return;
    this.schemaZone.lock();
    this.importZone.lock();
    this.sqlQueryZone.lock();
    this.connectionDialectZone.lock();
  }

  translate(extendingModel?: ModelDef): TranslateResponse {
    this.lockZonesIfRestricted();
    if (extendingModel && extendingModel.irVersion !== IR_VERSION) {
      this.logError('extended-model-ir-version', {
        irVersion: extendingModel.irVersion,
      });
      return this.fatalResponse();
    }
    return super.translate(extendingModel);
  }

  logError<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: Omit<LogMessageOptions, 'severity'>
  ): T {
    this.logger.log(
      makeLogMessage(code, parameters, {severity: 'error', ...options})
    );
    return code;
  }
}

interface ErrorData {
  tables: Record<string, string>;
  urls: Record<string, string>;
  compileSQL: Record<string, string>;
  translations: Record<string, string>;
  connectionDialects: Record<string, string>;
}

export interface URLData {
  urls: ZoneData<string>;
}
export interface ModelData {
  translations: ZoneData<ModelDef>;
}
export interface SchemaData {
  tables: ZoneData<SourceDef>;
}
export interface SQLSources {
  compileSQL: ZoneData<SQLSourceDef>;
}
export interface ConnectionDialects {
  connectionDialects: ZoneData<string>;
}
export interface UpdateData
  extends URLData, SchemaData, SQLSources, ModelData, ConnectionDialects {
  errors: Partial<ErrorData>;
}
export type ParseUpdate = Partial<UpdateData>;
