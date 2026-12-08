/*
 * Copyright Contributors to the Malloy project
 * SPDX-License-Identifier: MIT
 */

export type {
  AthenaCommandSender,
  AthenaConnectionConfiguration,
} from './athena_runner';
export {AthenaQueryError, AthenaRunner} from './athena_runner';
export {AthenaConnection} from './athena_connection';
export {tableToRows} from './arrow_rows';

import {registerConnectionType} from '@malloydata/malloy';
import type {
  ConnectionConfig,
  ConnectionPropertyDefinition,
} from '@malloydata/malloy';
import {AthenaConnection} from './athena_connection';
import type {AthenaConnectionConfiguration} from './athena_runner';

function configToAthenaConfig(
  config: ConnectionConfig
): AthenaConnectionConfiguration {
  const str = (key: string) =>
    typeof config[key] === 'string' ? (config[key] as string) : undefined;
  return {
    region: str('region'),
    workGroup: str('workGroup'),
    catalog: str('catalog'),
    database: str('database'),
    profile: str('profile'),
    accessKeyId: str('accessKeyId'),
    secretAccessKey: str('secretAccessKey'),
    sessionToken: str('sessionToken'),
  };
}

const athenaProperties: ConnectionPropertyDefinition[] = [
  {
    name: 'region',
    displayName: 'Region',
    type: 'string',
    optional: true,
    description:
      'AWS region of the workgroup; the SDK default applies when unset',
  },
  {
    name: 'workGroup',
    displayName: 'Workgroup',
    type: 'string',
    description:
      'Athena workgroup on the DuckDB engine, with Athena-managed query results',
  },
  {
    name: 'catalog',
    displayName: 'Catalog',
    type: 'string',
    optional: true,
    description: 'Data catalog; AwsDataCatalog when unset',
  },
  {
    name: 'database',
    displayName: 'Database',
    type: 'string',
    optional: true,
    description: 'Default database for unqualified table names',
  },
  {
    name: 'profile',
    displayName: 'AWS Profile',
    type: 'string',
    optional: true,
    description:
      'Shared config or SSO profile; when unset, and with no access key, the AWS default credential chain applies',
  },
  {
    name: 'accessKeyId',
    displayName: 'Access Key ID',
    type: 'string',
    optional: true,
    advanced: true,
    description: 'Static credentials, used in place of a profile',
  },
  {
    name: 'secretAccessKey',
    displayName: 'Secret Access Key',
    type: 'password',
    optional: true,
    advanced: true,
  },
  {
    name: 'sessionToken',
    displayName: 'Session Token',
    type: 'password',
    optional: true,
    advanced: true,
  },
];

registerConnectionType('athena', {
  displayName: 'Amazon Athena',
  factory: async (config: ConnectionConfig) => {
    return new AthenaConnection(config.name, configToAthenaConfig(config));
  },
  properties: athenaProperties,
});
