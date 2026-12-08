# Athena test database

The `athena` test database is Amazon Athena's DuckDB engine reading the
malloytest tables from the AWS Glue Data Catalog. There is no container: it
needs an AWS account, and is set up once per account.

## Set up

In a region where Athena offers the DuckDB engine:

1. An S3 bucket, or a prefix in one, for the test data:
   `ATHENA_TEST_DATA_LOCATION=s3://bucket/prefix/`.
2. A Glue database named `malloytest`:
   `aws glue create-database --database-input Name=malloytest`.
3. A workgroup on the DuckDB engine with Athena-managed query results (only
   a managed result can be read back as Arrow), for example from the console,
   or with an SDK whose `CreateWorkGroup` has `ManagedQueryResultsConfiguration`:
   `{"EngineVersion": {"SelectedEngineVersion": "DuckDB"},
   "ManagedQueryResultsConfiguration": {"Enabled": true}}`.
4. Load the tables, which copies each parquet file in
   `test/data/malloytest-parquet` into a Glue table, all eight with their
   nested columns:

   ```
   ATHENA_REGION=… ATHENA_WORKGROUP=… ATHENA_PROFILE=… \
   ATHENA_TEST_DATA_LOCATION=s3://bucket/prefix/ sh test/athena/load_test_data.sh
   ```

Glue lowercases top-level column names (`trafficsource`); the names of nested
fields keep their case. Malloy matches names without regard to case.

## Run

```
ATHENA_REGION=… ATHENA_WORKGROUP=… ATHENA_PROFILE=… npm run dbtest athena -- --maxWorkers=4
```

`ATHENA_PROFILE` names a shared config or SSO profile; leave it unset to use
the AWS default credential chain, as CI does. Four workers stay under the
account's concurrent-query quota.

## Permissions

The identity that runs the tests needs, on the workgroup,
`athena:StartQueryExecution`, `athena:GetQueryExecution`,
`athena:GetQueryResultStream` (an action of its own, not covered by
`athena:GetQueryResults`) and `athena:StopQueryExecution`; on the catalog,
`glue:GetDatabase` and `glue:GetTable`; and read access to the table data in
S3. The loader also writes: `s3:PutObject`, `s3:DeleteObject` and
`s3:ListBucket` under `ATHENA_TEST_DATA_LOCATION`, and `glue:CreateTable` and
`glue:DeleteTable`. The first DuckDB query in an account can need
`iam:CreateServiceLinkedRole` for `ops.athena.amazonaws.com`.
