import { readFileSync } from 'node:fs';

const tag = (process.env.GITHUB_REF_NAME ?? '').trim();
if (!tag) {
  console.error('GITHUB_REF_NAME is missing. Release runs must be triggered by a v* tag.');
  process.exit(1);
}

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const expected = `v${pkg.version}`;
if (tag !== expected) {
  console.error(`Release tag ${tag} does not match package.json version ${pkg.version} (expected ${expected}).`);
  console.error('Bump package.json, commit it, then move and push the tag before releasing.');
  process.exit(1);
}

console.log(`Release tag ${tag} matches package.json.`);
