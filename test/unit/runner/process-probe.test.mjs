import '../../home.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { processProbe } from '../../process-probe.mjs';

const matched = { status: 0, signal: null, error: undefined, stdout: ' 123\n456\n', stderr: '' };
const pgrepArgs = ['-f', '/owned stand/[s]tub'];
const deniedStderr = '  sysmon request failed\r\npgrep: Cannot get process list\n ';
const missing = Object.assign(new Error('spawnSync command ENOENT'), {
  code: 'ENOENT',
  errno: -2,
  syscall: 'spawnSync command',
  path: 'command',
});

const psSites = [
  { site: 'list', args: ['-Ao', 'pid=,ppid=,command='], stdout: ' 123 456 /owned stand/tool child\n' },
  {
    site: 'environment lookup',
    args: ['eww', '-o', 'pid=,command=', '-p', '456,123'],
    stdout: ' 456 node test.mjs\n 123 worker-server PROMPTOBUS_CURSOR_SESSION=/owned stand/session\n',
  },
  { site: 'parent lookup', args: ['-o', 'ppid=', '-p', '123'], stdout: ' 456\n' },
];

for (const [command, site, args, stdout] of [
  ['pgrep', 'match', pgrepArgs, matched.stdout],
  ...psSites.map(({ site, args, stdout }) => ['ps', site, args, stdout]),
]) {
  const cases = [
    ['success', { status: 0, stdout }, stdout],
    ['ENOENT', { status: null, error: missing, stdout: null, stderr: null }],
    ['signal', { status: null, signal: 'SIGTERM', stdout: '', stderr: ' interrupted\r\n' }],
    [
      'denied with output',
      { status: 3, stdout, stderr: command === 'pgrep' ? deniedStderr : ' ps: permission denied\r\n ' },
    ],
  ];
  if (command === 'pgrep') {
    cases.push(
      ['no match', { status: 1, stdout: '' }, ''],
      ['denied', { status: 3, stdout: '', stderr: deniedStderr }],
      ['no match with spawn error', { status: 1, error: missing, stdout: '', stderr: ' denied\n' }],
      ['no match with signal', { status: 1, signal: 'SIGTERM', stdout: '', stderr: ' interrupted\n' }],
    );
  } else {
    cases.push(['not measured', { status: 1, stdout: '', stderr: ' ps: operation not permitted\r\n ' }]);
    if (site === 'list') cases.push(['measured empty', { status: 0, stdout: '' }, '']);
  }
  for (const [label, overrides, expected] of cases) {
    test(`${command} ${site}: ${label}`, () => {
      const result = { ...matched, ...overrides };
      let call;
      const run = () =>
        processProbe(command, args, (...actual) => {
          call = actual;
          return result;
        });
      if (expected !== undefined) assert.equal(run(), expected);
      else
        assert.throws(run, (error) => {
          assert.ok(error instanceof Error);
          assert.equal(error.command, command);
          assert.deepEqual(error.args, args);
          for (const key of ['status', 'signal', 'error', 'stderr']) assert.equal(error[key], result[key]);
          assert.ok(error.message.includes(command));
          if (result.stderr !== null) assert.ok(error.message.includes(result.stderr));
          return true;
        });
      assert.deepEqual(call, [command, args, { encoding: 'utf8' }]);
    });
  }
}
