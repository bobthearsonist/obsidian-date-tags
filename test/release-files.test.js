const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');

const manifest = require('../manifest.json');

test('release files agree on the version', () => {
  const { version, minAppVersion } = manifest;
  assert.equal(require('../package.json').version, version);
  assert.equal(require('../versions.json')[version], minAppVersion);
});

test('release notes are for this version', () => {
  const notes = fs.readFileSync(`${__dirname}/../release-notes.md`, 'utf8');
  assert.ok(notes.startsWith(`# ${manifest.version}\n`), `release-notes.md must start with "# ${manifest.version}"`);
});
