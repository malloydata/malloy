/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {
  InfoConnection as LegacyInfoConnection,
  Connection as LegacyConnection,
} from '../connection';
import {validateCanonicalTablePath} from '../connection/validate_table_path';
import type {Result} from './foundation';
import type {Expr} from '../model';
import {type QueryData, type QueryRecord, type QueryValue} from '../model';
import {convertFieldInfos} from '../to_stable';
import type {Connection, InfoConnection} from './connection';
import type * as Malloy from '@malloydata/malloy-interfaces';
import type {LogMessage} from '../lang';
import {
  rowDataToNumber,
  rowDataToSerializedBigint,
  rowDataToDate,
} from './row_data_utils';

export function wrapLegacyInfoConnection(
  connection: LegacyInfoConnection
): InfoConnection {
  return {
    get dialectName() {
      return connection.dialectName;
    },
    async fetchSchemaForSQLQuery(sql: string) {
      const result = await connection.fetchSchemaForSQLStruct(
        {connection: connection.name, selectStr: sql},
        {}
      );
      const table = result.structDef;
      if (table === undefined) {
        throw new Error(result.error);
      }

      return {
        fields: convertFieldInfos(table, table.fields),
      };
    },
    async fetchSchemaForTable(tableName: string) {
      const invalid = validateCanonicalTablePath(
        connection.dialectName,
        tableName
      );
      if (invalid !== undefined) throw new Error(invalid);
      const key = `${connection.name}:${tableName}`;
      const result = await connection.fetchSchemaForTables(
        {[key]: tableName},
        {}
      );
      const table = result.schemas[key];
      if (table === undefined) {
        throw new Error(result.errors[key]);
      }

      return {
        fields: convertFieldInfos(table, table.fields),
      };
    },
  };
}

export function wrapLegacyConnection(connection: LegacyConnection): Connection {
  return {
    ...wrapLegacyInfoConnection(connection),
    runSQL: async (sql: string, schema: Malloy.Schema) => {
      const result = await connection.runSQL(sql);
      return mapData(result.rows, schema);
    },
  };
}

function formatFieldPath(fieldPath: readonly (string | number)[]): string {
  return fieldPath
    .map((segment, index) => {
      if (typeof segment === 'number') return `[${segment}]`;
      if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(segment)) {
        return index === 0 ? segment : `.${segment}`;
      }
      return `[${JSON.stringify(segment)}]`;
    })
    .join('');
}

/** A database result value could not be converted to its declared type. */
export class ResultValueConversionError extends Error {
  readonly code = 'result-value-conversion';

  constructor(
    /** Field names and zero-based array indices within a result row. */
    readonly fieldPath: readonly (string | number)[],
    readonly declaredType: Malloy.AtomicType,
    readonly cause: unknown
  ) {
    const typeName = declaredType.kind.replace(/_type$/, '');
    super(
      `Cannot convert result value at ${formatFieldPath(fieldPath)} to ${typeName}`
    );
    this.name = 'ResultValueConversionError';
  }
}

