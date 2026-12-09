# @malloydata/db-athena

A Malloy connection to Amazon Athena through Athena's DuckDB engine. That
engine runs DuckDB SQL, so models on this connection use Malloy's `duckdb`
dialect, and its query results come back as typed Apache Arrow, so nested
results arrive as the records and arrays they are.

Athena's DuckDB engine is in preview. Athena engine version 3, which runs
Trino SQL, is not supported by this connection: its `test()` fails on a
workgroup that does not run the DuckDB engine.

## Configuration

```json
{
  "connections": {
    "athena": {
      "is": "athena",
      "region": "us-east-1",
      "workGroup": "my-duckdb-workgroup",
      "database": "my_database"
    }
  }
}
```

| Property | |
| --- | --- |
| `workGroup` | A workgroup on the DuckDB engine with Athena-managed query results. Only a managed result can be read as Arrow (`GetQueryResultStream`). |
| `region` | The workgroup's region; the AWS SDK default when unset. |
| `catalog` | The data catalog; `AwsDataCatalog` when unset. |
| `database` | The Glue database for unqualified table names. |
| `profile` | A shared config or SSO profile. |
| `accessKeyId`, `secretAccessKey`, `sessionToken` | Static credentials, in place of a profile. |

With no profile and no access key, the AWS default credential chain applies:
environment variables, shared config, then an instance or pod role.

## What the engine keeps between queries

Nothing. Each query runs on its own capacity, one statement per query, with
the session time zone fixed at UTC. So the connection has no `setupSQL`, and
it does not persist results (`canPersist()` is false): a temporary table made
by one query is gone before the next.

## Permissions

On the workgroup: `athena:StartQueryExecution`, `athena:GetQueryExecution`,
`athena:GetQueryResultStream` (an action of its own, not covered by
`athena:GetQueryResults`) and `athena:StopQueryExecution`. On the catalog:
`glue:GetDatabase` and `glue:GetTable`, with `glue:GetPartitions` for a
partitioned table. Then read access to the tables' data in S3, and
`kms:Decrypt` for data encrypted with a KMS key.
