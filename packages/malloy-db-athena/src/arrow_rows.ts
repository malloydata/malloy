/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

import type {QueryRecord} from '@malloydata/malloy';
import type {Data, Field, Table, Vector} from 'apache-arrow';
import {DataType, TimeUnit, makeVector} from 'apache-arrow';

/**
 * Athena's DuckDB engine answers GetQueryResultStream with an Arrow IPC
 * stream, one field per result column, each field's metadata naming its
 * DuckDB type in `ATHENA:type` at every depth. A row here takes the shape
 * DuckDB's own Node client gives Malloy (`getRowObjectsJson`), so the shared
 * row reader sees the same values from either connection:
 *
 * - BIGINT, UBIGINT, HUGEINT, DECIMAL: the exact digits, as text
 * - smaller integers: a number; DOUBLE and FLOAT a number, or `NaN`,
 *   `Infinity`, `-Infinity` as text
 * - DATE `2024-01-02`; TIMESTAMP `2024-01-02 03:04:05.5` (a fraction only
 *   when there is one); TIMESTAMP WITH TIME ZONE the same, in UTC, with `+00`
 * - STRUCT an object, LIST and ARRAY an array, MAP an array of {key, value}
 * - BOOLEAN a boolean, which Athena sends as `arrow.bool8` (an Int8)
 */
export function tableToRows(table: Table): QueryRecord[] {
  const columns = table.schema.fields.map((field, c) => ({
    name: field.name,
    vector: table.getChildAt(c) as Vector,
    read: reader(field),
  }));
  const rows: QueryRecord[] = [];
  for (let i = 0; i < table.numRows; i++) {
    const row: QueryRecord = {};
    for (const column of columns) {
      row[column.name] = column.read(column.vector, i) as QueryRecord[string];
    }
    rows.push(row);
  }
  return rows;
}

type Read = (vector: Vector, i: number) => unknown;

function athenaType(field: Field): string {
  return field.metadata.get('ATHENA:type') ?? '';
}

// The chunk of `vector` holding row `i`, and the row's index in it. A chunk's
// value buffers start at its first row, so `values[k]` is row `k` of it.
function locate(vector: Vector, i: number): [Data, number] {
  let k = i;
  for (const data of vector.data) {
    if (k < data.length) {
      return [data, k];
    }
    k -= data.length;
  }
  throw new RangeError(
    `row ${i} is past the end of a ${vector.length} row column`
  );
}

function reader(field: Field): Read {
  const type = field.type;
  const nullable =
    (read: Read): Read =>
    (vector, i) =>
      vector.isValid(i) ? read(vector, i) : null;

  switch (athenaType(field)) {
    case 'BOOLEAN':
      return nullable((v, i) => Boolean(v.get(i)));
    case 'UUID':
      return nullable((v, i) => uuidText(v.get(i) as Uint8Array));
    case 'HUGEINT':
      return nullable((v, i) =>
        int128(v.get(i) as Uint8Array, true).toString()
      );
    case 'UHUGEINT':
      return nullable((v, i) =>
        int128(v.get(i) as Uint8Array, false).toString()
      );
  }

  if (DataType.isStruct(type)) {
    const children = type.children.map(child => ({
      name: child.name,
      read: reader(child),
    }));
    return nullable((v, i) => {
      const record: Record<string, unknown> = {};
      children.forEach((child, c) => {
        record[child.name] = child.read(v.getChildAt(c) as Vector, i);
      });
      return record;
    });
  }
  if (DataType.isList(type) || DataType.isFixedSizeList(type)) {
    const readElement = reader(type.children[0]);
    return nullable((v, i) => {
      const elements = v.get(i) as Vector;
      const out: unknown[] = [];
      for (let j = 0; j < elements.length; j++) {
        out.push(readElement(elements, j));
      }
      return out;
    });
  }
  if (DataType.isMap(type)) {
    const entry = type.children[0];
    const readKey = reader(entry.type.children[0]);
    const readValue = reader(entry.type.children[1]);
    return nullable((v, i) => {
      const [data, k] = locate(v, i);
      const entries = makeVector(data.children[0]);
      const keys = entries.getChildAt(0) as Vector;
      const values = entries.getChildAt(1) as Vector;
      const out: {key: unknown; value: unknown}[] = [];
      for (let j = data.valueOffsets[k]; j < data.valueOffsets[k + 1]; j++) {
        out.push({key: readKey(keys, j), value: readValue(values, j)});
      }
      return out;
    });
  }
  if (DataType.isBool(type)) {
    return nullable((v, i) => Boolean(v.get(i)));
  }
  if (DataType.isInt(type)) {
    return type.bitWidth === 64
      ? nullable((v, i) => String(v.get(i)))
      : nullable((v, i) => Number(v.get(i)));
  }
  if (DataType.isFloat(type)) {
    return nullable((v, i) => {
      const n = Number(v.get(i));
      return Number.isFinite(n) ? n : String(n);
    });
  }
  if (DataType.isDecimal(type)) {
    const scale = type.scale;
    return nullable((v, i) => {
      const words = v.get(i) as unknown as Uint32Array;
      return decimalText(words, scale);
    });
  }
  if (DataType.isDate(type)) {
    // Date32 counts days, Date64 milliseconds; get() returns milliseconds.
    return nullable((v, i) => dateText(Number(v.get(i))));
  }
  if (DataType.isTimestamp(type)) {
    const perSecond = UNITS_PER_SECOND[type.unit];
    const suffix = type.timezone ? '+00' : '';
    return nullable((v, i) => {
      const [data, k] = locate(v, i);
      return timestampText(BigInt(data.values[k]), perSecond) + suffix;
    });
  }
  if (DataType.isTime(type)) {
    const perSecond = UNITS_PER_SECOND[type.unit];
    return nullable((v, i) => {
      const [data, k] = locate(v, i);
      return timeText(BigInt(data.values[k]), perSecond);
    });
  }
  if (DataType.isBinary(type) || DataType.isFixedSizeBinary(type)) {
    return nullable((v, i) => blobText(v.get(i) as Uint8Array));
  }
  if (DataType.isInterval(type)) {
    return nullable((v, i) => intervalValue(v.get(i)));
  }
  // VARCHAR (JSON included, as DuckDB's client gives it), ENUM (a dictionary
  // whose get() returns the text), and anything else Arrow decodes itself.
  return nullable((v, i) => {
    const value = v.get(i);
    return typeof value === 'bigint' ? String(value) : value;
  });
}

