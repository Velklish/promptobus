import './home.mjs';
import { priorBirth, refused } from './service-evidence.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  isSupportedPosixShell,
  processExecutable,
  processParent,
  observeRootProcess,
  requireNativeHookAncestor,
} from '../lib/root-process.js';
import { copyNodeExecutable, makeSandbox } from './sandbox.mjs';

const identity = await observeRootProcess(process.pid);
test('kernel identity wins over a forged title or reused PID', async () => {
  const before = process.title;
  try {
    process.title = 'codex app-server';
    assert.ok(
      identity !== null && (await processExecutable(identity)) === realpathSync(process.execPath),
      'kernel executable observation does not trust a native-looking process title',
    );

    assert.ok(
      identity !== null && (await processExecutable({ ...identity, birth: `${identity.birth}:replaced` })) === null,
      'a changed process birth never authorizes an existing PID image',
    );

    assert.equal(
      await observeRootProcess(2147483647),
      null,
      'missing PID observation is unknown rather than a native executable',
    );
  } finally {
    process.title = before;
  }
});

if (['darwin', 'linux'].includes(process.platform)) {
  const root = realpathSync(makeSandbox('promptobus-root-process-'));
  const hook = path.join(root, 'owned-hook.mjs'),
    after = path.join(root, 'owned-after-exec.mjs'),
    shell = path.join(root, 'owned-launcher.sh');
  const module = new URL('../lib/root-process.js', import.meta.url).href;
  const publish = `async function publish(file,value){const pending=file+'.partial';writeFileSync(pending,'');writeFileSync(file+'.writing','writing');
while(!existsSync(file+'.observed'))await new Promise(resolve=>setTimeout(resolve,10));
writeFileSync(pending,JSON.stringify(value));renameSync(pending,file);writeFileSync(file+'.published','published');}
`;
  writeFileSync(
    hook,
    `import{existsSync,renameSync,writeFileSync}from'node:fs';
import{observeRootProcess,requireNativeHookAncestor}from${JSON.stringify(module)};
${publish}
const[native,ready,release]=process.argv.slice(2);let allowed=false,error=null;
try{await requireNativeHookAncestor(JSON.parse(native));allowed=true;}catch(caught){error=caught.message;}
await publish(ready,{allowed,error,shell:await observeRootProcess(process.ppid)});
while(!existsSync(release))await new Promise(resolve=>setTimeout(resolve,10));
`,
  );
  writeFileSync(
    after,
    `import{existsSync,renameSync,writeFileSync}from'node:fs';
import{observeRootProcess}from${JSON.stringify(module)};
${publish}
await publish(process.argv[2],await observeRootProcess(process.pid));
while(!existsSync(process.argv[3]))await new Promise(resolve=>setTimeout(resolve,10));
`,
  );
  writeFileSync(shell, '#!/bin/sh\n"$1" "$2" "$3" "$4" "$5" || exit $?\nexec "$1" "$6" "$7" "$8"\n');
  const until = async (predicate) => {
    const deadline = Date.now() + 5000;
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error('Owned shell fixture did not reach its barrier');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  async function exercise(executable, label, allowed) {
    const ready = path.join(root, `${label}-hook.json`),
      release = path.join(root, `${label}-release`);
    const nativeReady = path.join(root, `${label}-native.json`),
      nativeRelease = path.join(root, `${label}-native-release`);
    const child = spawn(
      executable,
      [shell, process.execPath, hook, JSON.stringify(identity), ready, release, after, nativeReady, nativeRelease],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    const closed = new Promise((resolve) => child.once('close', resolve));
    try {
      await until(() => existsSync(ready + '.writing') || child.exitCode !== null || child.signalCode !== null);
      assert.ok(!existsSync(ready), `${label}: incomplete hook packet is not published as ready`);
      writeFileSync(ready + '.observed', 'observed incomplete packet');
      await until(() => existsSync(ready + '.published') || child.exitCode !== null || child.signalCode !== null);
      if (!existsSync(ready + '.published'))
        throw new Error(
          `Owned shell fixture exited before its actual hook observation: ${JSON.stringify({
            executable,
            label,
            pid: child.pid,
            exitCode: child.exitCode,
            signalCode: child.signalCode,
            stderr,
          })}`,
        );
      const packet = JSON.parse(readFileSync(ready, 'utf8')),
        captured = await observeRootProcess(child.pid);
      assert.ok(
        captured !== null &&
          packet.shell.pid === captured.pid &&
          packet.shell.birth === captured.birth &&
          packet.allowed === allowed &&
          (await isSupportedPosixShell(captured)) === allowed,
        `${label}: actual launcher and its own hook child follow the same protected shell policy`,
      );

      assert.ok(
        captured !== null &&
          (await isSupportedPosixShell(captured, 'cursor-hook')) &&
          !(await isSupportedPosixShell({ ...captured, birth: priorBirth(captured.birth) }, 'cursor-hook')),
        `${label}: Cursor recognizes the protected hook shell and same birth`,
      );

      assert.ok(
        captured !== null && (await processExecutable(captured)) !== realpathSync(process.execPath),
        `${label}: a shell image is not the approved Node image before exec`,
      );

      assert.ok(
        captured !== null &&
          !(await isSupportedPosixShell({ ...captured, birth: 'not-a-comparable-process-birth' })) &&
          !(await isSupportedPosixShell({ ...captured, pid: 2147483647 })),
        `${label}: unavailable and incomparable launcher lifetimes never authorize a shell`,
      );

      assert.ok(
        captured !== null &&
          !(await isSupportedPosixShell({ ...captured, birth: priorBirth(captured.birth) })) &&
          (await refused(() =>
            requireNativeHookAncestor({ ...identity, birth: priorBirth(identity.birth) }, captured.pid),
          )),
        `${label}: a comparable different lifetime cannot borrow a shell or its native parent`,
      );

      writeFileSync(release, 'release own hook');
      await until(() => existsSync(nativeReady + '.writing') || child.exitCode !== null || child.signalCode !== null);
      assert.ok(!existsSync(nativeReady), `${label}: incomplete native packet is not published as ready`);
      writeFileSync(nativeReady + '.observed', 'observed incomplete packet');
      await until(() => existsSync(nativeReady + '.published') || child.exitCode !== null || child.signalCode !== null);
      if (!existsSync(nativeReady + '.published'))
        throw new Error(
          `Owned shell fixture did not exec its Node image: ${JSON.stringify({
            executable,
            label,
            pid: child.pid,
            exitCode: child.exitCode,
            signalCode: child.signalCode,
            stderr,
          })}`,
        );
      const executed = JSON.parse(readFileSync(nativeReady, 'utf8'));
      assert.ok(
        captured !== null &&
          executed.pid === captured.pid &&
          executed.birth === captured.birth &&
          (await processExecutable(captured)) === realpathSync(process.execPath) &&
          !(await isSupportedPosixShell(captured)) &&
          (await refused(() => requireNativeHookAncestor(identity, captured.pid))),
        `${label}: same-PID exec keeps birth but removes shell and hook-child authority`,
      );

      writeFileSync(nativeRelease, 'end owned native image');
      assert.equal(await closed, 0, `${label}: owned fixture exits normally`);
    } finally {
      writeFileSync(ready + '.observed', 'fixture cleanup');
      writeFileSync(nativeReady + '.observed', 'fixture cleanup');
      writeFileSync(release, 'fixture cleanup');
      writeFileSync(nativeRelease, 'fixture cleanup');
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await closed;
    }
  }
  test('protected sh owns both hook and exec', async () => {
    await exercise('/bin/sh', 'protected-bin-sh', true);
  });

  if (process.platform === 'darwin') {
    test('protected bash can launch the root', async () => {
      await exercise('/bin/bash', 'protected-bin-bash', true);
    });

    test('Cursor zsh cannot impersonate the root', async () => {
      await exercise('/bin/zsh', 'protected-cursor-bin-zsh', false);
    });

    test('Darwin actor image does not establish protected ancestry', async () => {
      const actor = path.join(root, 'actor');
      mkdirSync(path.join(actor, 'bin'), { recursive: true });
      const custom = path.join(actor, 'bin', 'bash'),
        node = realpathSync(process.execPath);
      copyNodeExecutable(custom);
      const holder = path.join(root, 'actor-holder.mjs'),
        ready = path.join(root, 'actor-hook.json'),
        release = path.join(root, 'actor-release');
      writeFileSync(
        holder,
        `import{spawn}from'node:child_process';
const[node,hook,...args]=process.argv.slice(2),child=spawn(node,[hook,...args],{stdio:'inherit'});
process.exitCode=await new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',code=>resolve(code??1));});
`,
      );
      const child = spawn(custom, [holder, node, hook, JSON.stringify(identity), ready, release], {
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });
      const closed = new Promise((resolve) => child.once('close', resolve));
      try {
        await until(() => existsSync(ready + '.writing') || child.exitCode !== null || child.signalCode !== null);
        assert.ok(!existsSync(ready), 'actor image: incomplete hook packet is not published as ready');
        writeFileSync(ready + '.observed', 'observed incomplete packet');
        await until(() => existsSync(ready + '.published') || child.exitCode !== null || child.signalCode !== null);
        if (!existsSync(ready + '.published'))
          throw new Error(
            `Owned actor image exited before its hook observation: ${JSON.stringify({
              pid: child.pid,
              exitCode: child.exitCode,
              signalCode: child.signalCode,
              stderr,
            })}`,
          );
        const captured = await observeRootProcess(child.pid),
          packet = JSON.parse(readFileSync(ready, 'utf8'));
        assert.ok(
          captured !== null &&
            packet.shell.pid === captured.pid &&
            packet.shell.birth === captured.birth &&
            packet.allowed === false &&
            !(await isSupportedPosixShell(captured)) &&
            !(await isSupportedPosixShell(captured, 'cursor-hook')),
          'an actual actor-owned image named bash cannot authorize its own hook child as a protected shell',
        );

        assert.ok(
          captured !== null &&
            (await processExecutable(captured)) === realpathSync(custom) &&
            realpathSync(custom) !== node,
          'the actor negative reaches its exact nonprotected kernel image rather than a launch refusal',
        );

        assert.ok(
          captured !== null &&
            !(await isSupportedPosixShell({ ...captured, birth: 'not-a-comparable-process-birth' })) &&
            !(await isSupportedPosixShell({ ...captured, pid: 2147483647 })),
          'unavailable and incomparable actor image lifetimes remain refused',
        );

        assert.ok(
          captured !== null &&
            !(await isSupportedPosixShell({ ...captured, birth: priorBirth(captured.birth) })) &&
            (await refused(() =>
              requireNativeHookAncestor({ ...identity, birth: priorBirth(identity.birth) }, captured.pid),
            )),
          'a comparable replaced actor lifetime cannot borrow native ancestry',
        );

        writeFileSync(release, 'release actor hook');
        assert.equal(await closed, 0, 'the owned actor image and its hook exit normally');
      } finally {
        writeFileSync(ready + '.observed', 'actor fixture cleanup');
        writeFileSync(release, 'actor fixture cleanup');
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await closed;
      }
    });
  }
  test('Node and actor PATH cannot replace a trusted shell', async () => {
    assert.ok(!(await isSupportedPosixShell(identity)), 'an actual Node runtime cannot become a POSIX launcher');
    const traps = path.join(root, 'traps'),
      marker = path.join(root, 'forged-observer-used');
    mkdirSync(traps);
    for (const name of ['osascript', 'ps'])
      writeFileSync(
        path.join(traps, name),
        '#!/bin/sh\nprintf forged >> "$PB_BAD_OBSERVER"\nprintf "%s\\n" /bin/bash\n',
        { mode: 0o700 },
      );
    const oldPath = process.env.PATH,
      oldMarker = process.env.PB_BAD_OBSERVER;
    try {
      process.env.PATH = `${traps}${path.delimiter}${oldPath ?? ''}`;
      process.env.PB_BAD_OBSERVER = marker;
      assert.ok(
        (await processExecutable(identity)) === realpathSync(process.execPath) &&
          (await processParent(process.pid)) === process.ppid &&
          !existsSync(marker),
        'actor PATH cannot forge the actual image or parent metadata',
      );
    } finally {
      if (oldPath === undefined) delete process.env.PATH;
      else process.env.PATH = oldPath;
      if (oldMarker === undefined) delete process.env.PB_BAD_OBSERVER;
      else process.env.PB_BAD_OBSERVER = oldMarker;
    }
  });
}
