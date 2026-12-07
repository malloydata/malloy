/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import {valueAs} from '../types/forms';
import type {
  Argument,
  InvokedStructRef,
  Parameter,
  SourceDef,
} from '../../../model/malloy_types';
import {
  isBasicAtomicType,
  isSourceDef,
  mkSafeRecord,
  paramHasValue,
  safeRecordGet,
} from '../../../model/malloy_types';

import {Source} from './source';
import {ErrorFactory} from '../error-factory';
import {castTo} from '../time-utils';
import {ModelEntryReference} from '../types/malloy-element';
import type {Argument as HasArgument} from '../parameters/argument';
import type {
  LogMessageOptions,
  MessageCode,
  MessageParameterType,
} from '../../parse-log';
import {ExprIdReference} from '../expressions/expr-id-reference';
import {ParameterSpace} from '../field-space/parameter-space';
import type {HasParameter} from '../parameters/has-parameter';
import {checkFilterExpression} from '../types/expression-def';
import {exprMap} from '../../../model/utils';

export class NamedSource extends Source {
  elementType = 'namedSource';

  constructor(
    readonly ref: ModelEntryReference | string,
    readonly sourceArguments: Record<string, Argument> | undefined,
    readonly args: HasArgument[] | undefined
  ) {
    super();
    if (args) {
      this.has({args});
    }
    if (ref instanceof ModelEntryReference) {
      this.has({ref: ref});
    }
  }

  get refName(): string {
    return this.ref instanceof ModelEntryReference ? this.ref.name : this.ref;
  }

  structRef(parameterSpace: ParameterSpace | undefined): InvokedStructRef {
    const modelEnt = this.modelEntry(this.ref);
    // If we are not exporting the referenced structdef, don't use the reference
    if (modelEnt && !modelEnt.exported) {
      return {
        structRef: this.getSourceDef(parameterSpace),
      };
    }
    return {
      structRef: this.refName,
      sourceArguments: this.evaluateArgumentsForRef(parameterSpace),
    };
  }

  refLogError<T extends MessageCode>(
    code: T,
    parameters: MessageParameterType<T>,
    options?: Omit<LogMessageOptions, 'severity'>
  ) {
    if (typeof this.ref === 'string') {
      this.logError(code, parameters, options);
    } else {
      this.ref.logError(code, parameters, options);
    }
  }

  modelStruct(): SourceDef | undefined {
    const modelEnt = this.modelEntry(this.ref);
    const entry = modelEnt?.entry;
    if (!entry) {
      this.refLogError(
        'source-not-found',
        `Undefined source '${this.refName}'`
      );
      return;
    }
    if (entry.type === 'query') {
      // I don't understand under what circumstance this code would be
      // executed, what Malloy you would write to generate this error,
      // but the error exists so I am leaving it for now.
      //
      // Someone with time and courage should either remove this error
      // because it isn't possible, or go ahead and make a source out
      // of a query, which is a thing you can do, although when you
      // do that it currently doesn't go through this path, so I don't
      // know how you would test that change.
      this.logError(
        'invalid-source-from-query',
        `Cannot construct a source from query '${this.refName}'`
      );
      return;
    } else if (entry.type === 'function') {
      this.logError(
        'invalid-source-from-function',
        `Cannot construct a source from a function '${this.refName}'`
      );
      return;
    } else if (entry.type === 'connection') {
      this.logError(
        'invalid-source-from-connection',
        `Cannot construct a source from a connection '${this.refName}'`
      );
      return;
    } else if (entry.type === 'userType') {
      this.logError(
        'invalid-source-from-user-type',
        `Cannot construct a source from a user type '${this.refName}'`
      );
      return;
    } else if (entry.type === 'given') {
      this.logError(
        'invalid-source-from-given',
        `Cannot construct a source from given '${this.refName}'`
      );
      return;
    } else {
      if (isSourceDef(entry)) {
        // This struct is created as an unmodified reference to `entry`. Mark it
        // with entry's own identity; the modification path (DynamicSpace) clears
        // this so only true references carry a referenceID.
        return {...entry, referenceID: entry.sourceID};
      }
    }
    // I think this is now a never
    this.logError(
      'invalid-source-source',
      'Cannot construct a source from a never type'
    );
  }

  private evaluateArgumentsForRef(
    parameterSpace: ParameterSpace | undefined
  ): Record<string, Parameter> {
    const base = this.modelStruct();
    if (base === undefined) {
      return {};
    }

    return this.evaluateArguments(parameterSpace, base.parameters, []);
  }

