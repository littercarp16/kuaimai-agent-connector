import { appendFile, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const registry = 'https://registry.npmjs.org/';
const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function compareVersions(left, right) {
  const a = left.split('.').map(BigInt);
  const b = right.split('.').map(BigInt);
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export async function checkNpmRelease({ pkg, lock, fetchRegistry = fetch }) {
  if (!pkg.name || !stableVersion.test(pkg.version)) {
    throw new Error('main only publishes stable x.y.z versions; set a valid package.json name/version.');
  }
  if (pkg.private || pkg.publishConfig?.registry !== registry || pkg.publishConfig?.access !== 'public') {
    throw new Error('Expected a public package targeting https://registry.npmjs.org/.');
  }
  if (lock.name !== pkg.name || lock.version !== pkg.version ||
      lock.packages?.['']?.name !== pkg.name || lock.packages?.['']?.version !== pkg.version) {
    throw new Error('package.json and package-lock.json disagree; run npm version <version> --no-git-tag-version.');
  }

  const response = await fetchRegistry(`${registry}${encodeURIComponent(pkg.name)}`, {
    headers: { Accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(30_000),
  });
  // This workflow is for an existing package. Even a 404 must not authorize a publish.
  if (!response.ok) throw new Error(`npm registry query failed (HTTP ${response.status}); refusing to publish.`);
  const metadata = await response.json();
  if (metadata.name !== pkg.name || !metadata.versions || typeof metadata.versions !== 'object' || Array.isArray(metadata.versions)) {
    throw new Error('Unexpected npm registry response; refusing to publish.');
  }
  if (Object.hasOwn(metadata.versions, pkg.version)) {
    return { shouldPublish: false, message: `${pkg.name}@${pkg.version} already exists on npm; skipping publication.` };
  }
  const latest = metadata['dist-tags']?.latest;
  if (!stableVersion.test(latest)) throw new Error('npm latest is missing or is not a stable version; refusing to publish.');
  if (compareVersions(pkg.version, latest) <= 0) {
    throw new Error(`${pkg.version} must be newer than npm latest (${latest}); refusing to move latest backwards.`);
  }
  return { shouldPublish: true, message: `${pkg.name}@${pkg.version} is new (npm latest: ${latest}); ready to publish.` };
}

async function main() {
  const root = new URL('../', import.meta.url);
  const [pkg, lock] = await Promise.all(['package.json', 'package-lock.json'].map(async name =>
    JSON.parse(await readFile(new URL(name, root), 'utf8'))));
  const result = await checkNpmRelease({ pkg, lock });
  console.log(result.message);
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `should_publish=${result.shouldPublish}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${result.message}\n`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
