const fs = require('node:fs');

const { version } = require('../package.json');
const manifest = require('../manifest.json');
const versions = require('../versions.json');

manifest.version = version;
versions[version] = manifest.minAppVersion;

fs.writeFileSync('manifest.json', `${JSON.stringify(manifest, null, 2)}\n`);
fs.writeFileSync('versions.json', `${JSON.stringify(versions, null, 2)}\n`);