  private evaluateArguments(
    parameterSpace: ParameterSpace | undefined,
    parametersIn: Record<string, Parameter> | undefined,
    parametersOut: HasParameter[] | undefined
  ): Record<string, Parameter> {
    const outArguments = Object.assign(
      mkSafeRecord<Argument>(),
      this.sourceArguments
    );
    const passedNames = new Set();
    for (const argument of this.args ?? []) {
      const id =
        argument.id ??
        (argument.value instanceof ExprIdReference
          ? argument.value.fieldReference
          : undefined);
      if (id === undefined) {
        argument.value.logError(
          'unnamed-source-argument',
          'Parameterized source arguments must be named with `parameter_name is`'
        );
        continue;
      }
      const name = id.outputName;
      if (passedNames.has(name)) {
        argument.logError(
          'duplicate-source-argument',
          `Cannot pass argument for \`${name}\` more than once`
        );
        continue;
      }
      passedNames.add(name);
      const parameter = parametersIn
        ? safeRecordGet(parametersIn, name)
        : undefined;
      if (!parameter) {
        id.logError(
          'source-parameter-not-found',
          `\`${this.refName}\` has no declared parameter named \`${id.refString}\``
        );
      } else {
        const paramSpace =
          parameterSpace ?? new ParameterSpace(parametersOut ?? []);
        const pVal = valueAs(
          argument.value.getForms(paramSpace),
          parameter.type
        );
        let value = pVal.value;
        if (
          pVal.type === 'filter expression' &&
          parameter.type === 'filter expression' &&
          parameter.filterType
        ) {
          if (value.node === 'parameter') {
            const filterType = pVal['filterType'] ?? 'missing-filter-type';
            if (parameter.filterType !== filterType) {
              argument.value.logError(
                'filter-expression-type',
                `Parameter types filter<${parameter.filterType}> and filter<${filterType}> do not match`
              );
            }
          } else {
            checkFilterExpression(argument.value, parameter.filterType, value);
          }
        }
        // NOTE: isBasicAtomicType guard here excludes compound types from auto-casting.
        // Revisit if parameters can ever have compound types.
        if (pVal.type !== parameter.type && isBasicAtomicType(parameter.type)) {
          value = castTo({type: parameter.type}, pVal.value, pVal.type, true);
        }
        outArguments[name] = {
          ...parameter,
          value,
        };
      }
    }

    for (const paramName in parametersIn) {
      if (!(paramName in outArguments)) {
        if (!paramHasValue(parametersIn[paramName])) {
          this.refLogError(
            'missing-source-argument',
            `Argument not provided for required parameter \`${paramName}\``
          );
        }
      }
    }

    return outArguments;
  }

  getSourceDef(parameterSpace: ParameterSpace | undefined): SourceDef {
    return this.withParameters(parameterSpace, []);
  }

  withParameters(
    parameterSpace: ParameterSpace | undefined,
    pList: HasParameter[] | undefined
  ): SourceDef {
    /*
      Can't really generate the callback list until after all the
      things before me are translated, and that kinda screws up
      the translation process, so that might be a better place
      to start the next step, because how that gets done might
      make any code I write which ignores the translation problem
      kind of meaningless.

      Maybe the output of a translation is something which describes
      all the missing data, and then there is a "link" step where you
      can do other translations and link them into a partial translation
      which might result in a full translation.
    */

    const base = this.modelStruct();
    if (!base) {
      const notFound = ErrorFactory.structDef;
      const err = `${this.refName}-undefined`;
      notFound.name = notFound.name + err;
      notFound.dialect = notFound.dialect + err;
      return notFound;
    }

    const outParameters = mkSafeRecord<Parameter>();
    for (const parameter of pList ?? []) {
      const compiled = parameter.parameter();
      outParameters[compiled.name] = compiled;
    }

    const outArguments = this.evaluateArguments(
      parameterSpace,
      base.parameters,
      pList
    );
    for (const paramName in base.parameters) {
      if (
        !(paramName in outArguments) &&
        paramHasValue(safeRecordGet(base.parameters, paramName)!)
      ) {
        outArguments[paramName] = {
          ...safeRecordGet(base.parameters, paramName)!,
        };
      }
    }

    // Keep the arguments the base itself bound. A value that reads one of
    // the base's parameters now reads the argument passed for it here.
    const baseParamValues = {...outArguments};
    for (const argName in base.arguments) {
      if (argName in outArguments) {
        continue;
      }
      const argument = safeRecordGet(base.arguments, argName)!;
      outArguments[argName] = {
        ...argument,
        value:
          argument.value === null
            ? null
            : exprMap(argument.value, frag => {
                if (frag.node === 'parameter') {
                  const bound = safeRecordGet(baseParamValues, frag.path[0]);
                  if (bound?.value) {
                    return bound.value;
                  }
                }
                return frag;
              }),
      };
    }

    const ret = {...base, parameters: outParameters, arguments: outArguments};
    return ret;
  }
}
