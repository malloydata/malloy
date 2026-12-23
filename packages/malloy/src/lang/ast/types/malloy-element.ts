/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {getDialect} from '../../../dialect';
import type {
  AnnotationsDef,
  DocumentLocation,
  DocumentReference,
  Given,
  GivenID,
  GivenUsage,
  ModelDef,
  ModelAnnotationEntry,
  ModelID,
  NamedModelObject,
  PersistableSourceDef,
  Query,
  SourceID,
  SourceRegistryValue,
} from '../../../model/malloy_types';
import {activeName, isSourceDef} from '../../../model/malloy_types';
import {givenUsageOfRelation} from '../../../model/sql_compiled';
import {mkModelDef, mkModelID} from '../../../model/utils';
import {Tag, parseAnnotation} from '@malloydata/malloy-tag';
import type {
  LogMessageOptions,
  MessageLogger,
  MessageParameterType,
  MessageCode,
} from '../../parse-log';
import {makeLogMessage, suppresses} from '../../parse-log';
import type {MalloyTranslation} from '../../parse-malloy';
import type {ModelDataRequest} from '../../translate-response';
import {errorFor} from '../ast-utils';
import {collectAnnotations} from '../../../api/foundation/annotation';
import {DialectNameSpace} from './dialect-name-space';
import type {DocumentCompileResult} from './document-compile-result';
import type {ExprValue} from './expr-value';
import {GlobalNameSpace} from './global-name-space';
import type {ModelEntry} from './model-entry';
import type {NameSpace} from './name-space';
import type {Noteable} from './noteable';
import {extendOwnAnnotation, isNoteable} from './noteable';

export abstract class MalloyElement {
  abstract elementType: string;
  codeLocation?: DocumentLocation;
  children: ElementChildren = {};
  parent: MalloyElement | null = null;

  /**
   * @param kids All children passed to the constructor are not optional
   */
  constructor(kids?: ElementChildren) {
    if (kids) {
      this.has(kids);
    }
  }

  /**
   * Record all elements as children of this element, and mark this
   * element as their parent.
   * @param kids Some of these might be undefined, in which case they are ignored
   */
  has(kids: Record<string, ChildBody | undefined>): void {
    for (const kidName in kids) {
      const kidValue = kids[kidName];
      if (kidValue !== undefined) {
        this.children[kidName] = kidValue;
        if (kidValue instanceof MalloyElement) {
          kidValue.parent = this;
        } else {
          for (const oneKid of kidValue) {
            oneKid.parent = this;
          }
        }
      }
    }
  }

  get location(): DocumentLocation {
    if (this.codeLocation) {
      return this.codeLocation;
    }
    if (this.parent) {
      return this.parent.location;
    }
    return {
      url: this.sourceURL,
      range: {
        start: {line: 0, character: 0},
        end: {line: 0, character: 0},
      },
    };
  }

  set location(loc: DocumentLocation | undefined) {
    this.codeLocation = loc;
  }

  get code() {
    return this.translator()?.codeAtLocation(this.location) ?? '';
  }

  protected document(): Document | undefined {
    if (this instanceof Document) {
      return this;
    }
    return this.parent?.document();
  }

  protected namespace(): NameSpace | undefined {
    if (this instanceof Document) {
      return this;
    } else if (this.parent) {
      return this.parent.namespace();
    }
    throw new Error('INTERNAL ERROR: Translation without document scope');
  }

  getDialectNamespace(dialectName: string): NameSpace | undefined {
    return this.document()?.getDialectNamespace(dialectName);
  }

  modelEntry(reference: string | ModelEntryReference): ModelEntry | undefined {
    const key =
      reference instanceof ModelEntryReference ? reference.name : reference;
    const result = this.namespace()?.getEntry(key);
    if (reference instanceof ModelEntryReference) {
      if (result?.entry.type === 'query') {
        this.addReference({
          type: 'queryReference',
          text: key,
          definition: {
            type: result.entry.type,
            annotations: result.entry.annotations,
            location: result.entry.location,
          },
          location: reference.location,
        });
      } else if (result && isSourceDef(result.entry)) {
        this.addReference({
          type: 'exploreReference',
          text: key,
          definition: {
            type: result.entry.type,
            annotations: result.entry.annotations,
            location: result.entry.location,
          },
          location: reference.location,
        });
      }
    }
    return result;
  }

  private xlate?: MalloyTranslation;

  /**
   * @returns The eldest of them all
   */
  kupuna(): MalloyElement {
    return this.parent?.kupuna() || this;
  }

