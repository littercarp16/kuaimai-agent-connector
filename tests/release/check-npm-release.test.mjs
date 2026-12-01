import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkNpmRelease } from '../../scripts/check-npm-release.mjs';

const pkg = {
  name: 'kuaimai-agent-connector', version: '0.12.2',
  publishConfig: { access: 'public', registry: 'https://registry.npmjs.org/' },
};
const lockFor = p => ({ name: p.name, version: p.version, packages: { '': { name: p.name, version: p.version } } });
const metadata = { name: pkg.name, 'dist-tags': { latest: '0.12.1' }, versions: { '0.12.1': {} } };
const response = data => async () => ({ ok: true, json: async () => data });
const check = (p = pkg, data = metadata) => checkNpmRelease({ pkg: p, lock: lockFor(p), fetchRegistry: response(data) });

test('new stable version can publish; registry URL and timeout are explicit', async () => {
  const result = await checkNpmRelease({ pkg, lock: lockFor(pkg), fetchRegistry: async (url, options) => {
    assert.equal(url, 'https://registry.npmjs.org/kuaimai-agent-connector');
    assert.equal(options.headers.Accept, 'application/vnd.npm.install-v1+json');
    assert.ok(options.signal instanceof AbortSignal);
    return { ok: true, json: async () => metadata };
  } });
  assert.equal(result.shouldPublish, true);
});

test('existing versions skip publication, including a rerun of an old release', async () => {
  assert.equal((await check({ ...pkg, version: '0.12.1' })).shouldPublish, false);
  assert.equal((await check({ ...pkg, version: '0.12.1' }, { ...metadata, 'dist-tags': { latest: '0.13.0' } })).shouldPublish, false);
});

test('unpublished old version cannot move latest backwards; versions compare numerically', async () => {
  await assert.rejects(check({ ...pkg, version: '0.11.9' }), /must be newer/);
  assert.equal((await check({ ...pkg, version: '0.12.10' }, { ...metadata, 'dist-tags': { latest: '0.12.9' } })).shouldPublish, true);
  assert.equal((await check({ ...pkg, version: '1.0.0' })).shouldPublish, true);
});

test('registry errors and malformed responses never authorize publication', async () => {
  for (const status of [401, 403, 404, 429, 500, 503]) {
    await assert.rejects(checkNpmRelease({ pkg, lock: lockFor(pkg), fetchRegistry: async () => ({ ok: false, status }) }), /registry query failed/);
  }
  await assert.rejects(checkNpmRelease({ pkg, lock: lockFor(pkg), fetchRegistry: async () => { throw new Error('network unavailable'); } }), /network unavailable/);
  await assert.rejects(checkNpmRelease({ pkg, lock: lockFor(pkg), fetchRegistry: async () => ({ ok: true, json: async () => { throw new SyntaxError('invalid JSON'); } }) }), /invalid JSON/);
  for (const data of [{}, { ...metadata, name: 'wrong-package' }, { ...metadata, versions: [] }, { ...metadata, 'dist-tags': {} }]) {
    await assert.rejects(check(pkg, data));
  }
});

test('manifest mismatches, prereleases and non-npm targets fail before querying the registry', async () => {
  for (const p of [
    { ...pkg, version: '0.13.0-beta.1' }, { ...pkg, version: 'v0.12.2' },
    { ...pkg, version: '00.12.2' }, { ...pkg, private: true },
    { ...pkg, publishConfig: { ...pkg.publishConfig, registry: 'https://example.com/' } },
  ]) {
    await assert.rejects(checkNpmRelease({ pkg: p, lock: lockFor(p), fetchRegistry: () => assert.fail('must not query npm') }));
  }
  for (const lock of [
    lockFor({ ...pkg, version: '0.12.1' }),
    { ...lockFor(pkg), packages: { '': { name: pkg.name, version: '0.12.1' } } },
  ]) {
    await assert.rejects(checkNpmRelease({ pkg, lock, fetchRegistry: () => assert.fail('must not query npm') }), /disagree/);
  }
});
