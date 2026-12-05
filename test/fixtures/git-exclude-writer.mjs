import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { applyGitExclude } from 'promptobus/integration';
import { excludeWorktrees } from '../../lib/worktree.js';

const [checkout, lock, input] = process.argv.slice(2);
const mkdir = fs.mkdirSync;
let reported = false;
fs.mkdirSync = function (dir, ...options) {
  try {
    return mkdir(dir, ...options);
  } catch (error) {
    if (!reported && dir === lock && error.code === 'EEXIST') {
      reported = true;
      process.send('contended');
    }
    throw error;
  }
};
syncBuiltinESMExports();
const result = input ? await applyGitExclude(checkout, [JSON.parse(input)]) : await excludeWorktrees(checkout);
console.log(JSON.stringify(result));
