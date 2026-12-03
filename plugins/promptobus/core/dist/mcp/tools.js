// The tool declarations.
// [reference/01-overview.md#the-tool-declarations](../../docs/reference/01-overview.md#the-tool-declarations)
import { MESSAGE_TYPES } from '../protocol.js';
import { addressList } from '../registry.js';
// Task as an argument — on every tool: `PROMPTOBUS_TASK` is bound when the
// session starts, cannot be changed while it is live, and there can be several
// active tasks.
const TASK_ARG = {
    task: {
        type: 'string',
        description: 'task id — needed when several tasks are active and this session has no binding; ' +
            "without it the session PROMPTOBUS_TASK is used, otherwise this session's declared binding " +
            '(written by spawn, review, report, and claim), otherwise the only active task',
    },
};
// Every declaration carries `additionalProperties: false`, and the server enforces it:
// a misspelt key used to be dropped in silence, and `claimed: true` reads as an ordinary take.
export function mcpTools(registry) {
    const addresses = addressList(registry);
    return [
        {
            name: 'promptobus_send',
            description: `Send a message to a task participant. Address: ${addresses}. ` +
                'Workers and approvers in one task may write directly. Registered sibling teamleads and linked peers ' +
                'exchange question, answer, status or artifact; user asks the orchestrator by question, and reporter only reads. ' +
                "A child task's orchestrator reaches its root orchestrator at root:<slug>. " +
                'Other participant traffic goes through the root orchestrator. ' +
                'The reply names PROMPTOBUS_HOME, your address, and the task the message landed in — by id and by name, ' +
                'and if your mailbox has unread mail — its count.',
            inputSchema: {
                type: 'object',
                properties: {
                    to: { type: 'string', description: `recipient address: ${addresses}` },
                    type: { type: 'string', enum: MESSAGE_TYPES, description: 'v1 protocol message type' },
                    body: {
                        type: 'string',
                        description: 'text: assignment, status, question, answer, result, or review remarks',
                    },
                    artifactPath: {
                        type: 'string',
                        description: 'absolute file path; copied into the task artifacts/, the message gets the name. ' +
                            'Ordinary artifact messages require this; native reviewers use the inline artifact field instead',
                    },
                    artifact: {
                        type: 'object',
                        description: 'Reviewer only: complete inline finding checkpoint, not a terminal result. Mutually exclusive with artifactPath.',
                        properties: {
                            content: { type: 'string', description: 'Complete UTF-8 report, at most 1000000 bytes; never truncated' },
                            subject: {
                                type: 'object',
                                properties: {
                                    assignmentAfterId: { type: 'string' },
                                    head: { type: 'string' },
                                    base: { type: 'string' },
                                    diffSha256: { type: 'string' },
                                },
                                required: ['assignmentAfterId', 'head', 'base', 'diffSha256'],
                                additionalProperties: false,
                            },
                        },
                        required: ['content', 'subject'],
                        additionalProperties: false,
                    },
                    ...TASK_ARG,
                },
                required: ['to', 'type', 'body'],
                additionalProperties: false,
            },
        },
        {
            name: 'promptobus_mailbox',
            description: 'Take the accumulated messages for your address without blocking, as headers: sender, type, time, ' +
                'message id, size and first line. That same call marks them read: the warden postcard names sender, type and ' +
                'size and never carries the text, the truth stays in the mailbox, and a lost postcard loses nothing. ' +
                'With message set to an id from a header, the call returns that one body instead and marks nothing. ' +
                'The reply names PROMPTOBUS_HOME, the address, and the task — by id and by name; check them if you are waiting ' +
                'for a message that is not there. The orchestrator mailbox is bound to the session that started the task: ' +
                'a foreign session gets a copy, the originals stay with the owner. ' +
                'A call that names no session, on the orchestrator address, gets a copy and the originals stay; ' +
                'claim from that call is refused. If the correspondence is yours ' +
                'and this is a new session (the previous daemon died) — claim the mailbox with the claim argument.',
            inputSchema: {
                type: 'object',
                properties: {
                    claim: {
                        type: 'boolean',
                        description: 'bind the orchestrator mailbox to this session and read it as yours; ' +
                            'the reply will name the previous owner',
                    },
                    message: {
                        type: 'string',
                        description: 'message id from a header line: return that one body from the mail this address has read; ' +
                            'not together with claim',
                    },
                    ...TASK_ARG,
                },
                additionalProperties: false,
            },
        },
        {
            name: 'promptobus_task',
            description: 'Metadata of the current task: id, title, status, parent, children, participants with repositories ' +
                'and bg-sessions, unread counts, path to the artifacts folder, whom this address may write.',
            inputSchema: {
                type: 'object',
                properties: {
                    ...TASK_ARG,
                    checkpointDiff: { type: 'string', description: 'Exact diff path from the assignment opened by the reviewer' },
                },
                additionalProperties: false,
            },
        },
        {
            name: 'promptobus_digest',
            description: 'Reporter only: read the root task and its children as the same JSON page printed by digest --json. ' +
                'The calling session must prove it holds the reporter address of that root task.',
            inputSchema: { type: 'object', properties: { ...TASK_ARG }, additionalProperties: false },
        },
        {
            name: 'promptobus_status',
            description: 'Reporter only: read the status view of this root task, including the live session state. ' +
                'The calling session must prove it holds the reporter address of that root task.',
            inputSchema: { type: 'object', properties: { ...TASK_ARG }, additionalProperties: false },
        },
        {
            name: 'promptobus_ask',
            description: 'Reporter only: ask the root orchestrator as user. Supply body to send a question; ' +
                'the reply names its message id. Later call with answers: true and after: that id ' +
                'to read the orchestrator answers without consuming the user mailbox.',
            inputSchema: {
                type: 'object',
                properties: {
                    body: { type: 'string', description: 'question text sent as user to the root orchestrator' },
                    answers: { type: 'boolean', description: 'read answers from the journal; no question is sent' },
                    after: {
                        type: 'string',
                        description: 'question message id returned by a prior call; read only later answers',
                    },
                    ...TASK_ARG,
                },
                additionalProperties: false,
            },
        },
    ];
}
