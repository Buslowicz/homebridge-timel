#!/usr/bin/env bash
set -euo pipefail
root=$(pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
mkdir -p "$root/release"
cp index.js telemetry.js cwu.js config.schema.json "$stage/"
node - "$stage/package.json" <<'JS'
const fs = require('node:fs');
const {name,version,repository,publishConfig,description,main,keywords,engines,license} = require('./package.json');
fs.writeFileSync(process.argv[2], JSON.stringify({name,version,repository,publishConfig,description,main,keywords,engines,license}, null, 2)+'\n');
JS
cd "$stage"
npm pack --offline --ignore-scripts --pack-destination "$root/release"
name=$(node -p "require('./package.json').name")
version=$(node -p "require('./package.json').version")
archive="buslowicz-homebridge-timel-$version.tgz"
cd "$root/release"
diff -u <(printf '%s\n' package/config.schema.json package/cwu.js package/index.js package/package.json package/telemetry.js) <(tar -tzf "$archive" | LC_ALL=C sort)
sha256sum "$archive" > SHA256SUMS
sha256sum -c SHA256SUMS
npm install --offline --ignore-scripts --no-audit --no-fund --prefix "$stage/install" "./$archive"
node -e 'const assert=require("node:assert/strict");const plugin=require(process.argv[1]);let called=false;plugin({registerPlatform(id,alias,platform){assert.equal(id,"@buslowicz/homebridge-timel");assert.equal(alias,"TimelReadOnly");assert.equal(typeof platform,"function");called=true}});assert.ok(called)' "$stage/install/node_modules/$name"
