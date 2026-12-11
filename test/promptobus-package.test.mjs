// Package packing gates for the public promptobus repo. Does not recurse into npm test.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { isBuiltin } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check, skip } from './check.mjs';
import { makeServiceTestDirectory } from './service-test-directory.mjs';
import { run } from '../lib/exec.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(here, '..');
const SRC = path.join(REPO, 'src');

const SB = mkdtempSync(path.join(os.tmpdir(), 'promptobus-package-'));
process.on('exit', () => rmSync(SB, { recursive: true, force: true }));

const DEPS = path.join(REPO, 'node_modules', 'typescript');
const depsReady = existsSync(DEPS);
check('build dependencies are installed', depsReady, `missing ${DEPS} — run npm install at the repo root`);
if (!depsReady) process.exit(1);

const COPY_ROOT = path.join(SB, 'repo');
// The fixture is the tree git knows — tracked files and new unignored ones — not the whole checkout:
// ignored trees (`dist/`, generated output, agent worktrees) stay out, whatever their size.
const listed = run('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
  cwd: REPO,
  encoding: 'utf8',
});
check('the fixture file list comes from git', listed.status === 0, listed.error?.message ?? listed.stderr);
const copied = [...new Set(listed.stdout.split('\0').filter(Boolean))].filter((rel) =>
  existsSync(path.join(REPO, rel)),
);
for (const rel of copied) {
  mkdirSync(path.dirname(path.join(COPY_ROOT, rel)), { recursive: true });
  cpSync(path.join(REPO, rel), path.join(COPY_ROOT, rel));
}
const inCopy = readdirSync(COPY_ROOT, { recursive: true, withFileTypes: true })
  .filter((entry) => !entry.isDirectory())
  .map((entry) => path.relative(COPY_ROOT, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));
const strays = inCopy.filter((rel) => !copied.includes(rel));
check(
  'the copy holds exactly the files git lists, no ignored or generated one',
  copied.length > 0 && inCopy.length === copied.length && strays.length === 0,
  `${inCopy.length} in the copy, ${copied.length} listed; first strays: ${strays.slice(0, 5).join(', ')}`,
);
symlinkSync(path.join(REPO, 'node_modules'), path.join(COPY_ROOT, 'node_modules'), 'junction');
const BIN = path.join(REPO, 'node_modules', '.bin');
const PATH_KEY = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') ?? 'PATH';
const env = {
  ...process.env,
  [PATH_KEY]: `${BIN}${path.delimiter}${process.env[PATH_KEY] ?? ''}`,
};
const npm = (args, cwd) => run('npm', args, { cwd, encoding: 'utf8', env });

const tsconfig = JSON.parse(readFileSync(path.join(REPO, 'tsconfig.json'), 'utf8'));
check(
  'package tsconfig does not emit dist on type errors',
  tsconfig.compilerOptions?.noEmitOnError === true,
  JSON.stringify(tsconfig.compilerOptions ?? {}),
);

const tail = (text, lines) =>
  (text || '')
    .split('\n')
    .filter((l) => l.trim() && !l.startsWith('npm notice'))
    .slice(-lines)
    .join('\n');
const why = (r) => (r.error ? r.error.message : [tail(r.stderr, 8), tail(r.stdout, 30)].filter(Boolean).join('\n'));

/**
 * Module specifiers of one TypeScript source, read as TOKENS rather than as text.
 *
 * A pattern cannot do this job. `src/mcp/render.ts` holds
 * `export const MESSAGE_FROM = ' from ';` — a message fragment, not an import — and a
 * scan for `from` next to a quote takes it for a specifier. That supposed specifier
 * ends at a `;` rather than a quote, so the rest of the file is read from inside a
 * string that never closes: whatever the gate guarantees, it guarantees only for the
 * part before the first sentence containing the word "from". Nothing raises. The
 * answer is confident and about a file the scanner never finished.
 *
 * Regular expressions carry the same trap: `src/hooks.ts` has `/'/g` and `/"/g`, one
 * quote each, and a scanner that cannot tell a regex literal from division opens a
 * string on that quote and loses the file from there.
 *
 * So the file is read once by a tokenizer that knows comments, strings, template
 * literals with interpolation, and regex literals; then a reader consumes the exact
 * shape of an import or re-export clause and gives up the moment the shape does not
 * hold. The word `from` inside a string is never a token, and a declaration that runs
 * away is never accepted.
 *
 * What it deliberately does not resolve: a specifier written as a template literal
 * (`import(`./${name}.js`)`). Its value is not knowable without running the code, and
 * a guess would be a worse answer than none.
 *
 * The traps live as files in `test/fixtures/import-scan/`, and the two checks below
 * point the scanner at them: a scanner is only as good as the file that breaks it.
 */
const WORD = /[A-Za-z0-9_$]/;
// After these words a `/` opens a regular expression. After a value — an identifier, a
// number, a string, a closing bracket — it is division.
const REGEX_AFTER = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
]);
const VALUE_END = new Set([')', ']', '}']);

function regexAllowed(prev) {
  if (!prev) return true;
  if (prev.kind === 'word') return REGEX_AFTER.has(prev.value);
  if (prev.kind === 'string' || prev.kind === 'template' || prev.kind === 'regex') return false;
  return !VALUE_END.has(prev.value);
}

// A quoted string from its opening quote. A line break ends it: an unterminated quote
// is a typo in the source, and swallowing the rest of the file over one is the very
// failure this scanner replaces.
function readQuoted(text, start) {
  const quote = text[start];
  let i = start + 1;
  let value = '';
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      value += text.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (c === quote) return { at: i + 1, value };
    if (c === '\n') return { at: i, value };
    value += c;
    i += 1;
  }
  return { at: i, value };
}

// A regular expression literal from its opening slash. `[...]` is tracked because a
// `/` inside a character class does not close the literal — `src/hooks.ts` has one.
function skipRegex(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const c = text[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (c === '\n') return i;
    if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      i += 1;
      while (i < text.length && /[a-z]/.test(text[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return i;
}

function tokenize(text) {
  const tokens = [];
  let prev = null;
  const push = (kind, value) => {
    prev = { kind, value };
    tokens.push(prev);
  };
  // Brace depth, and the depths at which an open template interpolation resumes its
  // template: `${` is an opening brace whose match goes back into the string, not into
  // code, and without the pair a `}` inside a template would unbalance the count.
  let depth = 0;
  const templates = [];
  let i = 0;

  // Template body from `start`: it ends either at the closing backtick or at an
  // interpolation, and the caller continues in code from there.
  const template = (start) => {
    let j = start;
    while (j < text.length) {
      const c = text[j];
      if (c === '\\') {
        j += 2;
        continue;
      }
      if (c === '`') return { at: j + 1, interp: false };
      if (c === '$' && text[j + 1] === '{') return { at: j + 2, interp: true };
      j += 1;
    }
    return { at: j, interp: false };
  };
  const enterTemplate = (start) => {
    const body = template(start);
    i = body.at;
    if (body.interp) {
      templates.push(depth);
      depth += 1;
    }
  };

  while (i < text.length) {
    const c = text[i];
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === '/' && regexAllowed(prev)) {
      i = skipRegex(text, i);
      push('regex', '');
      continue;
    }
    if (c === "'" || c === '"') {
      const read = readQuoted(text, i);
      push('string', read.value);
      i = read.at;
      continue;
    }
    // A template is a token with no value: it is never a static specifier, and giving
    // it an empty string value would make it read as an unnamed external package.
    if (c === '`') {
      push('template', '');
      enterTemplate(i + 1);
      continue;
    }
    if (WORD.test(c)) {
      let j = i;
      while (j < text.length && WORD.test(text[j])) j += 1;
      push('word', text.slice(i, j));
      i = j;
      continue;
    }
    if (c === '{') {
      depth += 1;
      push('punct', c);
      i += 1;
      continue;
    }
    if (c === '}') {
      if (templates.length && depth - 1 === templates[templates.length - 1]) {
        templates.pop();
        depth -= 1;
        enterTemplate(i + 1);
        continue;
      }
      depth -= 1;
      push('punct', c);
      i += 1;
      continue;
    }
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    push('punct', c);
    i += 1;
  }
  return tokens;
}

function matchBrace(tokens, open) {
  let depth = 0;
  for (let i = open; i < tokens.length; i += 1) {
    const value = tokens[i].kind === 'punct' ? tokens[i].value : null;
    if (value === '{') depth += 1;
    else if (value === '}') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * The specifier of the declaration starting at token `i`, or `null` when the tokens
 * there are not an import or a re-export.
 *
 * The reader consumes the exact clause shape — an optional `type`, then `*` with an
 * optional alias, a braced list, or a bare name, in the combinations the grammar
 * allows — and returns `null` the moment the shape does not hold. That is what keeps
 * `export const MESSAGE_FROM = ' from ';` from ever reaching a `from`: the reader
 * stops at `MESSAGE_FROM` instead of scanning ahead for the word.
 */
function declarationSpecifier(tokens, i) {
  const head = tokens[i].value;
  if (head === 'require' || head === 'import') {
    if (tokens[i + 1]?.value === '(' && tokens[i + 2]?.kind === 'string') return tokens[i + 2].value;
  }
  if (head !== 'import' && head !== 'export') return null;
  let j = i + 1;
  if (tokens[j]?.kind === 'string') return tokens[j].value;
  if (tokens[j]?.value === 'type') j += 1;
  let clause = false;
  for (;;) {
    const t = tokens[j];
    if (!t) return null;
    if (t.kind === 'punct' && t.value === '*') {
      j += 1;
      if (tokens[j]?.value === 'as') j += 2;
    } else if (t.kind === 'punct' && t.value === '{') {
      const end = matchBrace(tokens, j);
      if (end < 0) return null;
      j = end + 1;
    } else if (t.kind === 'word' && t.value !== 'from') {
      j += 1;
    } else break;
    clause = true;
    if (tokens[j]?.value === ',') {
      j += 1;
      continue;
    }
    break;
  }
  if (!clause || tokens[j]?.value !== 'from') return null;
  return tokens[j + 1]?.kind === 'string' ? tokens[j + 1].value : null;
}

function specifiersOf(text) {
  const tokens = tokenize(text);
  const found = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].kind !== 'word') continue;
    const spec = declarationSpecifier(tokens, i);
    if (spec) found.push(spec);
  }
  return found;
}

function tsFiles(dir, out = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) tsFiles(abs, out);
    else if (e.name.endsWith('.ts')) out.push(abs);
  }
  return out;
}