  translator(): MalloyTranslation | undefined {
    if (this.xlate) {
      return this.xlate;
    }
    if (this.parent) {
      return this.parent.translator();
    }
    return undefined;
  }

  isRestricted(): boolean {
    return this.translator()?.root.restrictedMode ?? false;
  }

  setTranslator(x: MalloyTranslation): void {
    this.xlate = x;
  }

  addReference(reference: DocumentReference): void {
    this.translator()?.addReference(reference);
  }

  private get sourceURL() {
    const trans = this.translator();
    return trans?.sourceURL || '(missing)';
  }

  /**
   * The {@link ModelID} of the document this element is being compiled in — the
   * key under which this model's `##` annotations and import/extend edges are
   * recorded in `ModelDef.modelAnnotations`.
   */
  get modelID(): ModelID {
    return mkModelID(this.translator()?.sourceURL);
  }

  private readonly logged = new Set<string>();
  private log<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: LogMessageOptions
  ): T {
    const log = makeLogMessage(code, parameters, {
      at: this.location,
      ...options,
    });
    if (suppresses(log, () => this.objectCompilerFlags())) {
      return code;
    }
    if (this.codeLocation) {
      /*
       * If this element has a location, then don't report the same
       * error message at the same location more than once
       */
      if (this.logged.has(log.message)) {
        return code;
      }
      this.logged.add(log.message);
    }
    this.logger.log(log);
    return code;
  }

  /**
   * The object flags in force here: the route `!` notes written on this
   * element and on every element enclosing it, outermost first, never
   * through `inherits`. See `src/doc/compiler-flags.md`.
   */
  private objectCompilerFlags(): Tag {
    return parseAnnotation(this.objectFlagSrc()).tag;
  }

  private objectFlagSrc(): string[] {
    const outer = this.parent?.objectFlagSrc() ?? [];
    if (!isNoteable(this) || this.ownAnnotation === undefined) {
      return outer;
    }
    const {blockNotes, notes} = this.ownAnnotation;
    const own = collectAnnotations({blockNotes, notes}, '!');
    return [...outer, ...own.map(note => note.text)];
  }

  logError<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: Omit<LogMessageOptions, 'severity'>
  ): T {
    return this.log(code, parameters, {severity: 'error', ...options});
  }

  logWarning<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: Omit<LogMessageOptions, 'severity'>
  ): T {
    return this.log(code, parameters, {severity: 'warn', ...options});
  }

  loggedErrorExpr<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: LogMessageOptions
  ): ExprValue {
    return errorFor(this.logError(code, parameters, options));
  }

  get logger(): MessageLogger {
    const logger = this.translator()?.root.logger;
    if (logger === undefined) {
      throw new Error('Attempted to access logger without a translator');
    }
    return logger;
  }

  /**
   * Mostly for debugging / testing. A string-y version of this object which
   * is used to ask "are these two AST segments equal". Formatted so that
   * errors would be human readable.
   * @param indent only used for recursion
   */
  toString(): string {
    return this.stringify('', 0);
  }

  private stringify(prefix: string, indent: number): string {
    const left = ' '.repeat(indent);
    let asString = `${left}${prefix}<${this.elementType}>${this.varInfo()}`;
    for (const kidLabel of Object.keys(this.children)) {
      const kiddle = this.children[kidLabel];
      if (kiddle instanceof MalloyElement) {
        asString += '\n' + kiddle.stringify(`${kidLabel}: `, indent + 2);
      } else {
        asString += `\n${left}  ${kidLabel}: [`;
        if (kiddle.length > 0) {
          asString +=
            '\n' +
            kiddle.map(k => k.stringify('', indent + 4)).join('\n') +
            `\n${left}  `;
        }
        asString += ']';
      }
    }
    return asString;
  }

  *allChildren(): Generator<MalloyElement> {
    for (const kidLabel of Object.keys(this.children)) {
      const kiddle = this.children[kidLabel];
      if (kiddle instanceof MalloyElement) {
        yield kiddle;
      } else {
        yield* kiddle;
      }
    }
  }

  /** Iterative: a recursive generator's `yield*` chain costs size × depth. */
  *walk(): Generator<MalloyElement> {
    const stack = [this.allChildren()];
    while (stack.length > 0) {
      const child = stack[stack.length - 1].next();
      if (child.done) {
        stack.pop();
      } else {
        yield child.value;
        stack.push(child.value.allChildren());
      }
    }
  }

  protected varInfo(): string {
    let extra = '';
    for (const [key, value] of Object.entries(this)) {
      if (key !== 'elementType') {
        if (typeof value === 'boolean') {
          extra += value ? ` ${key}` : ` !${key}`;
        } else if (typeof value === 'string' || typeof value === 'number') {
          extra += ` ${key}=${value}`;
        }
      }
    }
    return extra;
  }

  protected internalError(msg: string): Error {
    return new Error(`INTERNAL ERROR IN TRANSLATION: ${msg}`);
  }

  needs(doc: Document): ModelDataRequest | undefined {
    for (const child of this.allChildren()) {
      const childNeeds = child.needs(doc);
      if (childNeeds) return childNeeds;
    }
  }

  inExperiment(experimentId: string, silent = false) {
    const experimental = this.translator()
      ?.getCompilerFlags()
      .tag('experimental');
    const enabled =
      experimental && (experimental.bare() || experimental.has(experimentId));
    if (enabled) {
      return true;
    }
    if (!silent) {
      this.logError('experiment-not-enabled', {experimentId});
    }
    return false;
  }
}

