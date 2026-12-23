#!/usr/bin/env node
/**
 * Keeps the shared core (`src/core`) byte-identical in the three libraries.
 *
 *   node scripts/core-sync.mjs --write            refresh core.lock.json (only where the core is authored)
 *   node scripts/core-sync.mjs --check            fail when src/core differs from core.lock.json
 *   node scripts/core-sync.mjs --to <library>     copy src/core, this script and the lock to another library
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CORE = join('src', 'core');
const LOCK = 'core.lock.json';
const SCRIPT = join('scripts', 'core-sync.mjs');

const sha256 = (content) => createHash('sha256').update(content).digest('hex');

/** Hash per file and one over the sorted list, which identifies the version of the core. */
function describe(library) {
  const base = join(library, CORE);
  if (!existsSync(base)) fail(`${base} does not exist.`);
  const files = {};
  for (const entry of readdirSync(base, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const path = join(entry.parentPath, entry.name);
    if (!entry.isFile()) fail(`${path} is not a regular file.`);
    files[relative(base, path).split(sep).join('/')] = sha256(readFileSync(path));
  }
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => (a < b ? -1 : 1)));
  const listing = Object.entries(sorted).map(([name, hash]) => `${hash}  ${name}\n`);
  return { version: sha256(listing.join('')), files: sorted };
}

function readLock(library) {
  const path = join(library, LOCK);
  if (!existsSync(path)) fail(`${path} does not exist.`);
  return JSON.parse(readFileSync(path, 'utf8'));
}

function differences(library) {
  const lock = readLock(library);
  const actual = describe(library);
  const names = new Set([...Object.keys(lock.files), ...Object.keys(actual.files)]);
  const changed = [...names]
    .filter((name) => lock.files[name] !== actual.files[name])
    .map((name) => (!lock.files[name] ? `added    ${name}` : !actual.files[name] ? `missing  ${name}` : `changed  ${name}`));
  if (lock.version !== actual.version && !changed.length) changed.push(`version  ${LOCK} is inconsistent`);
  return { version: actual.version, changed };
}

function check(library) {
  const { version, changed } = differences(library);
  if (changed.length) fail(`src/core differs from ${LOCK}:\n  ${changed.join('\n  ')}`);
  console.log(`core ${version}`);
}

function copyTo(target) {
  const library = resolve(target);
  if (!existsSync(join(library, 'package.json'))) fail(`${library} is not a library: it has no package.json.`);
  if (library === root) fail('The target is this same library.');
  check(root);
  // An edit made only in the target would be lost: it must be moved to the authoring library first.
  if (existsSync(join(library, CORE)) && existsSync(join(library, LOCK))) {
    const { changed } = differences(library);
    if (changed.length) fail(`${library} has local changes in src/core:\n  ${changed.join('\n  ')}`);
  } else if (existsSync(join(library, CORE))) {
    fail(`${library} has a src/core that no ${LOCK} describes.`);
  }
  // Copied aside first, so that an interruption never leaves half a core.
  const staged = join(library, `${CORE}.incoming`);
  rmSync(staged, { recursive: true, force: true });
  cpSync(join(root, CORE), staged, { recursive: true });
  rmSync(join(library, CORE), { recursive: true, force: true });
  renameSync(staged, join(library, CORE));
  mkdirSync(join(library, 'scripts'), { recursive: true });
  cpSync(join(root, SCRIPT), join(library, SCRIPT));
  cpSync(join(root, LOCK), join(library, LOCK));
  check(library);
}

function fail(message) {
  console.error(message);
  process.exit(1);
}

const [option, value, ...rest] = process.argv.slice(2);
if (option === '--write' && value === undefined) {
  const lock = describe(root);
  writeFileSync(join(root, LOCK), `${JSON.stringify(lock, null, 2)}\n`);
  console.log(`core ${lock.version}`);
} else if (option === '--check' && value === undefined) check(root);
else if (option === '--to' && value !== undefined && rest.length === 0) copyTo(value);
else fail('usage: core-sync.mjs --check | --to <library path> | --write');
