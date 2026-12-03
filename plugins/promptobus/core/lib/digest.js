import { pipelineOf } from '../dist/pipeline.js';
import { piecesOf, readStalls } from '../dist/index.js';
import { participantHealth } from '../dist/supervisor.js';
import { hostOf } from './host.js';
import { answerOwedSince, unansweredSince } from './answers.js';
import { addrDir, addressOf, countInbox, countMailbox, journalMessageBody, listTasks, mailboxOf, ORCHESTRATOR, readHealth, readTask, strictTaskFacts, } from './store.js';
import { fail, info, ok } from './util.js';
function ageSeconds(at, now) {
    const time = Date.parse(at);
    return Number.isFinite(time) ? Math.max(0, Math.floor((now - time) / 1000)) : null;
}
function ageText(seconds) {
    if (seconds === null)
        return 'unknown age';
    if (seconds < 60)
        return `${seconds}s ago`;
    if (seconds < 3600)
        return `${Math.floor(seconds / 60)}m ago`;
    if (seconds < 86400)
        return `${Math.floor(seconds / 3600)}h ago`;
    return `${Math.floor(seconds / 86400)}d ago`;
}
function selectedTasks(home, task, all) {
    if (task && !all.some((meta) => meta.id === task)) {
        fail(`digest: task "${task}" is not in the journal${all.length ? `. Known: ${all.map((t) => t.id).join(', ')}` : ''}`);
    }
    const requested = task ? readTask(home, task) : null;
    const roots = requested
        ? [requested.parent ? readTask(home, requested.parent) : requested]
        : all.filter((meta) => meta.status === 'active' && !meta.parent);
    const orphaned = requested
        ? []
        : all.filter((meta) => meta.status === 'active' &&
            meta.parent &&
            !all.some((root) => root.id === meta.parent && root.status === 'active'));
    return [...roots, ...orphaned].flatMap((root) => root.parent
        ? [{ meta: root, depth: 0 }]
        : [
            { meta: root, depth: 0 },
            ...all.filter((child) => child.parent === root.id).map((meta) => ({ meta, depth: 1 })),
        ]);
}
function questionsOf(home, meta, messages, now, allTasks) {
    const answers = messages.filter((message) => message.type === 'answer');
    const peerHeaders = new Map();
    const peerAnswerState = (message, recipient) => {
        if (recipient !== addrDir(ORCHESTRATOR) || !message.sender.startsWith('peer-'))
            return 'open';
        const originTask = message.originTask;
        if (!originTask || !allTasks.some((other) => other.id === originTask))
            return 'unresolved-provenance';
        if (!peerHeaders.has(originTask))
            peerHeaders.set(originTask, strictTaskFacts(home, originTask).messages);
        const replySender = addrDir(`peer:${meta.adapter.slug}`);
        const replies = peerHeaders
            .get(originTask)
            .filter((reply) => reply.task === originTask &&
            reply.type === 'answer' &&
            reply.id > message.id &&
            reply.sender === replySender &&
            reply.recipients.includes(addrDir(ORCHESTRATOR)));
        if (replies.some((reply) => reply.originTask === meta.id))
            return 'answered';
        return replies.some((reply) => !reply.originTask) ? 'unresolved-provenance' : 'open';
    };
    // Root mail an earlier version wrote into the child as `root:<slug>` has its pair in the root,
    // where the teamlead writes as `teamlead:<slug>`: the question and its answer sit in two journals.
    const treeAnswered = (message, recipient) => {
        const sender = meta.participants.find((participant) => participant.id === message.sender);
        if (recipient !== addrDir(ORCHESTRATOR) || !sender)
            return false;
        const otherId = sender.role === 'teamlead' ? sender.metadata?.childTask : sender.role === 'root' ? meta.parent : undefined;
        const other = allTasks.find((task) => task.id === otherId);
        if (!other)
            return false;
        const replier = sender.role === 'teamlead'
            ? other.participants.find((p) => p.role === 'root')
            : other.participants.find((p) => p.role === 'teamlead' && p.metadata?.childTask === meta.id);
        if (!replier)
            return false;
        if (!peerHeaders.has(other.id))
            peerHeaders.set(other.id, strictTaskFacts(home, other.id).messages);
        return peerHeaders
            .get(other.id)
            .some((reply) => reply.type === 'answer' &&
            reply.id > message.id &&
            reply.sender === replier.id &&
            reply.recipients.includes(addrDir(ORCHESTRATOR)));
    };
    const questions = [];
    for (const message of messages) {
        if (message.type !== 'question')
            continue;
        for (const recipient of message.recipients) {
            if (answers.some((reply) => reply.id > message.id && reply.sender === recipient && reply.recipients.includes(message.sender)))
                continue;
            if (treeAnswered(message, recipient))
                continue;
            const state = peerAnswerState(message, recipient);
            if (state === 'answered')
                continue;
            const from = meta.participants.find((participant) => participant.id === message.sender);
            const to = meta.participants.find((participant) => participant.id === recipient);
            questions.push({
                id: message.id,
                state,
                ...(message.originTask ? { originTask: message.originTask } : {}),
                from: from
                    ? addressOf(from)
                    : message.sender.startsWith('peer-')
                        ? `peer:${message.sender.slice(5)}`
                        : message.sender,
                to: to ? addressOf(to) : recipient,
                at: message.ts,
                ageSeconds: ageSeconds(message.ts, now),
                body: journalMessageBody(home, meta.id, message.id, 'question'),
            });
        }
    }
    return questions.sort((a, b) => (a.from === 'user' ? 0 : 1) - (b.from === 'user' ? 0 : 1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
export function buildDigest(rootOrHost, { task, now = Date.now() } = {}) {
    const host = hostOf(rootOrHost);
    const home = host.promptobusHome();
    const pipeline = pipelineOf(host);
    const allTasks = listTasks(home);
    const tasks = selectedTasks(home, task, allTasks).map(({ meta: selected, depth }) => {
        const facts = strictTaskFacts(home, selected.id, { statusLine: true });
        const meta = facts.task;
        const messages = facts.messages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const health = readHealth(home, meta.id);
        const stalls = readStalls(home, meta.id);
        const participants = meta.participants.map((participant) => {
            const address = addressOf(participant);
            const last = messages.findLast((message) => message.type === 'status' && message.sender === participant.id);
            // A primary address counts its whole participant mailbox; an address alias, its own slot.
            const unread = mailboxOf(home, meta.id, address).alias
                ? countInbox(home, meta.id, address)
                : countMailbox(home, meta.id, address);
            const mark = participantHealth(health, participant);
            const debt = address === ORCHESTRATOR
                ? answerOwedSince(home, meta.id, address, participant)
                : unread === 0
                    ? unansweredSince(home, meta.id, address, participant)
                    : null;
            return {
                address,
                unread,
                lastStatus: last ? { firstLine: last.firstLine, at: last.ts, ageSeconds: ageSeconds(last.ts, now) } : null,
                stall: stalls[address] ? { reason: stalls[address].reason, at: stalls[address].at } : null,
                silent: mark.escalatedAt
                    ? { since: mark.actionableSince ?? mark.since ?? null, escalatedAt: mark.escalatedAt }
                    : null,
                unanswered: debt ? { since: debt } : null,
            };
        });
        return {
            id: meta.id,
            title: meta.title,
            status: meta.status,
            depth,
            ...(meta.parent ? { parent: meta.parent } : {}),
            pipeline: pipeline.map((step) => step.name),
            participants,
            questions: questionsOf(home, meta, messages, now, allTasks),
            pieces: piecesOf(meta.participants, messages, pipeline.map((step) => step.name)).map(({ slug, step }) => ({ slug, step })),
        };
    });
    return { schemaVersion: 1, generatedAt: new Date(now).toISOString(), tasks };
}
export function digest(rootOrHost, { task, json = false, now = Date.now() } = {}) {
    const page = buildDigest(rootOrHost, { task, now });
    if (json) {
        console.log(JSON.stringify(page, null, 2));
        return page;
    }
    if (!page.tasks.length) {
        ok('no active tasks');
        return page;
    }
    for (const entry of page.tasks) {
        const pad = '  '.repeat(entry.depth);
        ok(`${pad}${entry.id} · ${entry.title} · ${entry.status}`);
        for (const question of entry.questions) {
            const label = question.state === 'open' ? 'question' : 'question [UNRESOLVED PROVENANCE]';
            info(`${pad}  ${label} ${question.from} → ${question.to} · ${ageText(question.ageSeconds)}: ` +
                question.body.trim().replaceAll('\n', ' ↵ '));
        }
        for (const participant of entry.participants) {
            const status = participant.lastStatus
                ? `status ${ageText(participant.lastStatus.ageSeconds)}: ${participant.lastStatus.firstLine}`
                : 'no status';
            info(`${pad}  ${participant.address} · ${status} · unread ${participant.unread}`);
            if (participant.stall)
                info(`${pad}    STALLED: ${participant.stall.reason}`);
            if (participant.silent)
                info(`${pad}    SILENT since ${participant.silent.since}`);
            if (participant.unanswered)
                info(`${pad}    UNANSWERED since ${participant.unanswered.since}`);
        }
        for (const step of [...entry.pipeline, null]) {
            const held = entry.pieces.filter((piece) => piece.step === step);
            if (held.length)
                info(`${pad}  ${step ?? 'all steps reported'}: ${held.map((piece) => piece.slug).join(', ')}`);
        }
    }
    return page;
}