export class Unimplemented extends MalloyElement {
  elementType = 'unimplemented';
  reported = false;
}

type ChildBody = MalloyElement | MalloyElement[];
type ElementChildren = Record<string, ChildBody>;

export class ModelEntryReference extends MalloyElement {
  elementType = 'modelEntryReference';

  constructor(readonly name: string) {
    super();
  }

  get refString(): string {
    return this.name;
  }

  toString(): string {
    return this.refString;
  }

  getNamed(): NamedModelObject | undefined {
    return this.modelEntry(this)?.entry;
  }
}

export interface DocStatement extends MalloyElement {
  execute(doc: Document): void;
}

export class ExperimentalExperiment
  extends MalloyElement
  implements DocStatement
{
  elementType = 'experimentalExperiment';
  constructor(readonly id: string) {
    super();
  }

  execute(_doc: Document) {
    this.inExperiment(this.id);
  }
}

export function isDocStatement(e: MalloyElement): e is DocStatement {
  return (e as DocStatement).execute !== undefined;
}

export function isDocStatementOrDocStatementList(
  el: MalloyElement
): el is DocStatement | DocStatementList {
  return el instanceof DocStatementList || isDocStatement(el);
}

export abstract class ListOf<ET extends MalloyElement> extends MalloyElement {
  constructor(protected elements: ET[]) {
    super();
    this.newContents();
  }

  protected newContents(): void {
    this.has({listOf: this.elements});
  }

  get list(): ET[] {
    return this.elements;
  }

  empty(): boolean {
    return this.elements.length === 0;
  }

  notEmpty(): boolean {
    return this.elements.length > 0;
  }

  push(...el: ET[]): ET[] {
    this.elements.push(...el);
    this.newContents();
    return this.elements;
  }

  needs(doc: Document): ModelDataRequest | undefined {
    for (const element of this.elements) {
      const elementNeeds = element.needs(doc);
      if (elementNeeds) return elementNeeds;
    }
  }
}

export class DocStatementList
  extends ListOf<DocStatement | DocStatementList>
  implements Noteable
{
  elementType = 'topLevelStatements';
  execCursor = 0;
  readonly isNoteableObj = true;
  ownAnnotation?: AnnotationsDef;
  noteCursor = 0;
  executeList(doc: Document): ModelDataRequest {
    while (this.execCursor < this.elements.length) {
      const el = this.elements[this.execCursor];
      if (this.noteCursor === this.execCursor) {
        // We only want to set the note on each element once,
        // but we might execute a element multiple times
        if (this.ownAnnotation && isNoteable(el)) {
          extendOwnAnnotation(el, this.ownAnnotation);
        }
        this.noteCursor += 1;
      }
      // For DocStatementLists, we want to incrementally execute
      // the list, returning needs only when individual statements
      // report needs, not when the whole list has needs (because
      // the needs of one statement in a list may depend on those
      // of another statement earlier in the list). For regular
      // DocStatements, we first check their needs and return them
      // if there are any; otherwise we execute the statement.
      if (el instanceof DocStatementList) {
        const needs = el.executeList(doc);
        if (needs) return needs;
      } else {
        const needs = el.needs(doc);
        if (needs) return needs;
        el.execute(doc);
      }
      this.execCursor += 1;
    }
    return undefined;
  }
}

