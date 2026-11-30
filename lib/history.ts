import type { MessageV1, TaskV1 } from '../dist/index.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fail, info, ok } from './util.js';
import { hostOf } from './host.js';
import {
  addrDir,
  addressOf,
  history as historyPage,
  historyDir,
  listTasks,
  mailboxOf,
  nameOfArtifact,
  readTask,
  taskExists,
} from './store.js';
import { addressList, admitsAddress, GateError, registryOf, validate } from '../dist/index.js';

// Journal of read mail, oldest first; it never looks at the mailbox and marks nothing read.
// Unit and paging: [03-cli.md](../docs/reference/03-cli.md#status-done-sweep-dismiss-history).

// The default limit lives in the store itself (`history({ limit = 50 })`), not here:
// prose cites one number, and a second declaration would drift from it silently.
const BODY_MAX = 120;

// Body preview — first non-empty line, trimmed at a word boundary. A `result` body can
// be thousands of characters, and a journal line must stay one line.
function say(body: unknown) {
  const line =
    String(body ?? '')
      .split('\n')
      .map((s) => s.trim())
      .find(Boolean) ?? '';
  if (line.length <= BODY_MAX) return line;
  const cut = line.slice(0, BODY_MAX);
  const space = cut.lastIndexOf(' ');
  return (space > BODY_MAX * 0.6 ? cut.slice(0, space) : cut).trimEnd();
}

// Reverse map of a v1 participant id back to a bus address: the forward map is unique, the
// reverse is not (a slug may itself contain a hyphen), so it is built from the task journal.
function addressMap(home: string, task: string) {
  const map = new Map<string, string>();
  let meta: TaskV1 | null = null;
  try {
    meta = readTask(home, task);
  } catch {
    // A broken task must not take the history of the others with it.
    return map;
  }
  for (const p of meta?.participants ?? []) {
    try {
      map.set(addrDir(addressOf(p)!), addressOf(p)!);
    } catch {
      // A bad address in a former CLI journal: skip the entry, not the whole task.
    }
  }
  return map;
}

// One message the address has already read — the body `promptobus_mailbox` returns by id. A history
// file is named by its message id, so the one record is read; an id that is not a bare name is no file.
export function historyMessage(home: string, task: string, addr: string, id: string) {
  if (path.basename(id) !== id || id.includes('\0')) return null;
  for (const slot of mailboxOf(home, task, addr).slots) {
    const found = slotHistoryMessage(home, slot.task, slot.address, id);
    if (found) return found;
  }
  return null;
}

function slotHistoryMessage(home: string, task: string, addr: string, id: string) {
  let record: unknown;
  try {
    record = JSON.parse(readFileSync(path.join(historyDir(home, task, addr), `${id}.json`), 'utf8'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new GateError(
      `history record ${id} of ${addr} does not read: ${(e as NodeJS.ErrnoException).code ?? 'unparsable JSON'}`,
    );
  }
  const verdict = validate('message', record);
  if (!verdict.ok) {
    throw new GateError(`history record ${id} of ${addr} does not read: invalid record at ${verdict.at || 'its root'}`);
  }
  return (record as MessageV1).id === id ? (record as MessageV1) : null;
}

export function history(
  rootOrHost: unknown,
  { task, participant, limit, all }: { task?: string; participant?: string; limit?: unknown; all?: boolean } = {},
) {
  const host = hostOf(rootOrHost);
  const cmd = host.commandName;
  if (all && limit !== undefined) {
    fail(`${cmd} history: --all and --limit together are not accepted — --all drops the limit entirely`);
  }
  let take;
  if (limit !== undefined) {
    take = Number(limit);
    if (!Number.isInteger(take) || take <= 0) {
      fail(`${cmd} history: --limit "${limit}" — expected a positive integer`);
    }
  }
  const home = host.promptobusHome();
  if (task && !taskExists(home, task)) {
    const known = listTasks(home).map((t) => t.id);
    fail(
      `${cmd} history: task "${task}" is not in the journal` + `${known.length ? `. Known: ${known.join(', ')}` : ''}`,
    );
  }
  let box;
  if (participant !== undefined) {
    if (!admitsAddress(registryOf(host), participant)) {
      fail(`${cmd} history: --participant "${participant}" — expected ${addressList(registryOf(host))}`);
    }
    box = addrDir(participant);
  }
  const page = historyPage(home, {
    ...(task ? { task } : {}),
    ...(box ? { participant: box } : {}),
    ...(take !== undefined ? { limit: take } : {}),
    ...(all ? { all: true } : {}),
  });
  if (page.broken.length) {
    info(`skipped unreadable entries: ${page.broken.length}`);
  }
  if (!page.entries.length) {
    ok('history is empty — no read mail matches these filters');
    return;
  }
  const names = new Map<string, Map<string, string>>();
  ok(`${page.entries.length} entries${page.cursor ? ' (older ones exist — drop the limit with --all)' : ''}`);
  for (const e of page.entries) {
    if (!names.has(e.task)) names.set(e.task, addressMap(home, e.task));
    const addr = names.get(e.task)!;
    const from = addr.get(e.message.sender) ?? e.message.sender;
    const to = addr.get(e.participant) ?? e.participant;
    const said = say(e.message.body);
    // An artifact is named by FILE NAME, as on every other surface: the message carries a
    // metadata-record id, and nobody finds the file in the task folder by that.
    const named = e.message.artifact ? nameOfArtifact(home, e.task, e.message.artifact) : undefined;
    info(
      `${e.message.ts} · ${e.task} · ${e.message.type} ${from} → ${to}` +
        `${named ? ` · artifact ${named}` : ''}` +
        `${said ? ` — ${said}` : ''}`,
    );
  }
}
