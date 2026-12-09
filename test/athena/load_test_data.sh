#! /bin/bash
#
# Load the malloytest tables into Athena from test/data/malloytest-parquet.
# Needs ATHENA_REGION, ATHENA_WORKGROUP and ATHENA_TEST_DATA_LOCATION
# (s3://bucket/prefix/), and ATHENA_PROFILE or other AWS credentials. See
# test/athena/README.md.
#
set -e

SCRIPTDIR=$(cd $(dirname $0); pwd)
ROOTDIR=$(cd "$SCRIPTDIR/../.."; pwd)

cd "$ROOTDIR"
npx ts-node test/athena/load_test_data.ts
