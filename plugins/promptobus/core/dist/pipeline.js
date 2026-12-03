// The declared pipeline: one owner step, the gate steps in order, their defaults and the rules a
// declaration obeys. The prose is 02-host § The pipeline declaration.
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { defaultFloor, EDITS_TREE, SHIPPED_REGISTRY, STEP_KINDS, withSteps, WRITES_MAIN_TREE } from './registry.js';
import { PromptobusError } from './v1/errors.js';
export const PIPELINE_INVALID = 'pipeline-invalid';
/** The registry door's step-name grammar, restated so the schema and a refusal can name the field. */
export const STEP_NAME_PATTERN = '^[a-z][a-z0-9-]{0,31}$';
const STEP_NAME_RE = new RegExp(STEP_NAME_PATTERN);
const PIPELINE_FIELDS = ['owner', 'gates'];
const OWNER_FIELDS = ['name', 'kind'];
const GATE_FIELDS = ['name', 'kind', 'instructions', 'qualityFloor'];
const GOVERNANCE = SHIPPED_REGISTRY.entries.filter((e) => e.layer === 'governance').map((e) => e.name);
function shipped(e) {
    return Object.freeze({ name: e.name, kind: e.kind, instructions: null, qualityFloor: e.floor });
}
const SHIPPED_STEPS = SHIPPED_REGISTRY.entries.filter((e) => e.layer === 'step');
/** The pipeline of an installation that declares none: the shipped registry's steps in order. */
export const DEFAULT_PIPELINE = Object.freeze({
    owner: shipped(SHIPPED_STEPS.find((e) => e.kind === EDITS_TREE)),
    gates: Object.freeze(SHIPPED_STEPS.filter((e) => e.kind !== EDITS_TREE).map(shipped)),
});
/** The steps a host answers: the owner first, then the gates, with declared lift fields. */
export function pipelineSteps(pipeline) {
    return Object.freeze([pipeline.owner, ...pipeline.gates].map(({ name, kind, instructions, declaredQualityFloor }) => Object.freeze({
        name,
        kind,
        ...(instructions === null ? {} : { instructions }),
        ...(declaredQualityFloor === undefined ? {} : { qualityFloor: declaredQualityFloor }),
    })));
}
/** The steps of a host's pipeline in order; the default ones while it declares none, or with no host. */
export function pipelineOf(host) {
    return host?.pipeline?.() ?? pipelineSteps(DEFAULT_PIPELINE);
}
/** Whether a lift of this step takes a `--brief`: only a `writes-main-tree` step does. */
export function acceptsBrief(step) {
    return step.kind === WRITES_MAIN_TREE;
}
/** The steps as a person reads them: names in order. */
export function pipelineText(steps) {
    return steps.map((s) => s.name).join(' → ');
}
/** One refused field, with the line the load refusal and `models validate` print. */
export function pipelineFinding(layer, at, message) {
    return Object.freeze({
        code: PIPELINE_INVALID,
        layer,
        at,
        message,
        line: `${PIPELINE_INVALID} · ${layer} · ${at}: ${message}`,
    });
}
/** The refusal of a declaration that does not hold: every finding's line, in order. */
export function pipelineRefusal(findings) {
    return new PromptobusError(PIPELINE_INVALID, findings.map((f) => f.line).join('\n'), { findings });
}
function isObject(v) {
    return typeof v === 'object' && v !== null && !Array.isArray(v);
}
function inside(root, file) {
    const rel = path.relative(root, file);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
export function resolveInstructionFile(root, file) {
    const outside = { reason: 'is outside the install root' };
    if (!inside(root, file))
        return outside;
    try {
        const target = realpathSync(file);
        if (!inside(realpathSync(root), target))
            return outside;
        if (statSync(target).isFile())
            return { target };
    }
    catch {
        /* Missing and inaccessible paths share the declaration refusal. */
    }
    return { reason: 'is not a file' };
}
const quoted = (v) => `«${typeof v === 'string' ? v : JSON.stringify(v)}»`;
/** Check a `pipeline` value read from `file`; `instructions` resolve against `root`, the install root. */
export function readPipeline(raw, { root, file }) {
    const findings = [];
    const refuse = (at, message) => {
        findings.push(pipelineFinding(file, at, message));
    };
    if (!isObject(raw)) {
        refuse('pipeline', `${quoted(raw)} is not a pipeline: an object with owner and gates`);
        return { pipeline: null, findings };
    }
    for (const key of Object.keys(raw)) {
        if (!PIPELINE_FIELDS.includes(key))
            refuse(`pipeline.${key}`, `is not a field of a pipeline: ${PIPELINE_FIELDS.join(', ')}`);
    }
    const listed = [];
    if (raw.owner === undefined)
        refuse('pipeline.owner', `is required: the one step of kind ${EDITS_TREE}`);
    else
        listed.push({ at: 'pipeline.owner', value: raw.owner, owner: true });
    if (!Array.isArray(raw.gates)) {
        refuse('pipeline.gates', raw.gates === undefined
            ? 'is required: a list of steps, which may be empty'
            : `${quoted(raw.gates)} is not a list of steps`);
    }
    else {
        raw.gates.forEach((value, i) => listed.push({ at: `pipeline.gates[${i}]`, value, owner: false }));
    }
    let registry = SHIPPED_REGISTRY;
    const named = new Map();
    const steps = [];
    for (const { at, value, owner } of listed) {
        const step = checkStep(at, value, owner, root, refuse);
        if (!step)
            continue;
        const first = named.get(step.name);
        if (first) {
            refuse(`${at}.name`, `${quoted(step.name)} is already the name of ${first}`);
            continue;
        }
        named.set(step.name, `${at}.name`);
        try {
            registry = withSteps(registry, [{ name: step.name, kind: step.kind }]);
        }
        catch (e) {
            refuse(`${at}.name`, e.message);
            continue;
        }
        steps.push(Object.freeze({
            ...step,
            qualityFloor: step.qualityFloor ?? defaultFloor(registry, step.name),
            ...(step.qualityFloor === null ? {} : { declaredQualityFloor: step.qualityFloor }),
        }));
    }
    if (findings.length)
        return { pipeline: null, findings };
    return { pipeline: Object.freeze({ owner: steps[0], gates: Object.freeze(steps.slice(1)) }), findings };
}
function checkStep(at, value, owner, root, refuse) {
    if (!isObject(value)) {
        refuse(at, `${quoted(value)} is not a step: an object with name and kind`);
        return null;
    }
    const fields = owner ? OWNER_FIELDS : GATE_FIELDS;
    const refused = new Set();
    const refuseField = (field, message) => {
        refused.add(field);
        refuse(`${at}.${field}`, message);
    };
    for (const key of Object.keys(value)) {
        if (!fields.includes(key)) {
            refuseField(key, `is not a field of ${owner ? 'the owner step' : 'a gate step'}: ${fields.join(', ')}`);
        }
    }
    const { name, kind } = value;
    if (name === undefined) {
        refuseField('name', `is required: a step name is ${STEP_NAME_PATTERN}`);
    }
    else if (typeof name !== 'string' || !STEP_NAME_RE.test(name)) {
        refuseField('name', `${quoted(name)} is not a step name: a step name is ${STEP_NAME_PATTERN}`);
    }
    else if (GOVERNANCE.includes(name)) {
        refuseField('name', `${quoted(name)} is a governance role the package fixes (${GOVERNANCE.join(', ')}); ` +
            'a step cannot take its name');
    }
    if (kind === undefined) {
        refuseField('kind', `is required: ${owner ? EDITS_TREE : STEP_KINDS.filter((k) => k !== EDITS_TREE).join(' or ')}`);
    }
    else if (!STEP_KINDS.includes(kind)) {
        refuseField('kind', `${quoted(kind)} is not a step kind: ${STEP_KINDS.join(', ')}`);
    }
    else if (owner && kind !== EDITS_TREE) {
        refuseField('kind', `the owner step is of kind ${EDITS_TREE}, not ${kind}`);
    }
    else if (!owner && kind === EDITS_TREE) {
        refuseField('kind', `a second ${EDITS_TREE} step: the owner step is the one that edits the tree, ` +
            'and two writers in one worktree are refused');
    }
    let instructions = null;
    if (value.instructions !== undefined && !refused.has('instructions')) {
        if (typeof value.instructions !== 'string' || !value.instructions.trim()) {
            refuseField('instructions', `${quoted(value.instructions)} is not a path: a file relative to the install root`);
        }
        else {
            instructions = path.resolve(root, value.instructions);
            const resolved = resolveInstructionFile(root, instructions);
            if ('reason' in resolved) {
                refuseField('instructions', `${quoted(value.instructions)} ${resolved.reason} (${instructions})`);
            }
        }
    }
    const floor = value.qualityFloor;
    if (floor !== undefined &&
        !refused.has('qualityFloor') &&
        (typeof floor !== 'number' || !Number.isInteger(floor) || floor < 1 || floor > 10)) {
        refuseField('qualityFloor', `${quoted(floor)} is not a quality floor: an integer from 1 through 10`);
    }
    if (refused.size)
        return null;
    return {
        name: name,
        kind: kind,
        instructions,
        qualityFloor: floor === undefined ? null : floor,
    };
}
/** What `models validate` reads of a host's pipeline: the steps it answers, or the findings that refuse it. */
export function pipelineVerdict(host) {
    let steps;
    try {
        steps = pipelineOf(host);
        withSteps(SHIPPED_REGISTRY, steps);
    }
    catch (e) {
        if (e instanceof PromptobusError && e.code === PIPELINE_INVALID && Array.isArray(e.context.findings)) {
            return { steps: null, findings: e.context.findings };
        }
        return { steps: null, findings: [pipelineFinding('host', 'pipeline()', e.message)] };
    }
    return { steps, findings: [] };
}