function forbidden(spec, fileAbs) {
  if (isBuiltin(spec)) return null;
  if (!spec.startsWith('.')) return 'external package';
  const target = path.resolve(path.dirname(fileAbs), spec);
  const roots = fileAbs.startsWith(SRC + path.sep) ? [SRC] : ['lib', 'bin', 'dist'].map((dir) => path.join(REPO, dir));
  if (roots.some((root) => target === root || target.startsWith(root + path.sep))) return null;
  return 'path outside package code';
}

// The scanner's own gate, on files rather than on inline strings: the trap is a file
// SHAPE — a constant, then declarations after it — and a file is what the scanner is
// pointed at everywhere else.
const TRAPS = path.join(here, 'fixtures', 'import-scan');
const TRAP_SPECS = [
  'node:fs',
  'node:path',
  'node:os',
  './neighbour.js',
  './lazy.js',
  'node:url',
  'node:assert',
  'node:events',
  'node:tty',
  'node:querystring',
  'node:url',
  'node:url',
];
const trapSeen = specifiersOf(readFileSync(path.join(TRAPS, 'trap.ts'), 'utf8'));
check(
  'import scan reads every declaration past strings, regexes and comments that look like imports',
  trapSeen.length === TRAP_SPECS.length && trapSeen.every((s, k) => s === TRAP_SPECS[k]),
  `saw: ${trapSeen.join(', ')} · wanted: ${TRAP_SPECS.join(', ')}`,
);

// The half that matters for the gate: seeing the file is worth nothing if the verdict
// about it is still green. `forbidden` is asked about a path INSIDE src — the fixture
// stands in for a package source, and its own directory would change the answer.
const afterTrap = specifiersOf(readFileSync(path.join(TRAPS, 'external-after-trap.ts'), 'utf8'));
const caught = afterTrap.filter((spec) => forbidden(spec, path.join(SRC, 'stand-in.ts')));
check(
  'an external import placed after such a string is reported, not passed over',
  caught.length === 1 && caught[0] === 'zod',
  `saw: ${afterTrap.join(', ')} · reported: ${caught.join(', ')}`,
);
check(
  'the runtime import scan rejects external packages and paths outside package code',
  forbidden('zod', path.join(REPO, 'lib', 'stand-in.ts')) === 'external package' &&
    forbidden('../test/check.mjs', path.join(REPO, 'lib', 'stand-in.ts')) === 'path outside package code' &&
    forbidden('../dist/index.js', path.join(REPO, 'lib', 'stand-in.ts')) === null,
  'runtime sources may import their own lib/bin/dist files and Node built-ins',
);

const breaches = [];
for (const file of ['src', 'lib', 'bin'].flatMap((dir) => tsFiles(path.join(REPO, dir)))) {
  for (const spec of specifiersOf(readFileSync(file, 'utf8'))) {
    const reason = forbidden(spec, file);
    if (reason) breaches.push(`${path.relative(REPO, file)}: ${spec} — ${reason}`);
  }
}
check('package sources import only Node built-ins and their own files', breaches.length === 0, breaches.join('; '));

const untypedRuntime = ['lib', 'bin'].flatMap((dir) =>
  readdirSync(path.join(COPY_ROOT, dir), { recursive: true })
    .filter((name) => /\.[cm]?js$/i.test(String(name)))
    .map((name) => `${dir}/${String(name).split(path.sep).join('/')}`),
);
check('maintained runtime implementations are TypeScript', untypedRuntime.length === 0, untypedRuntime.join(', '));

const built = npm(['run', 'build'], COPY_ROOT);
check('copy of the repo builds', built.status === 0, why(built));
if (process.platform === 'win32')
  skip('fresh build emits an executable CLI', 'POSIX executable mode is unavailable on Windows');
else {
  const cli = path.join(COPY_ROOT, 'bin', 'promptobus.js');
  check(
    'fresh build emits an executable CLI',
    built.status === 0 && existsSync(cli) && (statSync(cli).mode & 0o100) !== 0,
    cli,
  );
}

let serverContract = { adapter: null, hook: null, error: '' };
if (built.status === 0) {
  try {
    const adapter = await import(pathToFileURL(path.join(COPY_ROOT, 'lib', 'contract.js')).href);
    const hooks = await import(pathToFileURL(path.join(COPY_ROOT, 'dist', 'hooks.js')).href);
    serverContract = {
      adapter: adapter.PROMPTOBUS_SERVER,
      hook: hooks.BUS_SERVER,
      error: '',
    };
  } catch (e) {
    serverContract.error = e.message;
  }
}
check(
  'PB-119 server contract: the shipped server name is promptobus on both doors',
  serverContract.adapter === serverContract.hook && serverContract.adapter === 'promptobus',
  JSON.stringify(serverContract),
);