/**
 * The Document class is a little weird because we might need to bounce back
 * to the requestor, which might be on the other side of a wire, to get
 * back some schema information. The intended translation of a Document
 * is to call initModelDef(), and then to call modelDataRequest() until it
 * returns undefined. At any time you can call modelDef to get the model
 * as it exists so far, but the translation is not complete until
 * modelDataRequest() returns undefined;
 *
 * TODO probably modelRequest should be the method and you call it
 * until it returns a model with no additional data needed ...
 * that can be tomorrow
 */

function unsatisfiedGivenMessage(
  label: string,
  decl: Given | undefined,
  id: GivenID
): string {
  // We always have the GivenID; we may or may not have the declaration
  // (we should — every given referenced should have been copied into
  // documentGivens at import time — but defend against it being absent).
  const surface = decl?.name ?? id;
  const where = decl?.location?.url
    ? ` (declared in ${decl.location.url})`
    : '';
  return (
    `${label} references given \`${surface}\`${where}, ` +
    'which is not surfaced in this model and has no default. ' +
    `Either import it (e.g. \`import { ${surface} } from "..."\`) ` +
    'or supply a default at the declaration site.'
  );
}

export class Document extends MalloyElement implements NameSpace {
  elementType = 'document';
  globalNameSpace: NameSpace = new GlobalNameSpace();
  documentModel = new Map<string, ModelEntry>();
  documentSrcRegistry: Record<SourceID, SourceRegistryValue> = {};
  documentGivens = new Map<GivenID, Given>();
  /** Every persistent source an `import` brought within reach of this model's
   *  builder, with the import that did so. Checked at end of compile: the
   *  model has to be able to supply every given their SQL reads. */
  importedPersistSources = new Map<
    SourceID,
    {source: PersistableSourceDef; at: DocumentLocation}
  >();
  /** {@link ModelAnnotationEntry} of every imported/extended model in the
   *  closure, keyed by ModelID, accumulated as imports/extends are processed;
   *  copied into the result `modelAnnotations` in {@link modelDef}, which then
   *  adds this model's own self-entry. */
  documentModelAnnotations: Record<ModelID, ModelAnnotationEntry> = {};
  /** This model's **direct** import/extend predecessors, in fold order — the
   *  extend-base prepended as `import₀` (added first by {@link initModelDef}),
   *  then each `import`ed model's id appended. Becomes the self-entry's
   *  `inheritsFrom` in {@link modelDef}. */
  documentInheritsFrom: ModelID[] = [];
  // When an `export { … }` statement appears, the document switches from
  // "everything declared here is exported" to "only names in this set are
  // exported." Undefined means no export statement has been seen.
  explicitExports: Set<string> | undefined;
  queryList: Query[] = [];
  statements: DocStatementList;
  didInitModel = false;
  modelWasModified = false;
  annotations: AnnotationsDef = {};
  experiments = new Tag({});

  constructor(statements: (DocStatement | DocStatementList)[]) {
    super();
    this.statements = new DocStatementList(statements);
    this.has({statements: statements});
  }

  /**
   * Merge another model's `##` annotation closure into this document and record
   * it as a **direct** import/extend predecessor (its id appended to
   * {@link documentInheritsFrom}). Shared by `import` and the extend-base init
   * (`ImportStatement` and {@link initModelDef}) — they differ only in
   * namespace/export copying, never in the annotation fold. First-writer wins
   * on a closure-id collision (the diamond's shared model keeps one entry).
   */
  contributeModelAnnotations(other: ModelDef): void {
    for (const [id, entry] of Object.entries(other.modelAnnotations)) {
      if (!(id in this.documentModelAnnotations)) {
        this.documentModelAnnotations[id] = entry;
      }
    }
    this.documentInheritsFrom.push(other.modelID);
  }

  initModelDef(extendingModelDef: ModelDef | undefined): void {
    if (this.didInitModel) {
      return;
    }
    this.documentModel = new Map<string, ModelEntry>();
    this.documentSrcRegistry = {};
    this.documentGivens = new Map<GivenID, Given>();
    this.explicitExports = undefined;
    this.queryList = [];
    if (extendingModelDef) {
      // Extend-base is an implicit `import₀`: the base is this model's first
      // direct predecessor (registered before any `import` runs), and its whole
      // annotation closure comes along so anything the base imported stays
      // resolvable. The base's own `##` rides the `inheritsFrom` edge, not a
      // linear `inherits` chain.
      this.contributeModelAnnotations(extendingModelDef);
      for (const [nm, orig] of Object.entries(extendingModelDef.contents)) {
        const entry = {...orig};
        if (
          isSourceDef(entry) ||
          entry.type === 'query' ||
          entry.type === 'function' ||
          entry.type === 'userType' ||
          entry.type === 'given'
        ) {
          const exported = extendingModelDef.exports.includes(nm);
          this.setEntry(nm, {entry, exported});
        }
      }
      if (extendingModelDef.givens) {
        for (const [id, given] of Object.entries(extendingModelDef.givens)) {
          this.documentGivens.set(id, given);
        }
      }
    }
    this.didInitModel = true;
  }

