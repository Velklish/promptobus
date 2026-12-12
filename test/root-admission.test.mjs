import './home.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { spawn } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStandaloneHost } from '../dist/host-index.js';
import { createRootAdmission } from '../lib/root-admission.js';
import {
  contained,
  readPrivate,
  requireProcess,
  runtimeIdentity,
  servicePaths,
  writePrivate,
} from '../lib/service-state.js';
import { makeSandbox, writeHostConfig } from './sandbox.mjs';

test(
  'root approval and realization serialize exact generations across processes',
  {
    skip: !['darwin', 'linux'].includes(process.platform) && 'This platform has no implemented process-birth observer',
  },
  async (t) => {
    const base = realpathSync(makeSandbox('promptobus-root-admission-'));
    const root = path.join(base, 'workspace'),
      nativeStore = path.join(base, 'native-store');
    mkdirSync(root);
    mkdirSync(nativeStore);
    writeHostConfig(root, { tools: [] });
    const host = createStandaloneHost({ cwd: root });
    const env = { ...process.env, PROMPTOBUS_SERVICE_HOME: path.join(base, 'private') };
    const owner = createRootAdmission(host, { env });
    const paths = servicePaths(host, env);
    const directory = path.join(paths.directory, 'root-admission');
    const stateFile = path.join(directory, 'state.json');
    const generation = { nativeThreadId: 'native-root-one', appServer: requireProcess(), nonce: 'generation-one' };
    const request = { profileId: 'ordinary', nativeStore, generation };
    const eligible = (bbThreadId) => ({ complete: true, eligibility: 'eligible', bbThreadId });
    let lookups = 0,
      realizations = 0;
    const lookup = async () => {
      lookups += 1;
      return eligible('thr_root_one');
    };
    const realize = async (proof) => {
      realizations += 1;
      return proof.bbThreadId;
    };
    async function refusal(fn) {
      try {
        await fn();
        return '';
      } catch (error) {
        return error.message;
      }
    }
    const fresh = (name) => {
      const isolatedEnv = { ...env, PROMPTOBUS_SERVICE_HOME: path.join(base, name) };
      return {
        owner: createRootAdmission(host, { env: isolatedEnv }),
        env: isolatedEnv,
        state: path.join(servicePaths(host, isolatedEnv).directory, 'root-admission', 'state.json'),
      };
    };
    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    async function until(predicate) {
      const deadline = Date.now() + 10000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error('Root admission fixture timed out');
        await wait(20);
      }
    }
    const actors = [];
    const childPrelude = `import {existsSync,writeFileSync} from 'node:fs';
import {createStandaloneHost} from ${JSON.stringify(pathToFileURL(path.resolve('dist/host-index.js')).href)};
import {createRootAdmission} from ${JSON.stringify(pathToFileURL(path.resolve('lib/root-admission.js')).href)};
const owner=createRootAdmission(createStandaloneHost({cwd:${JSON.stringify(root)}}),{env:${JSON.stringify(env)}});
const wait=async predicate=>{const end=Date.now()+10000;while(!predicate()){if(Date.now()>end)throw Error('child timeout');await new Promise(resolve=>setTimeout(resolve,20))}};
`;
    function actor(source, prefix = childPrelude) {
      const child = spawn(process.execPath, ['--input-type=module', '-e', prefix + source], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      const done = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal, output })));
      actors.push(child);
      return { child, done };
    }
    try {
      assert.ok(
        !!(await refusal(() => owner.realizeRoot(request, lookup, realize))) && lookups === 0 && realizations === 0,
        'a private native store without explicit approval refuses before lookup or realization',
      );

      await owner.approveProfile({ id: 'ordinary', nativeStore });
      const approvedBytes = readFileSync(stateFile, 'utf8');
      await owner.approveProfile({ id: 'ordinary', nativeStore });
      assert.equal(
        readFileSync(stateFile, 'utf8'),
        approvedBytes,
        'an explicit profile ID is idempotent for its exact canonical scope',
      );

      const storeAlias = path.join(base, 'native-alias');
      symlinkSync(nativeStore, storeAlias);
      await owner.approveProfile({ id: 'ordinary', nativeStore: storeAlias });
      assert.equal(
        readFileSync(stateFile, 'utf8'),
        approvedBytes,
        'account store aliases resolve to the same approved canonical profile',
      );

      const otherRuntime = createRootAdmission({ ...host, version: `${host.version}-other` }, { env });
      assert.ok(
        !!(await refusal(() => otherRuntime.realizeRoot(request, lookup, realize))) &&
          lookups === 0 &&
          realizations === 0 &&
          !!(await refusal(() => otherRuntime.approveProfile({ id: 'ordinary', nativeStore }))),
        'another runtime cannot reuse the approved profile or reach either root callback',
      );

      const alternateStore = path.join(base, 'alternate-store');
      mkdirSync(alternateStore);
      assert.ok(
        !!(await refusal(() => owner.approveProfile({ id: 'ordinary', nativeStore: alternateStore }))),
        'reusing an approved ID with another account store refuses',
      );

      for (const [label, changed] of [
        ['path-shaped profile ID', { profileId: '../ordinary' }],
        ['another native account store', { nativeStore: alternateStore }],
        ['malformed native generation', { generation: { ...generation, nonce: '' } }],
      ]) {
        await t.test(`changed ${label} is not the approved scope`, async () => {
          const before = [lookups, realizations];
          const denied = await refusal(() => owner.realizeRoot({ ...request, ...changed }, lookup, realize));
          assert.ok(
            !!denied && before[0] === lookups && before[1] === realizations,
            `${label} refuses without callbacks` + ' — ' + denied,
          );
        });
      }
      assert.ok(
        contained(paths.base, directory) &&
          !contained(root, directory) &&
          (statSync(directory).mode & 0o077) === 0 &&
          (statSync(stateFile).mode & 0o077) === 0,
        'profile and exclusion records stay under the service private tree with private modes',
      );

      assert.ok(
        readPrivate(stateFile).root === paths.root &&
          readPrivate(stateFile).home === paths.home &&
          readPrivate(stateFile).profiles[0].runtime === runtimeIdentity(host) &&
          readPrivate(stateFile).profiles[0].nativeStore === nativeStore,
        'the approved profile records canonical workspace store runtime and native account store',
      );

      for (const result of [
        null,
        {},
        { complete: false, eligibility: 'eligible', bbThreadId: 'thr_root_one' },
        { complete: true, eligibility: 'managed', bbThreadId: 'thr_root_one' },
        { complete: true, eligibility: 'ambiguous', bbThreadId: 'thr_root_one' },
        eligible(' thr_root_one'),
        { ...eligible('thr_root_one'), bbThreadId: ['thr_root_one', 'thr_root_two'] },
      ]) {
        const before = realizations;
        assert.ok(
          !!(await refusal(() => owner.realizeRoot(request, async () => result, realize))) && realizations === before,
          `incomplete or ineligible authoritative lookup ${JSON.stringify(result)} refuses realization`,
        );
      }
      assert.ok(
        !!(await refusal(() =>
          owner.realizeRoot(
            request,
            async () => {
              throw new Error('authoritative lookup unavailable');
            },
            realize,
          ),
        )) && realizations === 0,
        'unavailable authoritative lookup refuses realization',
      );

      assert.ok(
        !!(await refusal(() => owner.realizeRoot(request, lookup, realize))) && realizations === 0,
        'an approved correspondence without known native genesis remains refused',
      );

      const seedKnown = (targetEnv, known = generation, bbThreadId = 'thr_root_one') => {
        const target = servicePaths(host, targetEnv),
          file = path.join(target.directory, 'native-admission.json'),
          ledger = readPrivate(file);
        writePrivate(file, {
          ...ledger,
          bindings: [
            ...ledger.bindings,
            {
              harness: 'codex',
              nativeStore,
              nativeId: known.nativeThreadId,
              source: 'bb',
              runtime: runtimeIdentity(host),
              ownerKey: bbThreadId,
              process: known.appServer,
              nonce: known.nonce,
              profile: 'ordinary',
            },
          ],
        });
      };
      // These owner-transaction cases start from a fixture-seeded known binding.
      seedKnown(env);
      assert.ok(
        (await owner.realizeRoot(request, lookup, realize)) === 'thr_root_one' && realizations === 1,
        'an approved complete eligible correspondence runs owner realization',
      );

      await owner.realizeRoot(request, lookup, realize);
      assert.ok(
        readPrivate(stateFile).roots.length === 1 && realizations === 2,
        'the same admitted native generation is idempotent',
      );

      assert.ok(
        !!(await refusal(() => owner.realizeRoot(request, async () => eligible('thr_other'), realize))) &&
          realizations === 2,
        'an admitted native generation cannot change its BB correspondence',
      );

      const queryEntered = path.join(base, 'query-entered'),
        releaseQuery = path.join(base, 'release-query');
      const realizeEntered = path.join(base, 'realize-entered'),
        releaseRealize = path.join(base, 'release-realize');
      const managedStarted = path.join(base, 'managed-started'),
        managedPublished = path.join(base, 'managed-published');
      const concurrentGeneration = {
        ...generation,
        nativeThreadId: 'native-root-concurrent',
        nonce: 'concurrent-root',
      };
      seedKnown(env, concurrentGeneration, 'thr_concurrent_root');
      const rootActor =
        actor(`await owner.realizeRoot(${JSON.stringify({ ...request, generation: concurrentGeneration })},async()=>{
writeFileSync(${JSON.stringify(queryEntered)},'entered');await wait(()=>existsSync(${JSON.stringify(releaseQuery)}));
return {complete:true,eligibility:'eligible',bbThreadId:'thr_concurrent_root'}},async()=>{
writeFileSync(${JSON.stringify(realizeEntered)},'entered');await wait(()=>existsSync(${JSON.stringify(releaseRealize)}));});`);
      await until(() => existsSync(queryEntered));
      const managedActor = actor(`writeFileSync(${JSON.stringify(managedStarted)},'started');
await owner.beginManagedLaunch('concurrent-launch');writeFileSync(${JSON.stringify(managedPublished)},'published');`);
      await until(() => existsSync(managedStarted));
      await wait(100);
      assert.ok(
        !existsSync(managedPublished) && readPrivate(stateFile).managed.length === 0,
        'a concurrent managed begin waits while the negative lookup holds the canonical lock',
      );

      writeFileSync(releaseQuery, 'continue');
      await until(() => existsSync(realizeEntered));
      assert.ok(
        !existsSync(managedPublished) &&
          readPrivate(stateFile).managed.length === 0 &&
          readPrivate(stateFile).roots.some((value) => value.bbThreadId === 'thr_concurrent_root'),
        'managed publication cannot occur between the negative lookup and root realization commit',
      );

      writeFileSync(releaseRealize, 'continue');
      const rootResult = await rootActor.done,
        managedResult = await managedActor.done;
      assert.ok(
        rootResult.code === 0 && managedResult.code === 0 && existsSync(managedPublished),
        'both real processes complete after root commit releases the lock',
      );

      const beforeIntent = realizations;
      assert.ok(
        !!(await refusal(() => owner.realizeRoot(request, lookup, realize))) && realizations === beforeIntent,
        'a persisted intent denies root realization before a BB thread exists',
      );

      assert.ok(
        !!(await refusal(() => owner.beginManagedLaunch('concurrent-launch'))),
        'duplicate managed begin refuses instead of authorizing another provider spawn',
      );

      await owner.completeManagedLaunch('concurrent-launch', 'thr_managed');
      const completeBytes = readFileSync(stateFile, 'utf8');
      await owner.completeManagedLaunch('concurrent-launch', 'thr_managed');
      assert.equal(
        readFileSync(stateFile, 'utf8'),
        completeBytes,
        'managed completion is idempotent for one exact intent and BB thread',
      );

      for (const phase of ['preparation', 'starting', 'ready', 'orphan', 'archived']) {
        await t.test(`permanent exclusion during ${phase} retains evidence`, async () => {
          const excluded = fresh(`excluded-${phase}`);
          await excluded.owner.approveProfile({ id: 'ordinary', nativeStore });
          await excluded.owner.beginManagedLaunch('managed-phase');
          await excluded.owner.completeManagedLaunch('managed-phase', 'thr_managed');
          assert.ok(
            !!(await refusal(() =>
              excluded.owner.realizeRoot(
                { ...request, generation: { ...generation, nonce: `later-${phase}` } },
                async () => ({ ...eligible('thr_managed'), phase }),
                realize,
              ),
            )) && realizations === beforeIntent,
            `permanent exclusion ignores claimed ${phase} phase in a later native generation`,
          );
        });
      }
      assert.ok(
        !!(await refusal(() => owner.completeManagedLaunch('concurrent-launch', 'thr_replacement'))),
        'a completed intent cannot be rebound to another BB thread',
      );

      await owner.beginManagedLaunch('root-adoption');
      assert.ok(
        !!(await refusal(() => owner.completeManagedLaunch('root-adoption', 'thr_root_one'))) &&
          readPrivate(stateFile).managed.some((value) => value.id === 'root-adoption' && value.bbThreadId === null),
        'managed completion refuses adoption of an already admitted root and retains its intent',
      );

      await t.test('a crashed realization cannot be reused by another profile', async () => {
        const crashed = fresh('crashed');
        await crashed.owner.approveProfile({ id: 'ordinary', nativeStore });
        const crashActor = actor(
          `await owner.beginManagedLaunch('crash-launch');process.exit(23);`,
          childPrelude.replace(JSON.stringify(env), JSON.stringify(crashed.env)),
        );
        const crashResult = await crashActor.done;
        assert.ok(
          crashResult.code === 23 &&
            !!(await refusal(() => crashed.owner.realizeRoot(request, lookup, realize))) &&
            readPrivate(crashed.state).managed[0].bbThreadId === null,
          'a process crash after intent persistence retains a global exclusion',
        );

        const otherProfile = { ...request, profileId: 'second', nativeStore: alternateStore };
        await crashed.owner.approveProfile({ id: 'second', nativeStore: alternateStore });
        assert.ok(
          !!(await refusal(() => crashed.owner.realizeRoot(otherProfile, lookup, realize))),
          'an orphan intent blocks another approved account profile in the same workspace and store',
        );

        await crashed.owner.completeManagedLaunch('crash-launch', 'thr_crashed_managed');
        seedKnown(crashed.env);
        assert.ok(
          (await crashed.owner.realizeRoot(request, lookup, realize)) === 'thr_root_one' &&
            !!(await refusal(() =>
              crashed.owner.realizeRoot(
                { ...request, generation: { ...generation, nonce: 'recovered-managed' } },
                async () => eligible('thr_crashed_managed'),
                realize,
              ),
            )),
          'owned recovery can finish an exact intent while retaining its permanent deny',
        );
      });

      await t.test('uncertain realization retains its reservation', async () => {
        const uncertain = fresh('uncertain-root');
        await uncertain.owner.approveProfile({ id: 'ordinary', nativeStore });
        seedKnown(uncertain.env);
        assert.ok(
          !!(await refusal(() =>
            uncertain.owner.realizeRoot(request, lookup, async () => {
              throw new Error('realization result unavailable');
            }),
          )) && readPrivate(uncertain.state).roots[0].bbThreadId === 'thr_root_one',
          'a failed owner realization retains the root classification for an ambiguous callback outcome',
        );

        await uncertain.owner.beginManagedLaunch('uncertain-adoption');
        assert.ok(
          !!(await refusal(() => uncertain.owner.completeManagedLaunch('uncertain-adoption', 'thr_root_one'))) &&
            readPrivate(uncertain.state).managed[0].bbThreadId === null,
          'an ambiguous root realization cannot later be adopted as managed',
        );
      });

      await t.test('invalid persisted admission cannot be reset by approval', async () => {
        const corrupt = fresh('corrupt');
        await corrupt.owner.approveProfile({ id: 'ordinary', nativeStore });
        const valid = readFileSync(corrupt.state, 'utf8');
        for (const [label, value] of [
          ['malformed JSON', '{'],
          ['foreign canonical scope', JSON.stringify({ ...JSON.parse(valid), root: alternateStore })],
          [
            'malformed managed exclusion',
            JSON.stringify({ ...JSON.parse(valid), managed: [{ id: 'broken', bbThreadId: [] }] }),
          ],
        ]) {
          writeFileSync(corrupt.state, value, { mode: 0o600 });
          const before = [lookups, realizations];
          assert.ok(
            !!(await refusal(() => corrupt.owner.realizeRoot(request, lookup, realize))) &&
              before[0] === lookups &&
              before[1] === realizations,
            `${label} in private state refuses both root callbacks`,
          );
        }
        writeFileSync(corrupt.state, valid);
        chmodSync(corrupt.state, 0o644);
        assert.ok(
          !!(await refusal(() => corrupt.owner.realizeRoot(request, lookup, realize))),
          'nonprivate admission state refuses without a root callback',
        );

        chmodSync(corrupt.state, 0o600);
        rmSync(corrupt.state);
        assert.ok(
          !!(await refusal(() => corrupt.owner.approveProfile({ id: 'ordinary', nativeStore }))),
          'missing initialized admission state refuses instead of recreating empty eligibility',
        );

        symlinkSync(stateFile, corrupt.state);
        assert.ok(
          !!(await refusal(() => corrupt.owner.realizeRoot(request, lookup, realize))),
          'a symlinked admission record refuses private-state access',
        );
      });
    } finally {
      for (const child of actors) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await Promise.all(
        actors
          .filter((child) => child.exitCode === null && child.signalCode === null)
          .map((child) => new Promise((resolve) => child.once('close', resolve))),
      );
    }
  },
);