let hookContract = {
  compiled: [],
  generated: [],
  imported: [],
  literals: [],
  busEvent: null,
  wroteBus: null,
  error: '',
};
if (built.status === 0) {
  try {
    const hooks = await import(pathToFileURL(path.join(COPY_ROOT, 'dist', 'hooks.js')).href);
    const installer = await import(pathToFileURL(path.join(COPY_ROOT, 'lib', 'install.js')).href);
    const root = path.join(SB, 'hook-plan');
    const host = {
      commandName: 'promptobus',
      syncHint: () => 'promptobus install',
      nodePath: () => process.execPath,
      guardArgv: () => ['/bin/promptobus.js', 'guard'],
      workspaceRoot: () => root,
      busHookRel: () => path.join('.promptobus', 'hooks', 'bus.mjs'),
      installManifestRel: () => path.join('.promptobus', 'manifest.json'),
    };
    const plan = installer.planHookInstall(host, root, ['claude']);
    const settingsWrite = plan.writes.find((write) => write.rel === path.join('.claude', 'settings.json'));
    const generated = settingsWrite ? (JSON.parse(settingsWrite.text).hooks ?? {}) : {};
    const compiled = [hooks.GUARD_HOOK_EVENT, hooks.GUARD_START_EVENT];
    const source = readFileSync(path.join(COPY_ROOT, 'lib', 'install.js'), 'utf8');
    const importBlock = source.match(/import \{([\s\S]*?)\} from '\.\.\/dist\/hooks\.js';/)?.[1] ?? '';
    const imported = ['BUS_HOOK_EVENT', 'GUARD_HOOK_EVENT', 'GUARD_START_EVENT'].filter((name) =>
      new RegExp(`\\b${name}\\b`).test(importBlock),
    );
    const literals = [...source.matchAll(/(['"])(PostToolUse|Stop|SessionStart)\1/g)].map((match) => match[0]);
    hookContract = {
      compiled,
      generated: Object.keys(generated),
      imported,
      literals,
      // PB-173: the feed hook is not written any more, and this name is what
      // `install` still finds an older one by. Losing it loses the removal.
      busEvent: hooks.BUS_HOOK_EVENT,
      wroteBus: Object.hasOwn(generated, hooks.BUS_HOOK_EVENT),
      error: '',
    };
  } catch (e) {
    hookContract.error = e.message;
  }
}
const hookNames = ['BUS_HOOK_EVENT', 'GUARD_HOOK_EVENT', 'GUARD_START_EVENT'];
check(
  'PB-119.1 installed hook events follow the compiled hook declarations',
  hookContract.error === '' &&
    hookContract.imported.length === hookNames.length &&
    hookContract.generated.length === hookContract.compiled.length &&
    hookContract.generated.every((event, index) => event === hookContract.compiled[index]) &&
    hookContract.literals.length === 0,
  JSON.stringify(hookContract),
);
// PB-173: the third imported name is not written and must not be. It is the needle
// `install` removes an older feed hook by, so a pass that deletes it as unused takes
// the removal with it — and nothing else in the suite would notice.
check(
  'PB-173 the bus event name is still declared and imported, and nothing writes it',
  hookContract.busEvent === 'PostToolUse' &&
    hookContract.imported.includes('BUS_HOOK_EVENT') &&
    hookContract.wroteBus === false,
  JSON.stringify(hookContract),
);

const packDir = path.join(SB, 'pack');
mkdirSync(packDir);
function packList() {
  const r = npm(['pack', '--json', '--ignore-scripts', '--pack-destination', packDir], COPY_ROOT);
  if (r.status !== 0) return { ok: false, files: [], filename: null, detail: why(r) };
  try {
    const result = JSON.parse(r.stdout)[0];
    return { ok: true, files: result.files.map((f) => f.path), filename: result.filename, detail: '' };
  } catch (e) {
    return { ok: false, files: [], filename: null, detail: `${e.message}: ${r.stdout.slice(0, 300)}` };
  }
}

const packed = packList();
check('npm pack created the artifact and its file inventory', packed.ok, packed.detail);
const files = packed.files;

check('tarball contains package.json', files.includes('package.json'), files.join(', '));
check(
  'tarball contains built dist with declarations',
  files.includes('dist/index.js') &&
    files.includes('dist/index.d.ts') &&
    files.includes('dist/driver.js') &&
    files.includes('dist/host-index.js') &&
    files.includes('dist/hooks.js') &&
    files.includes('dist/contract.js') &&
    files.includes('dist/telemetry.js') &&
    files.includes('dist/telemetry.d.ts'),
  files.filter((f) => f.startsWith('dist/')).join(', '),
);
// PB-173: the feed hook was the only template, and it is gone. A tarball that ships
// one again means someone brought the hook back without re-deciding it.
check(
  'PB-173 the tarball ships no hook template',
  packed.ok && files.filter((f) => f.startsWith('templates/')).length === 0,
  files.filter((f) => f.startsWith('templates/')).join(', ') || '(none)',
);
const SCHEMAS_V1 = ['task', 'participant', 'message', 'artifact'].map((model) => `schemas/v1/${model}.schema.json`);
const missingSchemas = SCHEMAS_V1.filter((f) => !files.includes(f));
check(
  'tarball contains all four protocol v1 schemas',
  packed.ok && missingSchemas.length === 0,
  `missing: ${missingSchemas.join(', ')}`,
);
check(
  'tarball contains the model catalog',
  packed.ok && files.includes('models/catalog.json'),
  files.filter((f) => f.startsWith('models/')).join(', ') || files.join(', '),
);

const pkg = JSON.parse(readFileSync(path.join(REPO, 'package.json'), 'utf8'));
const publicityAudit = readFileSync(path.join(REPO, 'scripts', 'audit-public.mjs'), 'utf8');
const {
  absoluteOwnerHomePath,
  authoringFindings,
  isTextContent,
  MANIFEST_REMAINDER,
  organizationLeaks,
  originLeaks,
  staleAuthoringSnapshots,
  trackerLeaks,
} = await import(pathToFileURL(path.join(REPO, 'scripts', 'audit-public.mjs')).href);
const homePath = (...parts) => parts.join('');
check(
  'publicity audit rejects a bare owner-home fixture',
  absoluteOwnerHomePath('test/fixtures/owner-home.txt', homePath('/', 'home', '/', 'someone')) === true,
  'a home path with no child segment must be a finding',
);
const syntheticHomeFixtures = [
  [
    'test/model-routing-adapter-claude.test.mjs',
    homePath('/', 'home', '/', 'someone'),
    homePath('/', 'home', '/', 'different/foreign'),
  ],
  [
    'test/model-routing-preflight.test.mjs',
    homePath('/', 'home', '/', 'someone', '/promptobus.json'),
    homePath('/', 'home', '/', 'different/foreign'),
  ],
  [
    'test/runner.test.mjs',
    homePath('/', 'Users', '/', 'probe', '/.local/bin/cursor'),
    homePath('/', 'Users', '/', 'different/foreign'),
  ],
  [
    'test/session-env.test.mjs',
    homePath('/', 'home', '/', 'parent', '/.promptobus'),
    homePath('/', 'home', '/', 'different/foreign'),
  ],
  ['test/session-env.test.mjs', homePath('/', 'home', '/', 'parent'), homePath('/', 'home', '/', 'different/foreign')],
];
check(
  'publicity audit exempts only named synthetic home literals',
  syntheticHomeFixtures.every(([name, value]) => absoluteOwnerHomePath(name, value) === false),
  syntheticHomeFixtures.map(([name]) => name).join(', '),
);
check(
  'publicity audit does not exempt a whole synthetic fixture file',
  syntheticHomeFixtures.every(([name, , other]) => absoluteOwnerHomePath(name, other) === true),
  syntheticHomeFixtures.map(([name]) => name).join(', '),
);
// Detection and stripping read the SAME token boundary: every character the
// detector accepts, and a delimiter it does not, against each exemption.
const samePrefixTails = ['~', '%', ':', '\\', '/', '.', '-', 'x'];
const boundaryEscapes = syntheticHomeFixtures.flatMap(([name, value]) =>
  samePrefixTails
    .filter((tail) => absoluteOwnerHomePath(name, `${value}${tail}leak`) !== true)
    .map((tail) => `${name} + ${JSON.stringify(tail)}`),
);
check(
  'publicity audit reports a longer path built on an exempt prefix, whatever joins them',
  boundaryEscapes.length === 0,
  boundaryEscapes.join(', '),
);
check(
  'publicity audit still exempts the literal against a delimiter the detector refuses',
  syntheticHomeFixtures.every(([name, value]) =>
    ['"', "'", '<', '>', ' '].every((edge) => absoluteOwnerHomePath(name, `${edge}${value}${edge}`) === false),
  ),
  syntheticHomeFixtures.map(([name]) => name).join(', '),
);
const extensionlessHome = Buffer.from(homePath('/', 'home', '/', 'extensionless', '/secret'));
check(
  'publicity audit recognizes extensionless text by contents',
  isTextContent(extensionlessHome) && absoluteOwnerHomePath('LICENSE', extensionlessHome.toString('utf8')) === true,
  'a LICENSE-like UTF-8 surface must be checked without an extension allowlist',
);
check(
  'publicity audit does not mistake a nested home directory for an owner home',
  absoluteOwnerHomePath(
    'test/promptobus-driver-cursor.test.mjs',
    homePath('/', 'tmp', '/', 'home', '/tasks/t/workers/cur.mcp.json'),
  ) === false,
  'the /home segment is nested below /tmp',
);
// No fragment is the brand word alone: the publicity audit reads this file for it.
const brand = ['A', 'TI'].join('');
const organizationSamples = [
  [
    'test/scenario.mjs',
    `{ ns = '${['loads', '_search'].join('')}', repo = '${['cargos', '-api'].join('')}' }`,
    ['organization namespace', 'organization service'],
  ],
  [
    'test/promptobus-driver-codex.test.mjs',
    `'${brand.toLowerCase()}-${['kai', 'ten'].join('')}-mcp'`,
    ['organization brand', 'organization tools'],
  ],
  ['test/promptobus-spawn.test.mjs', `'${['LS', '-235543'].join('')}: refresh flags'`, ['organization tracker ids']],
  [
    'test/promptobus-mcp.test.mjs',
    `repo: '${['agent', '-workspace'].join('')}/promptobus'`,
    ['organization forge group'],
  ],
  ['CHANGELOG.md', `the ${brand} host member already routes through the store door`, ['organization brand']],
  ['docs/backlog/queue/PB-1-sample.md', `The ${brand} developer workspace's task journal`, ['organization brand']],
  ['docs/archive/LOG.md', `two literal ${brand.toLowerCase()}-workspace-0a1b ids`, ['organization brand']],
  ['tarball:package/dist/store.js', `export const ${brand.toLowerCase()}Routing = {};`, ['organization brand']],
  ['test/promptobus-guard.test.mjs', `'${brand.toLowerCase()}_agents_root'`, ['organization brand']],
  ['docs/archive/LOG.md', `the ${brand.toLowerCase()}_workspace_0a1b id`, ['organization brand']],
];
const organizationMisses = organizationSamples
  .filter(([name, text, labels]) => organizationLeaks(name, text).join() !== labels.join())
  .map(([name, text]) => `${name}: ${organizationLeaks(name, text).join(', ') || '(none)'}`);
check(
  'publicity audit refuses the organization in a fixture, the changelog and a tracker record',
  organizationMisses.length === 0,
  organizationMisses.join(' · '),
);
const everyDirectory = [
  'bin/x.js',
  'lib/x.js',
  'scripts/x.mjs',
  'test/x.mjs',
  'test/fixtures/x.json',
  'docs/guides/x.md',
  'docs/backlog/x.md',
  'docs/archive/x.md',
  'README.md',
  'CHANGELOG.md',
  'tarball:package/README.md',
];
const labelSamples = [
  ['organization brand', `the ${brand} host`],
  ['organization namespace', `repos/${['loads', '_search'].join('')}/x`],
  ['organization service', `repos/x/${['cargos', '-api'].join('')}`],
  ['organization forge group', `${['agent', '-workspace'].join('')}/x`],
  ['organization tracker ids', `${['LS', '-1'].join('')}: x`],
  ['organization tools', `${['team', 'ly'].join('')}-mcp`],
];
const exemptDirectories = everyDirectory.flatMap((name) =>
  labelSamples
    .filter(([label, text]) => !organizationLeaks(name, text).includes(label))
    .map(([label]) => `${name}: ${label}`),
);
check(
  'publicity audit reads the organization under every directory alike',
  exemptDirectories.length === 0,
  exemptDirectories.join(', '),
);
const neutralSamples = [
  "{ ns = 'demo_team', repo = 'orders-api' }",
  "pkg: ['a', 'ti-agents'].join(''), gitlab: ['gitlab.a', 'ti'].join('')",
  "'tracker-mcp': { url: 'http://tracker.invalid/mcp' } · payloads-search and uploads_search · TLS-1.3",
];
const neutralHits = neutralSamples
  .map((text) => `${text}: ${organizationLeaks('test/x.mjs', text).join(', ')}`)
  .filter((line) => !line.endsWith(': '));
check(
  'publicity audit passes the fictional workspace and fragment-built detectors',
  neutralHits.length === 0,
  neutralHits.join(' · '),
);
// The tracker boundary reads packed entries: the samples are the README, skill and manifest lines
// that once shipped, and the shipped code comments and schema descriptions that carried task ids.
const manifest = (fields) => JSON.stringify({ name: 'promptobus', ...fields }, null, 2);
const trackerSamples = [
  [
    'tarball:package/README.md',
    'npm run audit\nnpm run lint:backslop\n',
    ['tracker name in a packed entry: tarball:package/README.md:2'],
  ],
  [
    'tarball:package/README.md',
    'run `npx --no-install backslop init --hooks claude` after `npm ci`.',
    ['tracker name in a packed entry: tarball:package/README.md:1'],
  ],
  [
    'tarball:package/README.md',
    'The gates are listed under `gates` in [backslop.json](https://github.com/Velklish/promptobus/blob/v0.24.0/backslop.json).',
    ['tracker name in a packed entry: tarball:package/README.md:1'],
  ],
  [
    'tarball:package/README.md',
    'Commit subjects start with the task number: `PB-N: <what was done>`.',
    ['tracker task id in a packed entry: tarball:package/README.md:1'],
  ],
  [
    'tarball:package/skills/orchestrate/SKILL.md',
    '## Not this skill\n\n- Contribution tracker: [docs/guides/contributing.md](https://github.com/Velklish/promptobus/blob/v0.24.0/docs/guides/contributing.md)\n',
    ['contributor procedure in an installed skill: tarball:package/skills/orchestrate/SKILL.md:3'],
  ],
  [
    'tarball:package/package.json',
    manifest({ scripts: { 'lint:backslop': 'npx --no-install backslop lint' } }),
    ['tracker name in a packed entry: tarball:package/package.json scripts.lint:backslop'],
  ],
  [
    'tarball:package/package.json',
    manifest({ dependencies: { backslop: '1.0.0' } }),
    ['tracker name in a packed entry: tarball:package/package.json dependencies.backslop'],
  ],
  [
    'tarball:package/lib/install.js',
    '// an install that finds one deletes it (PB-173).\n',
    ['tracker task id in a packed entry: tarball:package/lib/install.js:1'],
  ],
  [
    'tarball:package/dist/host.d.ts',
    '/** the path `install` recognises an older feed hook by (PB-161.4). */\n',
    ['tracker task id in a packed entry: tarball:package/dist/host.d.ts:1'],
  ],
  [
    'tarball:package/schemas/model-routing/catalog.schema.json',
    '"evidence": "the shipped catalog is PB-13"',
    ['tracker task id in a packed entry: tarball:package/schemas/model-routing/catalog.schema.json:1'],
  ],
  [
    'tarball:package/lib/exec.js',
    '// Resolve trace: the sealed-PATH gate reads\n// it — [contributing.md § Suite isolation](../docs/guides/contributing.md#suite-isolation).\n',
    ['unshipped contributor procedure in a packed entry: tarball:package/lib/exec.js:2'],
  ],
  [
    'tarball:package/README.md',
    'Full procedure: [docs/guides/contributing.md](https://github.com/Velklish/promptobus/blob/v0.24.0/docs/guides/contributing.md).',
    ['unshipped contributor procedure in a packed entry: tarball:package/README.md:1'],
  ],
  [
    'tarball:package/package.json',
    '{ "name": "promptobus",',
    ['unreadable manifest in a packed entry: tarball:package/package.json'],
  ],
];
const trackerMisses = trackerSamples
  .filter(([name, text, expected]) => trackerLeaks(name, text).join() !== expected.join())
  .map(([name, text]) => `${name}: ${trackerLeaks(name, text).join(', ') || '(none)'}`);
check(
  'publicity audit refuses the tracker in a packed README, installed skill, manifest, comment and schema',
  trackerMisses.length === 0,
  trackerMisses.join(' · '),
);
const trackerNeutral = [
  ['tarball:package/package.json', manifest({ devDependencies: { backslop: '1.0.0' } })],
  [
    'tarball:package/README.md',
    'Full procedure: [contributing guide](https://github.com/Velklish/promptobus/blob/v0.24.0/docs/guides/contributing.md).',
  ],
  ['tarball:package/skills/solo-review/SKILL.md', 'name each finding you filed in your tracker (with its id)'],
  ['tarball:package/skills/orchestrate/SKILL.md', '- One diff, no workers: [solo-review](../solo-review/SKILL.md)'],
  ['tarball:package/lib/x.js', "const SUBJECT = 'PB-NOTE'; // PBX-12, APB-3"],
];
const trackerHits = trackerNeutral
  .map(([name, text]) => `${name}: ${trackerLeaks(name, text).join(', ')}`)
  .filter((line) => !line.endsWith(': '));
check(
  'publicity audit passes the manifest remainder, a contributor pointer in the README and a consumer tracker',
  trackerHits.length === 0,
  trackerHits.join(' · '),
);
check(
  'the manifest remainder is the one tracker field the source manifest carries',
  MANIFEST_REMAINDER === 'devDependencies.backslop' &&
    typeof pkg.devDependencies?.backslop === 'string' &&
    Object.keys(pkg.scripts ?? {})
      .concat(Object.values(pkg.scripts ?? {}))
      .every((s) => !/backslop/i.test(s)),
  `remainder ${MANIFEST_REMAINDER}; devDependencies ${JSON.stringify(pkg.devDependencies ?? {})}`,
);
const packedSurface = publicityAudit.slice(publicityAudit.indexOf('// --- surface 2'));
const trackedSurface = publicityAudit.slice(
  publicityAudit.indexOf('// --- surface 1'),
  publicityAudit.indexOf('// --- surface 2'),
);
check(
  'publicity audit reads the tracker boundary in packed entries and not in tracked files',
  /scanTracker\('tarball:' \+ entry, text\)/.test(packedSurface) && !trackedSurface.includes('scanTracker('),
  'scanTracker must run in the packed-entry loop alone',
);
// The family named without its trailing underscore is the sample a needle ending in `_` let through.
const memoryPrefix = ['CONTEXT', '_STORE'].join('');
const originMisses = [`the ${memoryPrefix} family`, `${memoryPrefix}_STOP_GATE=0`].filter(
  (text) => !originLeaks('test/x.mjs', text).includes('origin memory service environment prefix'),
);
check(
  'publicity audit refuses the origin memory service environment prefix, with or without its underscore',
  originMisses.length === 0,
  originMisses.join(' · '),
);
// English authoring is read under every directory alike; Cyrillic passes only in a named
// snapshot or, outside the runtime paths, inside a region whose marker says why.
// english-authoring: input — the Russian review instruction a live harness script carried, and a Russian note
const RU_INSTRUCTION =
  'Пометка автора правки для ревьюера: начни свой отчёт первой строкой «${mark}» —\n' +
  'по ней автор поймёт, какую редакцию диффа ты смотрел.';
const RU_NOTE = 'пояснение';
// english-authoring: end
const authoredIn = (name, text) => authoringFindings(name, text).filter((f) => f.startsWith('Cyrillic authored text:'));
const authoringDirectories = [
  ...everyDirectory,
  'scripts/live-mixed.mjs',
  'test/scenario.mjs',
  'README.ru.md',
  'skills/orchestrate/SKILL.md',
  'schemas/v1/task.schema.json',
  'tarball:package/dist/protocol.js',
];
const unread = authoringDirectories.filter(
  (name) =>
    authoredIn(name, `const note = \`\n${RU_INSTRUCTION}\n\`;\n`).join() !== `Cyrillic authored text: ${name}:2`,
);
check(
  'publicity audit refuses a Russian review instruction under every directory',
  unread.length === 0,
  unread.join(', '),
);
const opener = ['//', 'english-authoring:'].join(' ');
const region = (reason, body) => [`${opener} input${reason}`, body, `${opener} end`].join('\n');
const regionCases = [
  ['a reasoned region excuses its Cyrillic', region(' — a deliberate input', `'${RU_NOTE}'`), []],
  [
    'Cyrillic after the region is still refused',
    `${region(' — a deliberate input', `'${RU_NOTE}'`)}\n'${RU_NOTE}'`,
    ['Cyrillic authored text: test/x.mjs:4'],
  ],
  [
    'a region without a reason is a finding',
    region('', `'${RU_NOTE}'`),
    ['english-authoring region without a reason: test/x.mjs:1'],
  ],
  [
    'a region that excuses nothing is a finding',
    region(' — a deliberate input', "'english'"),
    ['english-authoring region excuses nothing: test/x.mjs:1'],
  ],
  [
    'a region never closed is a finding',
    `${opener} input — a deliberate input\n'${RU_NOTE}'`,
    ['english-authoring region never closed: test/x.mjs:1'],
  ],
  [
    'an end without a region is a finding',
    `'english'\n${opener} end`,
    ['english-authoring end without a region: test/x.mjs:2'],
  ],
];
const regionMisses = regionCases
  .filter(([, text, expected]) => authoringFindings('test/x.mjs', text).join() !== expected.join())
  .map(([what, text]) => `${what}: ${authoringFindings('test/x.mjs', text).join(', ') || '(none)'}`);
check(
  'publicity audit excuses Cyrillic only inside a marked region that gives its reason',
  regionMisses.length === 0,
  regionMisses.join(' · '),
);
const runtimeRegion = region(' — a deliberate input', `'${RU_NOTE}'`);
const runtimeMisses = ['lib/x.js', 'src/x.ts', 'schemas/x.json', 'tarball:package/dist/x.js'].filter(
  (name) =>
    authoringFindings(name, runtimeRegion).join() !==
    [`english-authoring region in a runtime path: ${name}:1`, `Cyrillic authored text: ${name}:2`].join(),
);
check(
  'publicity audit refuses a marked region in a runtime path and still reads the Cyrillic in it',
  runtimeMisses.length === 0,
  runtimeMisses.map((name) => `${name}: ${authoringFindings(name, runtimeRegion).join(', ')}`).join(' · '),
);
const protocolSource = readFileSync(path.join(REPO, 'src', 'protocol.ts'), 'utf8');
const protocolBuilt = path.join(REPO, 'dist', 'protocol.js');
check(
  'publicity audit keeps the transliteration table and nothing more of protocol.ts',
  authoringFindings('src/protocol.ts', protocolSource).length === 0 &&
    authoredIn('src/protocol.ts', `${protocolSource}// ${RU_NOTE}\n`).length === 1 &&
    (!existsSync(protocolBuilt) ||
      authoringFindings('tarball:package/dist/protocol.js', readFileSync(protocolBuilt, 'utf8')).length === 0),
  authoringFindings('src/protocol.ts', protocolSource).join(', '),
);
const traceCard = 'docs/backlog/queue/PB-278.1-mixed-step7-delivered-after-own-send.md';
const returnedTrace = `# x\n✖ step 7: the worker closed the note and sent a second result — ${RU_NOTE}\n${RU_NOTE}\n`;
check(
  'publicity audit refuses the former trace in a live card',
  authoredIn(traceCard, returnedTrace).join() === `Cyrillic authored text: ${traceCard}:2`,
  authoringFindings(traceCard, returnedTrace).join(', '),
);
check(
  'publicity audit names a snapshot that no longer excuses anything as stale',
  staleAuthoringSnapshots(new Map([['docs/archive/LOG.md', 'history in English']])).includes('docs/archive/LOG.md') &&
    !staleAuthoringSnapshots(new Map([['docs/archive/LOG.md', RU_NOTE]])).includes('docs/archive/LOG.md'),
  staleAuthoringSnapshots(new Map([['docs/archive/LOG.md', 'history in English']])).join(', '),
);
const contributingRule = readFileSync(path.join(REPO, 'docs', 'guides', 'contributing.md'), 'utf8');
const readmeRule = readFileSync(path.join(REPO, 'README.md'), 'utf8');
check(
  'contributing guide and README hold every tracked surface to English, with no translated README',
  contributingRule.includes('**Everything the repository tracks and ships is written in English.**') &&
    contributingRule.includes('`english-authoring: input — <reason>`') &&
    !/README\.ru|exempt from the current sweep/.test(contributingRule) &&
    readmeRule.includes('Everything the repository tracks and ships is English') &&
    !/README\.ru|\[Russian\]/.test(readmeRule) &&
    !existsSync(path.join(REPO, 'README.ru.md')) &&
    !pkg.files.includes('README.ru.md'),
  'contributing, README or package.json still carry the runtime-only rule or the translated README',
);
const declaredGates = JSON.parse(readFileSync(path.join(REPO, 'backslop.json'), 'utf8')).gates.map((entry) =>
  typeof entry === 'string' ? entry : entry.command,
);
const gateStep =
  contributingRule.split('\n').find((line) => line.startsWith('4. **Gates on an unchanged tree.**')) ?? '';
const gateList = gateStep.match(/must exit 0: (.*?)\.(?: |$)/u)?.[1] ?? '';
const unlistedGates = declaredGates.filter((command) => !gateList.includes(`\`${command}\``));
check(
  'the contributing guide lists every declared gate the README points to',
  declaredGates.length > 0 &&
    unlistedGates.length === 0 &&
    readmeRule.includes('every gate the contributing guide lists exits 0'),
  `unlisted: ${unlistedGates.join(', ') || '(none)'}`,
);
check(
  'publicity audit derives its root through import.meta.url',
  /path\.dirname\(fileURLToPath\(import\.meta\.url\)\)/.test(publicityAudit),
  'audit-public.mjs must use path.dirname(fileURLToPath(import.meta.url))',
);
const rawAuditLaunches = [...publicityAudit.matchAll(/\bexecFileSync\(\s*['"](npm|tar)['"]/g)].map((match) => match[1]);
check(
  'publicity audit launches npm and tar through the shared process runner',
  rawAuditLaunches.length === 0 &&
    /\brun\(\s*['"]npm['"]/.test(publicityAudit) &&
    /\brun\(\s*['"]tar['"]/.test(publicityAudit),
  rawAuditLaunches.length ? `raw launchers: ${rawAuditLaunches.join(', ')}` : 'missing run() launchers',
);
const failingNpmDir = path.join(SB, 'failing-audit-bin');
mkdirSync(failingNpmDir);
const npmFailure = process.platform === 'win32' ? path.join(failingNpmDir, 'npm.cmd') : path.join(failingNpmDir, 'npm');
writeFileSync(
  npmFailure,
  process.platform === 'win32'
    ? ['@echo off', 'exit /b 17', ''].join('\r\n')
    : '#!/usr/bin/env node\nprocess.exit(17);\n',
);
if (process.platform !== 'win32') chmodSync(npmFailure, 0o755);
const failingAudit = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'audit-public.mjs')], {
  cwd: REPO,
  encoding: 'utf8',
  env: {
    ...env,
    [PATH_KEY]: `${failingNpmDir}${path.delimiter}${env[PATH_KEY] ?? ''}`,
  },
});
const failureOutput = `${failingAudit.stdout ?? ''}${failingAudit.stderr ?? ''}`;
check(
  'publicity audit refuses a failed build',
  failingAudit.status !== 0 && failureOutput.includes('npm run build failed'),
  failureOutput.slice(-400),
);
// The overview writes the version out by hand and says it moves only with a release
// (PB-20.2): this is the gate that line said it did not have. Both READMEs and the
// install guide had drifted a whole minor version before anything noticed.
const overview = readFileSync(path.join(REPO, 'docs', 'reference', '01-overview.md'), 'utf8');
const overviewVersion = overview.match(/Version in `package\.json` is `([^`]+)`/)?.[1] ?? null;
check(
  'docs/reference/01-overview.md names the version package.json carries',
  overviewVersion === pkg.version,
  `overview says ${overviewVersion}, package.json says ${pkg.version}`,
);
const changelog = readFileSync(path.join(REPO, 'CHANGELOG.md'), 'utf8');
const firstReleaseHeading = changelog.match(/^## \[(\d+\.\d+\.\d+)\]\s+(?:-|—)\s+([^\r\n]+)$/m);
const changelogVersion = firstReleaseHeading?.[1] ?? null;
const changelogDate = firstReleaseHeading?.[2] ?? null;
check(
  'CHANGELOG first release heading names package version and a date',
  changelogVersion === pkg.version && /^\d{4}-\d{2}-\d{2}$/.test(changelogDate ?? ''),
  `CHANGELOG says ${changelogVersion ?? 'none'} — ${changelogDate ?? 'none'}, package.json says ${pkg.version}`,
);
const exactTag = run('git', ['describe', '--exact-match', '--tags', 'HEAD'], {
  cwd: REPO,
  encoding: 'utf8',
});
const tagName = exactTag.status === 0 ? exactTag.stdout.trim() : null;
check(
  'exact git tag matches package version when HEAD has one',
  exactTag.status !== 0 || tagName === `v${pkg.version}`,
  exactTag.status === 0 ? `tag ${tagName}, package.json says ${pkg.version}` : 'HEAD is not exactly tagged',
);
const workflow = readFileSync(path.join(REPO, '.github', 'workflows', 'ci.yml'), 'utf8');
const astGrepVersion = workflow.match(/^\s+run: npm install -g @ast-grep\/cli@(\d+\.\d+\.\d+)$/m)?.[1] ?? null;
check(
  'CI pins ast-grep to an exact version',
  astGrepVersion === '0.45.3',
  `CI says ${astGrepVersion ?? 'no exact version'}, wanted 0.45.3`,
);
// The pin gate checks the devDependency; this check covers CI's use of that installation.
const installedBackslop = 'npx --no-install backslop';
check(
  'CI initializes and lints with the installed backslop, and no package script calls it',
  workflow.includes(`run: ${installedBackslop} init --hooks claude`) &&
    workflow.includes(`run: ${installedBackslop} lint`) &&
    !Object.values(pkg.scripts ?? {}).some((script) => script.includes(installedBackslop)),
  `package scripts: ${JSON.stringify(pkg.scripts ?? {})}`,
);
const buildStep = workflow.match(/^\s+- name: Build\n\s+run: npm run build$/m);
const testStep = workflow.indexOf('- name: Test');
check(
  'CI names the build before the test step',
  buildStep !== null && testStep >= 0 && buildStep.index < testStep,
  'the workflow must run npm run build before Test',
);
const nodeMatrix =
  workflow
    .match(/^\s+node:\s*\[([^\]]+)\]$/m)?.[1]
    ?.split(',')
    .map((major) => Number(major.trim()))
    .filter(Number.isInteger) ?? [];
check(
  'CI covers the declared Node 26 minimum',
  nodeMatrix.length === 1 && nodeMatrix[0] === 26 && pkg.engines?.node === '>=26',
  `Node matrix: ${nodeMatrix.join(', ') || 'none'}; package engines: ${pkg.engines?.node ?? 'none'}`,
);
check(
  'CI does not duplicate package tarball coverage',
  !/^\s+- name: Pack dry-run$/m.test(workflow) && !/^\s+run: npm pack --dry-run$/m.test(workflow),
  'remove the standalone Pack dry-run step; package tests already pack and install the tarball',
);
const runtimeDeps = ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies'].flatMap(
  (field) => Object.keys(pkg[field] ?? {}),
);
check('package has no runtime dependencies', runtimeDeps.length === 0, runtimeDeps.join(', '));
check(
  'package.json declares ./host and ./hooks entry points',
  Boolean(pkg.exports?.['./host']) && Boolean(pkg.exports?.['./hooks']),
  JSON.stringify(pkg.exports ?? {}),
);

const leaked = files.filter(
  (f) =>
    f.startsWith('src/') ||
    f.startsWith('test/') ||
    /^tsconfig.*\.json$/.test(f) ||
    (/^(lib|bin)\/.+\.ts$/.test(f) && !f.endsWith('.d.ts')),
);
check('tarball does not include source, tests, or tsconfig', packed.ok && leaked.length === 0, leaked.join(', '));

const target = path.join(SB, 'install');
mkdirSync(target);
const tgz = packed.filename;
check('npm pack produced a tarball', packed.ok && !!tgz && existsSync(path.join(packDir, tgz)), packed.detail);

const installed = tgz
  ? npm(['install', '--no-audit', '--no-fund', '--ignore-scripts', '--offline', path.join(packDir, tgz)], target)
  : { status: 1, stderr: 'tarball was not built' };
const installedPkg = path.join(target, 'node_modules', 'promptobus');
const entry = path.join(installedPkg, 'dist', 'index.js');
const targetModules = path.join(target, 'node_modules');
const strangers = existsSync(targetModules)
  ? readdirSync(targetModules).filter((n) => !n.startsWith('.') && n !== 'promptobus')
  : ['no node_modules'];
check(
  'the tarball installs without the reference validator or compiler',
  installed.status === 0 && strangers.length === 0,
  installed.status === 0 ? strangers.join(', ') : why(installed),
);
check(
  'installed tree has no package source or tests',
  existsSync(installedPkg) &&
    !existsSync(path.join(installedPkg, 'src')) &&
    !existsSync(path.join(installedPkg, 'test')),
  installedPkg,
);

// A project hook record is kept only by the repository's own trust declaration: in the installed
// package a tracker config naming its cli trusts nothing, and no runtime file names that tracker.
const TRACKER_CLI = 'npx --no-install backslop';
const trackerProject = path.join(SB, 'tracker-project');
mkdirSync(trackerProject);
writeFileSync(path.join(trackerProject, 'backslop.json'), `${JSON.stringify({ cli: TRACKER_CLI })}\n`);
const trackerRecord = (event) => ({
  hooks: [{ type: 'command', command: `${TRACKER_CLI} hook ${event} --harness codex` }],
});
const trackerHooks = JSON.stringify({
  hooks: { SessionStart: [trackerRecord('session-start')], Stop: [trackerRecord('stop')] },
});
const installedHookRule = path.join(installedPkg, 'lib', 'project-hooks.js');
const trackerJudged = existsSync(installedHookRule)
  ? spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const { judgeHookRecords } = await import(${JSON.stringify(pathToFileURL(installedHookRule).href)});` +
          `process.stdout.write(JSON.stringify(judgeHookRecords(${JSON.stringify(trackerHooks)}, ` +
          `${JSON.stringify(trackerProject)}, 'codex')));`,
      ],
      { encoding: 'utf8' },
    )
  : { status: 1, stdout: '', stderr: `missing ${installedHookRule}` };
let trackerVerdict = null;
try {
  trackerVerdict = JSON.parse(trackerJudged.stdout);
} catch {
  // The check below names the child process output when it could not return JSON.
}
check(
  'installed package refuses tracker hook records that only a tracker config names',
  trackerJudged.status === 0 && trackerVerdict?.accepted?.length === 0 && trackerVerdict?.refused?.length === 2,
  trackerJudged.stdout || why(trackerJudged),
);
const runtimeFiles = ['bin', 'dist', 'lib']
  .flatMap((dir) => {
    const abs = path.join(installedPkg, dir);
    return existsSync(abs) ? readdirSync(abs, { recursive: true }).map((rel) => path.join(dir, String(rel))) : [];
  })
  .filter((rel) => statSync(path.join(installedPkg, rel)).isFile());
const namesTracker = runtimeFiles.filter((rel) =>
  readFileSync(path.join(installedPkg, rel), 'utf8').includes('backslop'),
);
check(
  'installed runtime files name no development tracker',
  runtimeFiles.length > 0 && namesTracker.length === 0,
  namesTracker.join(', ') || `${runtimeFiles.length} files`,
);
// What a consumer receives, every text file of it, judged by the audit's own tracker boundary.
const installedTexts = existsSync(installedPkg)
  ? readdirSync(installedPkg, { recursive: true })
      .map((rel) => String(rel).split(path.sep).join('/'))
      .filter(
        (rel) =>
          statSync(path.join(installedPkg, rel)).isFile() && isTextContent(readFileSync(path.join(installedPkg, rel))),
      )
  : [];
const installedLeaks = installedTexts.flatMap((rel) =>
  trackerLeaks(`tarball:package/${rel}`, readFileSync(path.join(installedPkg, rel), 'utf8')),
);
check(
  'the installed package carries no tracker name, task id or contributor procedure',
  installedTexts.includes('package.json') &&
    installedTexts.includes('skills/orchestrate/SKILL.md') &&
    installedLeaks.length === 0,
  installedLeaks.join(' · ') || `${installedTexts.length} text files`,
);

// The exports map is the list: a pattern key resolves through one concrete file under it, and a
// pattern key with no sample stays a pattern, which the install probe below refuses to resolve.
const exportKeys = Object.keys(pkg.exports ?? {});
const specifierOf = (key) => (key === '.' ? 'promptobus' : `promptobus/${key.slice(2)}`);
const PATTERN_SAMPLES = { './schemas/*': 'promptobus/schemas/v1/task.schema.json' };
const exportedSpecifiers = exportKeys.map((key) => PATTERN_SAMPLES[key] ?? specifierOf(key));
const readme = readFileSync(path.join(REPO, 'README.md'), 'utf8');
const librarySection = readme.split('\n## Library\n')[1]?.split('\n## ')[0] ?? '';
const libraryRows = [...librarySection.matchAll(/^\| `(promptobus[^`]*)` \|/gm)].map((m) => m[1]).sort();
const exportRows = exportKeys.map(specifierOf).sort();
check(
  'README Library table names every exports key and nothing else',
  librarySection !== '' && JSON.stringify(libraryRows) === JSON.stringify(exportRows),
  `table: ${libraryRows.join(', ')} · exports: ${exportRows.join(', ')}`,
);
const entrySection = overview.split('\n## Entry points\n')[1]?.split(/\n#{2,3} /)[0] ?? '';
const entryKeys = [...entrySection.matchAll(/→ `(\.\/[^`]*|\.)`/g)].map((m) => m[1]).sort();
check(
  '01-overview Entry points table maps a source to every exports key and nothing else',
  entrySection !== '' && JSON.stringify(entryKeys) === JSON.stringify([...exportKeys].sort()),
  `table: ${entryKeys.join(', ')} · exports: ${[...exportKeys].sort().join(', ')}`,
);
const specifierProbe =
  installed.status === 0
    ? spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
    import { readFile } from 'node:fs/promises';

    const specifiers = ${JSON.stringify(exportedSpecifiers)};
    const results = [];
    for (const specifier of specifiers) {
      try {
        const resolved = import.meta.resolve(specifier);
        if (specifier.endsWith('.json')) {
          JSON.parse(await readFile(new URL(resolved), 'utf8'));
        } else {
          const module = await import(specifier);
          if (specifier === 'promptobus'
            && (module.PACKAGE_NAME !== 'promptobus' || module.PROTOCOL_VERSION !== 1)) {
            throw new Error('root exports do not identify promptobus protocol 1');
          }
          if (specifier === 'promptobus/driver' && typeof module.createRegistry !== 'function') {
            throw new Error('driver factory createRegistry is missing');
          }
          if (specifier === 'promptobus/host' && typeof module.isPromptobusHost !== 'function') {
            throw new Error('host export isPromptobusHost is missing');
          }
          if (specifier === 'promptobus/hooks' && typeof module.planPromptobusHooks !== 'function') {
            throw new Error('hook planner planPromptobusHooks is missing');
          }
          if (specifier === 'promptobus/integration' && typeof module.planHookInstall !== 'function') {
            throw new Error('install planner planHookInstall is missing');
          }
          if (specifier === 'promptobus/telemetry'
            && (typeof module.telemetryStats !== 'function'
              || typeof module.telemetrySummary !== 'function')) {
            throw new Error('telemetry summary exports are missing');
          }
        }
        results.push({ specifier, ok: true });
      } catch (error) {
        results.push({
          specifier,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    process.stdout.write(JSON.stringify(results));
  `,
        ],
        { cwd: target, encoding: 'utf8', env },
      )
    : { status: 1, stdout: '', stderr: 'tarball was not installed' };
let resolvedSpecifiers = [];
try {
  resolvedSpecifiers = JSON.parse(specifierProbe.stdout);
} catch {
  // The check below names the child process output when it could not return JSON.
}
for (const specifier of exportedSpecifiers) {
  const result = resolvedSpecifiers.find((entry) => entry.specifier === specifier);
  check(
    `installed package specifier ${specifier} resolves through exports`,
    specifierProbe.status === 0 && result?.ok === true,
    result?.error || why(specifierProbe),
  );
}

const probe = existsSync(entry)
  ? spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `const m = await import(${JSON.stringify(pathToFileURL(entry).href)});` +
          'process.stdout.write(`${m.PACKAGE_NAME} ${m.PROTOCOL_VERSION}`);',
      ],
      { encoding: 'utf8' },
    )
  : { stdout: '', stderr: `missing ${entry}` };
check(
  'package imports from the installed tree',
  probe.stdout.trim() === 'promptobus 1',
  `${probe.stdout.trim()} ${why(probe)}`,
);

// Each operation a host integration takes from the package, run by a consumer fixture from the
// installed tree through public specifiers; the expected values come from the packed copy's modules.
const copyLib = (rel) => import(pathToFileURL(path.join(COPY_ROOT, 'lib', rel)).href);
const [copyContract, copyDrivers, copyStatus, copyWorktree, copyInstall, copyCli] = await Promise.all(
  ['contract.js', 'drivers.js', 'status.js', 'worktree.js', 'install.js', 'cli.js'].map(copyLib),
);
const PRIVATE_SPECIFIERS = [
  'lib/contract.js',
  'lib/drivers.js',
  'lib/status.js',
  'lib/worktree.js',
  'lib/install.js',
  'lib/integration.js',
  'lib/model-routing/validate.js',
  'lib/model-routing/cache.js',
  'lib/models.js',
  'dist/index.js',
  'package.json',
  'lib/root-launch.js',
  'lib/root-admission.js',
  'lib/root-native.js',
  'lib/launch-exec.js',
  'lib/standalone-root.js',
  'lib/standalone-root-state.js',
  'lib/root-process.js',
  'lib/native-admission.js',
  'lib/bb-host.js',
].map((rel) => `promptobus/${rel}`);
const INTEGRATION_NAMES = [
  'BRANCH_CHANGED_MARK',
  'DRIVER_DECLARATIONS',
  'DRIVER_DECLARATIONS_V2',
  'INSTALL_TARGETS',
  'KNOCK_TEXT_MAX',
  'MAILBOX_UNREAD_MARK',
  'PACKAGE_VERSION',
  'PROMPTOBUS_TOOLS',
  'PROTOCOL_VERSIONS',
  'PRUNE_DEFAULT_DAYS',
  'SKILL_OWNERSHIP_MARKER',
  'WORKTREE_BRANCH_TEMPLATE',
  'applyGitExclude',
  'approveCodexRootProfile',
  'approveStandaloneRootProfile',
  'checkWake',
  'inspectGitExclude',
  'inspectInstallRootOwnership',
  'inspectStoreMigrationState',
  'npmCiCommand',
  'packageSkills',
  'planHookInstall',
  'planHookIntents',
  'routingDiagnosis',
  'withInstallRootOwnership',
];
const hostReference = readFileSync(path.join(REPO, 'docs', 'reference', '02-host.md'), 'utf8');
const integrationTable = hostReference.split('\n## The host integration entry point\n')[1]?.split('\n### ')[0] ?? '';
const undocumented = INTEGRATION_NAMES.filter(
  (name) =>
    !new RegExp(`^\\| \`${name}[\`(]`, 'm').test(integrationTable) && !integrationTable.includes(`, \`${name}\``),
);
check(
  '02-host names every host integration export in its table',
  integrationTable !== '' && undocumented.length === 0,
  undocumented.join(', ') || 'section not found',
);
const fixtureSandbox = path.join(SB, 'host-integration');
const fixtureHome = makeServiceTestDirectory('pb-host-consumer-');
process.on('exit', () => rmSync(fixtureHome, { recursive: true, force: true }));
const fixtureInput = path.join(SB, 'host-integration.json');
writeFileSync(
  fixtureInput,
  JSON.stringify({
    sandbox: fixtureSandbox,
    expected: {
      version: pkg.version,
      printed: {
        PROMPTOBUS_TOOLS: copyContract.PROMPTOBUS_TOOLS,
        PROTOCOL_VERSIONS: copyContract.PROTOCOL_VERSIONS,
        PRUNE_DEFAULT_DAYS: copyContract.PRUNE_DEFAULT_DAYS,
        KNOCK_TEXT_MAX: copyContract.KNOCK_TEXT_MAX,
        MAILBOX_UNREAD_MARK: copyStatus.MAILBOX_UNREAD_MARK,
        BRANCH_CHANGED_MARK: copyWorktree.BRANCH_CHANGED_MARK,
        WORKTREE_BRANCH_TEMPLATE: copyWorktree.WORKTREE_BRANCH_TEMPLATE,
        npmCiCommand: copyWorktree.npmCiCommand(),
      },
      busServer: copyContract.PROMPTOBUS_SERVER,
      drivers: {
        fallback: 'claude',
        drivers: Object.fromEntries(
          Object.entries(copyDrivers.REGISTRY.drivers).map(([harness, driver]) => [
            harness,
            { id: driver.id, capabilities: driver.capabilities, options: driver.options },
          ]),
        ),
      },
      installTargets: copyInstall.INSTALL_TARGETS,
      skills: readdirSync(path.join(COPY_ROOT, 'skills')).sort(),
      commands: copyCli.COMMANDS,
      names: INTEGRATION_NAMES,
      privateSpecifiers: PRIVATE_SPECIFIERS,
    },
  }),
);
const HOST_INTEGRATION_VERDICTS = 21;
const runtimeFixture = path.join(target, 'consumer.mjs');
cpSync(path.join(here, 'fixtures', 'host-integration', 'consumer.mjs'), runtimeFixture);
const fixtureEnv = { ...env, HOME: fixtureHome, USERPROFILE: fixtureHome };
delete fixtureEnv.PROMPTOBUS_SERVICE_HOME;
const fixtureRun =
  installed.status === 0
    ? spawnSync(process.execPath, [runtimeFixture, fixtureInput], {
        cwd: target,
        encoding: 'utf8',
        env: fixtureEnv,
      })
    : { status: 1, stdout: '', stderr: 'tarball was not installed' };
let fixtureVerdicts = [];
try {
  fixtureVerdicts = JSON.parse(fixtureRun.stdout);
} catch {
  // The check below names the child process output when it could not return JSON.
}
check(
  `host integration fixture ran all ${HOST_INTEGRATION_VERDICTS} operations from the installed tree`,
  fixtureRun.status === 0 && fixtureVerdicts.length === HOST_INTEGRATION_VERDICTS,
  `${fixtureVerdicts.length} verdicts · ${why(fixtureRun)}`,
);
for (const v of fixtureVerdicts) check(v.name, v.ok, v.detail);

// The same fixture's typed half: the `types` condition resolves and the declarations hold against dist.
const typedFixture = path.join(target, 'consumer.ts');
cpSync(path.join(here, 'fixtures', 'host-integration', 'consumer.ts'), typedFixture);
writeFileSync(
  path.join(target, 'tsconfig.json'),
  `${JSON.stringify({
    compilerOptions: {
      target: 'es2023',
      lib: ['es2023'],
      module: 'nodenext',
      moduleResolution: 'nodenext',
      strict: true,
      noEmit: true,
      types: ['node'],
      typeRoots: [path.join(REPO, 'node_modules', '@types')],
      skipLibCheck: false,
    },
    files: ['consumer.ts'],
  })}\n`,
);
const typed =
  installed.status === 0
    ? spawnSync(process.execPath, [path.join(DEPS, 'bin', 'tsc'), '-p', path.join(target, 'tsconfig.json')], {
        cwd: target,
        encoding: 'utf8',
        env,
      })
    : { status: 1, stdout: '', stderr: 'tarball was not installed' };
check(
  'host integration: TypeScript verifies the exact exported names and their declared types',
  typed.status === 0,
  why(typed),
);

const invalidRuntime = path.join(COPY_ROOT, 'lib', 'type-error.ts');
let invalidBuild = { status: 1, stderr: 'the clean build failed' };
try {
  if (built.status === 0) {
    writeFileSync(
      invalidRuntime,
      'export const invalidRuntime: string = 1;\n' + 'export function untypedRuntime(value) { return value; }\n',
    );
    invalidBuild = npm(['run', 'build'], COPY_ROOT);
  }
  check(
    'runtime type errors fail the build',
    built.status === 0 &&
      invalidBuild.status !== 0 &&
      /type-error\.ts[^\n]*TS2322/.test(`${invalidBuild.stdout}\n${invalidBuild.stderr}`) &&
      /type-error\.ts[^\n]*TS7006/.test(`${invalidBuild.stdout}\n${invalidBuild.stderr}`),
    why(invalidBuild),
  );
  check(
    'runtime type errors do not emit JavaScript or declarations',
    built.status === 0 &&
      !existsSync(invalidRuntime.replace(/\.ts$/, '.js')) &&
      !existsSync(invalidRuntime.replace(/\.ts$/, '.d.ts')),
    'the invalid runtime source must have no emitted counterpart',
  );
} finally {
  rmSync(invalidRuntime, { force: true });
}
