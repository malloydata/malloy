/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

/* eslint-disable no-console */

/*
 * Load the malloytest tables into Athena from the parquet files. Each file is
 * uploaded to S3, and Athena's DuckDB engine copies it into a Glue table with
 * `CREATE TABLE ... AS SELECT * FROM read_parquet(...)`, so the table holds
 * what DuckDB reads from the parquet, nested types included. See README.md.
 *
 *   ATHENA_REGION, ATHENA_WORKGROUP, ATHENA_PROFILE   as the tests read them
 *   ATHENA_TEST_DATA_LOCATION   s3://bucket/prefix/ for the uploads and the
 *                               tables' data
 */

import {readFile} from 'fs/promises';
import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import {AthenaConnection} from '../../packages/malloy-db-athena';
import {openDuckDB, parquetPath, parquetTables} from '../data/parquet_loader';

const DATABASE = 'malloytest';

async function emptyPrefix(
  s3: S3Client,
  bucket: string,
  prefix: string
): Promise<void> {
  for (;;) {
    const listed = await s3.send(
      new ListObjectsV2Command({Bucket: bucket, Prefix: prefix})
    );
    const keys = (listed.Contents ?? []).flatMap(o => (o.Key ? [o.Key] : []));
    if (keys.length === 0) {
      return;
    }
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: {Objects: keys.map(Key => ({Key}))},
      })
    );
  }
}

(async () => {
  const location = process.env['ATHENA_TEST_DATA_LOCATION'] ?? '';
  const bucketPath = location.match(/^s3:\/\/([^/]+)\/(.*?)\/?$/);
  if (!process.env['ATHENA_WORKGROUP'] || !bucketPath) {
    throw new Error(
      'Set ATHENA_WORKGROUP, and ATHENA_TEST_DATA_LOCATION to s3://bucket/prefix/'
    );
  }
  const [, bucket, prefixPath] = bucketPath;
  const prefix = prefixPath ? `${prefixPath}/` : '';
  const region = process.env['ATHENA_REGION'];
  const profile = process.env['ATHENA_PROFILE'];

  const s3 = new S3Client({region, profile});
  const athena = new AthenaConnection('athena', {
    region,
    profile,
    workGroup: process.env['ATHENA_WORKGROUP'],
    database: DATABASE,
  });
  const db = await openDuckDB();

  console.log(`Loading ${DATABASE} into Athena from s3://${bucket}/${prefix}`);
  for (const table of parquetTables()) {
    const sourceKey = `${prefix}source/${table}.parquet`;
    const tablePrefix = `${prefix}tables/${table}/`;
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: sourceKey,
        Body: await readFile(parquetPath(table)),
      })
    );
    await athena.runSQL(`DROP TABLE IF EXISTS ${DATABASE}.${table}`);
    await emptyPrefix(s3, bucket, tablePrefix);
    await athena.runSQL(
      `CREATE TABLE ${DATABASE}.${table}` +
        ` WITH (type = 'HIVE', format = 'parquet', location = 's3://${bucket}/${tablePrefix}')` +
        ` AS SELECT * FROM read_parquet('s3://${bucket}/${sourceKey}')`
    );

    const [{n: expected}] = await db.run(
      `SELECT count(*) AS n FROM read_parquet('${parquetPath(table)}')`
    );
    const [{n: loaded}] = (
      await athena.runSQL(`SELECT count(*) AS n FROM ${DATABASE}.${table}`)
    ).rows;
    if (Number(loaded) !== Number(expected)) {
      throw new Error(
        `${table}: Athena counts ${loaded} rows, the parquet has ${expected}`
      );
    }
    console.log(`  ${table}: ${loaded} rows`);
  }
  await db.close();
  await athena.close();
})().catch(e => {
  console.error(e);
  process.exit(1);
});