  compile(): DocumentCompileResult {
    const needs = this.statements.executeList(this);
    const modelDef = this.modelDef();
    if (needs === undefined) {
      this.checkGivenAliasCollisions();
      this.checkQueryGivenSatisfiability();
      this.checkPersistSourceGivenSatisfiability();
    }
    const ret: DocumentCompileResult = {
      modelDef: {
        ...modelDef,
        queryList: this.queryList,
      },
      needs,
      modelWasModified: this.modelWasModified,
    };
    return ret;
  }

  private checkGivenAliasCollisions(): void {
    const byId = new Map<GivenID, string[]>();
    for (const [name, m] of this.documentModel) {
      if (m.entry.type !== 'given') continue;
      const list = byId.get(m.entry.id);
      if (list) {
        list.push(name);
      } else {
        byId.set(m.entry.id, [name]);
      }
    }
    for (const [id, names] of byId) {
      if (names.length < 2) continue;
      const decl = this.documentGivens.get(id);
      const sourceName = decl?.name ?? names[0];
      const where = decl?.location?.url
        ? ` (declared in ${decl.location.url})`
        : '';
      const sorted = [...names].sort();
      this.logError(
        'given-alias-collision',
        `Given \`${sourceName}\`${where} is surfaced under multiple names ` +
          `[${sorted.join(', ')}] in this model. ` +
          'Surfacing the same given under two names is ambiguous at supply ' +
          'time. To expose it under a second name, declare a local given ' +
          `with a default-chain reference: \`given: NEW_NAME :: T is $${sourceName}\`.`
      );
    }
  }

  /**
   * The givens in `usage` this model can neither supply nor default: not
   * surfaced in the namespace and declared without a default. The set checked
   * is each id plus its precomputed default-chain closure (`Given.givenUsage`),
   * which is already transitive, so there is no recursion here.
   */
  private unsatisfiedGivens(usage: GivenUsage): GivenID[] {
    const namespaceGivens = new Set<GivenID>();
    for (const m of this.documentModel.values()) {
      if (m.entry.type === 'given') namespaceGivens.add(m.entry.id);
    }
    const allIds = new Set<GivenID>();
    for (const g of usage) {
      allIds.add(g.id);
      const decl = this.documentGivens.get(g.id);
      for (const t of decl?.givenUsage ?? []) allIds.add(t.id);
    }
    const unsatisfied: GivenID[] = [];
    for (const id of allIds) {
      if (namespaceGivens.has(id)) continue;
      if (this.documentGivens.get(id)?.default !== undefined) continue;
      unsatisfied.push(id);
    }
    return unsatisfied;
  }

  private checkQueryGivenSatisfiability(): void {
    // Always runs at end-of-compile, not gated on imports — a notebook cell
    // that calls `extendModel` with a prior modelDef inherits that model's
    // queries and givens, and a query inherited from cell N can become
    // unsatisfiable in cell N+1 if the satisfying given is removed (or
    // never re-supplied). Cheap when there's nothing to check.
    const checkOne = (q: Query, label: string): void => {
      for (const id of this.unsatisfiedGivens(q.givenUsage ?? [])) {
        this.logError(
          'unsatisfied-given-in-query',
          unsatisfiedGivenMessage(label, this.documentGivens.get(id), id),
          {at: q.location}
        );
      }
    };
    // Named queries in the namespace (locally defined OR imported).
    for (const [name, m] of this.documentModel) {
      if (m.entry.type === 'query') checkOne(m.entry, `Query '${name}'`);
    }
    // `run:` statements.
    for (const q of this.queryList) {
      checkOne(q, 'run: statement');
    }
  }