const UNITS_PER_SECOND: Record<TimeUnit, bigint> = {
  [TimeUnit.SECOND]: BigInt(1),
  [TimeUnit.MILLISECOND]: BigInt(1000),
  [TimeUnit.MICROSECOND]: BigInt(1000000),
  [TimeUnit.NANOSECOND]: BigInt(1000000000),
};

const pad = (n: number, width = 2) => String(n).padStart(width, '0');

function dateText(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

// The fraction DuckDB prints: as many digits as the unit has, trailing zeros
// dropped, nothing at all for a whole second.
function fractionText(units: bigint, perSecond: bigint): string {
  if (units === BigInt(0)) {
    return '';
  }
  const digits = perSecond.toString().length - 1;
  return '.' + units.toString().padStart(digits, '0').replace(/0+$/, '');
}

function timestampText(value: bigint, perSecond: bigint): string {
  let seconds = value / perSecond;
  let units = value % perSecond;
  if (units < BigInt(0)) {
    units += perSecond;
    seconds -= BigInt(1);
  }
  const d = new Date(Number(seconds) * 1000);
  return (
    `${dateText(d.getTime())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}` +
    fractionText(units, perSecond)
  );
}

function timeText(value: bigint, perSecond: bigint): string {
  const seconds = Number(value / perSecond);
  return (
    `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}` +
    fractionText(value % perSecond, perSecond)
  );
}

// A 128-bit little-endian two's complement integer.
function int128(bytes: Uint8Array, signed: boolean): bigint {
  let n = BigInt(0);
  for (let b = bytes.length - 1; b >= 0; b--) {
    n = (n << BigInt(8)) | BigInt(bytes[b]);
  }
  if (signed && bytes[bytes.length - 1] & 0x80) {
    n -= BigInt(1) << BigInt(bytes.length * 8);
  }
  return n;
}

function decimalText(words: Uint32Array, scale: number): string {
  const bytes = new Uint8Array(
    words.buffer,
    words.byteOffset,
    words.byteLength
  );
  const n = int128(bytes, true);
  const digits = (n < BigInt(0) ? -n : n).toString().padStart(scale + 1, '0');
  const sign = n < BigInt(0) ? '-' : '';
  return scale === 0
    ? sign + digits
    : `${sign}${digits.slice(0, -scale)}.${digits.slice(-scale)}`;
}

function uuidText(bytes: Uint8Array): string {
  const hex = Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// DuckDB's BLOB text: printable ASCII as itself, every other byte as \xHH.
function blobText(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out +=
      b >= 0x20 && b < 0x7f && b !== 0x5c
        ? String.fromCharCode(b)
        : `\\x${b.toString(16).toUpperCase().padStart(2, '0')}`;
  }
  return out;
}

// Arrow's MONTH_DAY_NANO interval reads back as four int32 words: months,
// days, then nanoseconds as a little-endian int64.
function intervalValue(value: unknown): unknown {
  if (value instanceof Int32Array && value.length === 4) {
    const nanos = (BigInt(value[3]) << BigInt(32)) | BigInt(value[2] >>> 0);
    return {
      months: value[0],
      days: value[1],
      micros: String(nanos / BigInt(1000)),
    };
  }
  return value;
}