export function mapData(data: QueryData, schema: Malloy.Schema): Malloy.Data {
  function mapValue(
    value: QueryValue,
    type: Malloy.AtomicType,
    fieldPath: readonly (string | number)[]
  ): Malloy.Cell {
    if (value === null) {
      return {kind: 'null_cell'};
    }
    if (type.kind === 'array_type') {
      if (!Array.isArray(value)) {
        throw new ResultValueConversionError(
          fieldPath,
          type,
          new Error('Expected an array')
        );
      }
      return {
        kind: 'array_cell',
        array_value: value.map((item, index) =>
          mapValue(item, type.element_type, [...fieldPath, index])
        ),
      };
    }
    if (type.kind === 'record_type') {
      if (
        typeof value !== 'object' ||
        Array.isArray(value) ||
        value instanceof Date ||
        ArrayBuffer.isView(value)
      ) {
        throw new ResultValueConversionError(
          fieldPath,
          type,
          new Error('Expected a record')
        );
      }
      return mapRow(
        value,
        type.fields.map(f => ({kind: 'dimension', ...f})),
        fieldPath
      );
    }

    try {
      switch (type.kind) {
        case 'date_type':
          return {
            kind: 'date_cell',
            date_value: rowDataToDate(value).toISOString(),
          };
        case 'timestamp_type':
        case 'timestamptz_type':
          return {
            kind: 'timestamp_cell',
            timestamp_value: rowDataToDate(value).toISOString(),
          };
        case 'boolean_type':
          if (typeof value === 'number' || typeof value === 'bigint') {
            return {kind: 'boolean_cell', boolean_value: value !== 0};
          }
          if (typeof value === 'string') {
            // MySQL with bigNumberStrings returns "0" or "1"
            return {
              kind: 'boolean_cell',
              boolean_value: value !== '0' && value !== '',
            };
          }
          if (typeof value !== 'boolean') {
            throw new Error(`Invalid boolean ${value}`);
          }
          return {kind: 'boolean_cell', boolean_value: value};
        case 'number_type': {
          const {subtype} = type;
          const stringValue =
            subtype === 'bigint' ? rowDataToSerializedBigint(value) : undefined;
          return {
            kind: 'number_cell',
            number_value: rowDataToNumber(value),
            subtype,
            string_value: stringValue,
          };
        }
        case 'string_type':
          if (typeof value !== 'string') {
            throw new Error(`Invalid string ${value}`);
          }
          return {kind: 'string_cell', string_value: value};
        case 'json_type':
          return {kind: 'json_cell', json_value: JSON.stringify(value)};
        case 'sql_native_type':
          return {
            kind: 'sql_native_cell',
            sql_native_value: JSON.stringify(value),
          };
      }
    } catch (cause: unknown) {
      throw new ResultValueConversionError(fieldPath, type, cause);
    }
    throw new Error(`Invalid type in result ${JSON.stringify(type)}`);
  }
  function mapRow(
    row: QueryRecord,
    fields: Malloy.FieldInfo[],
    fieldPath: readonly (string | number)[]
  ): Malloy.Cell {
    const cells: Malloy.Cell[] = [];
    for (const field of fields) {
      if (field.kind !== 'dimension') {
        throw new Error(
          'Invalid result -- expected all fields to be dimensions'
        );
      }
      cells.push(
        mapValue(row[field.name], field.type, [...fieldPath, field.name])
      );
    }
    return {
      kind: 'record_cell',
      record_value: cells,
    };
  }
  return {
    kind: 'array_cell',
    array_value: data.map(row => mapRow(row, schema.fields, [])),
  };
}

export function wrapResult(result: Result): Malloy.Result {
  const structs = result._queryResult.structs;
  const struct = structs[structs.length - 1];
  const schema = {fields: convertFieldInfos(struct, struct.fields)};
  return result.toStableResult(mapData(result.data.rawData, schema));
}

export function nodeToLiteralValue(
  expr?: Expr | null
): Malloy.LiteralValue | undefined {
  switch (expr?.node) {
    case 'numberLiteral':
      return {
        kind: 'number_literal',
        number_value: Number.parseFloat(expr.literal),
      };
    case 'null':
      return {kind: 'null_literal'};
    case 'stringLiteral':
      return {kind: 'string_literal', string_value: expr.literal};
    case 'filterLiteral':
      return {
        kind: 'filter_expression_literal',
        filter_expression_value: expr.filterSrc,
        // TODO type?
      };
    case 'true':
      return {kind: 'boolean_literal', boolean_value: true};
    case 'false':
      return {kind: 'boolean_literal', boolean_value: false};
    case 'dateLiteral':
      return {
        kind: 'date_literal',
        date_value: expr.literal,
        granularity: expr.typeDef.timeframe,
      };
    case 'timestampLiteral':
    case 'timestamptzLiteral':
      return {
        kind: 'timestamp_literal',
        timestamp_value: expr.literal,
        timezone: expr.timezone,
        granularity: expr.typeDef.timeframe,
      };
    default:
      return undefined;
  }
}

export const DEFAULT_LOG_RANGE: Malloy.DocumentRange = {
  start: {
    line: 0,
    character: 0,
  },
  end: {
    line: 0,
    character: 0,
  },
};

export function mapLogs(
  logs: LogMessage[],
  defaultURL: string
): Malloy.LogMessage[] {
  return logs.map(log => ({
    severity: log.severity,
    message: log.message,
    range: log.at?.range ?? DEFAULT_LOG_RANGE,
    url: log.at?.url ?? defaultURL,
  }));
}