  /**
   * A persisted source is built from whatever model a builder is handed, so a
   * model that imports one has to be able to supply every given its SQL reads;
   * an import that cannot is a source no build or query here could ever use.
   * Checked at end of compile rather than at the import, since the given may
   * be imported by a later statement. A locally declared source cannot fail
   * this: `$NAME` only resolves to a given in scope.
   */
  private checkPersistSourceGivenSatisfiability(): void {
    // One import routinely reaches several sources that share a table — a
    // persisted source and its extensions — so each given is reported once
    // per import, against the first source that reads it.
    const reported = new Map<DocumentLocation, Set<GivenID>>();
    for (const {source, at} of this.importedPersistSources.values()) {
      const seen = reported.get(at) ?? new Set<GivenID>();
      reported.set(at, seen);
      for (const id of this.unsatisfiedGivens(givenUsageOfRelation(source))) {
        if (seen.has(id)) continue;
        seen.add(id);
        this.logError(
          'unsatisfied-given-in-persist-source',
          unsatisfiedGivenMessage(
            `Imported persisted source \`${activeName(source)}\``,
            this.documentGivens.get(id),
            id
          ),
          {at}
        );
      }
    }
  }

  hasAnnotation(): boolean {
    return (
      (this.annotations.notes && this.annotations.notes.length > 0) ||
      this.annotations.inherits !== undefined
    );
  }

  currentModelAnnotation(): AnnotationsDef | undefined {
    if (this.hasAnnotation()) {
      return {...this.annotations};
    }
  }

  modelDef(): ModelDef {
    const def = mkModelDef('', this.modelID);
    def.modelAnnotations = {...this.documentModelAnnotations};
    // Always record the self-entry — even with no own `##`, its `inheritsFrom`
    // carries this model's import/extend edges, which the fold needs.
    def.modelAnnotations[def.modelID] = {
      ownNotes: this.currentModelAnnotation() ?? {},
      inheritsFrom: [...this.documentInheritsFrom],
    };
    const explicit = this.explicitExports;
    const isExported = (name: string, modelEntry: ModelEntry): boolean =>
      explicit ? explicit.has(name) : modelEntry.exported === true;
    for (const [name, modelEntry] of this.documentModel) {
      const entryDef = modelEntry.entry;
      if (
        isSourceDef(entryDef) ||
        entryDef.type === 'query' ||
        entryDef.type === 'userType'
      ) {
        if (isExported(name, modelEntry)) {
          def.exports.push(name);
        }
        def.contents[name] = {...entryDef};
      } else if (entryDef.type === 'given') {
        if (isExported(name, modelEntry)) {
          def.exports.push(name);
        }
        def.contents[name] = {...entryDef};
      }
    }
    // Copy the accumulated sourceRegistry
    def.sourceRegistry = {...this.documentSrcRegistry};
    const compilerFlagSrc = this.translator()?.compilerFlagSrc;
    if (compilerFlagSrc !== undefined && compilerFlagSrc.length > 0) {
      def.compilerFlagSrc = [...compilerFlagSrc];
    }
    if (this.documentGivens.size > 0) {
      def.givens = {};
      for (const [id, given] of this.documentGivens) {
        def.givens[id] = given;
      }
    }
    return def;
  }

  getEntry(str: string): ModelEntry | undefined {
    return this.globalNameSpace.getEntry(str) ?? this.documentModel.get(str);
  }

  setEntry(str: string, ent: ModelEntry): void {
    // TODO this error message is going to be in the wrong place everywhere...
    if (this.globalNameSpace.getEntry(str) !== undefined) {
      this.logError(
        'name-conflict-with-global',
        `Cannot redefine '${str}', which is in global namespace`
      );
    }
    // Track if the model was modified after initialization
    if (this.didInitModel) {
      this.modelWasModified = true;
    }

    this.documentModel.set(str, ent);

    // Maintain the source-id table so sourceID/referenceID values resolve to
    // their SourceDef. Every named source is registered by its sourceID.
    if (isSourceDef(ent.entry) && ent.entry.sourceID) {
      this.documentSrcRegistry[ent.entry.sourceID] = {
        entry: {
          type: 'source_registry_reference',
          name: str,
        },
      };
    }
  }

  private readonly dialectNameSpaces = new Map<string, NameSpace>();
  getDialectNamespace(dialectName: string): NameSpace | undefined {
    if (this.dialectNameSpaces.has(dialectName)) {
      return this.dialectNameSpaces.get(dialectName);
    }
    const dialect = getDialect(dialectName);
    const ns = new DialectNameSpace(dialect);
    this.dialectNameSpaces.set(dialectName, ns);
    return ns;
  }
}

/**
 * A node made during translation has no parent, and a node without one
 * cannot log. This places `made` in the tree under `owner`.
 */
export function inTree<T extends MalloyElement>(
  made: T,
  owner: MalloyElement | null
): T {
  made.parent = owner;
  return made;
}
