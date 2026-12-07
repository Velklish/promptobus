import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { controlPublicationSchema, controlOutcomeSchema, commandGrantSchema } from './control-schema.js';
import { buildIdentitySchema } from './build-identity.js';
import {
  artifactSchema,
  bindingSchema,
  contextDeclarationSchema,
  contextPurposeSchema,
  emptySchema,
  hostCallSchema,
  hostContextSchema,
  hostReadSchema,
  mailboxSchema,
  roleSchema,
  sendSchema,
} from './protocol.js';

const bound = { binding: bindingSchema };
export const engineInput = z.discriminatedUnion('operation', [
  z
    .object({
      ...bound,
      operation: z.literal('reserve'),
      title: z.string().min(1),
      create: z.boolean(),
      bbObservation: z
        .object({
          threadId: z.string().regex(/^thr_[a-z0-9]+$/),
          storage: z.string().min(1),
          protocol: z.enum(['native', 'legacy']).optional(),
          nativeVersion: z.union([z.literal(1), z.literal(2)]).optional(),
        })
        .optional(),
    })
    .strict(),
  z.object({ ...bound, operation: z.literal('finalize') }).strict(),
  z.object({ ...bound, operation: z.literal('check') }).strict(),
  z.object({ ...bound, operation: z.literal('assignment') }).strict(),
  z.object({ ...bound, operation: z.literal('step'), worker: z.string(), reviewer: z.string() }).strict(),
  z.object({ ...bound, operation: z.literal('accept'), reviewer: bindingSchema, resultId: z.string().min(1) }).strict(),
  z.object({ ...bound, operation: z.literal('pending') }).strict(),
  z.object({ ...bound, operation: z.literal('preserve'), content: z.string().max(10_000_000) }).strict(),
  z.object({ ...bound, operation: z.literal('send'), args: sendSchema }).strict(),
  z.object({ ...bound, operation: z.literal('mailbox'), args: mailboxSchema }).strict(),
  z.object({ ...bound, operation: z.literal('task'), args: emptySchema }).strict(),
  z.object({ ...bound, operation: z.literal('artifact'), args: artifactSchema }).strict(),
  z
    .object({ ...bound, operation: z.literal('uploadEvidence'), file: z.string().min(1), to: z.string().min(1) })
    .strict(),
]);

const ownerScope = z.object({ root: z.string().min(1), home: z.string().min(1) }).strict();
const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/);
export const collectionIdentitySchema = z
  .object({
    buildId: z.string().uuid(),
    pluginVersion: z.string().min(1),
    inputSha256: sha256Schema,
    sourceRevision: z
      .string()
      .regex(/^[a-f0-9]{40,64}$/)
      .nullable(),
    consumerIntegrationSha256: sha256Schema.nullable(),
    consumerBundleSha256: sha256Schema.nullable(),
  })
  .strict();
export type CollectionIdentity = z.infer<typeof collectionIdentitySchema>;
export const launchAdmissionInputSchema = z
  .object({
    phase: z.enum(['mode', 'preflight', 'final']),
    entryPoint: z.enum(['task-create', 'participant-add', 'participant-resume', 'delivery', 'reviewer-resume']),
    mode: z.enum(['new', 'resume', 'replace']),
    cwd: z.string().min(1),
    projectId: z.string().min(1),
    environmentId: z.string().min(1),
    providerId: z.string().min(1),
    threadId: z.string().nullable(),
    task: z.string().min(1),
    participant: z.string().min(1),
    role: roleSchema,
    contextPurpose: contextPurposeSchema.optional(),
    contextDeclaration: contextDeclarationSchema.optional(),
    attemptId: z.string().uuid().optional(),
    collection: collectionIdentitySchema.nullable().optional(),
  })
  .strict();
export type LaunchAdmissionInput = z.infer<typeof launchAdmissionInputSchema>;
export const launchAdmissionOutputSchema = z
  .object({
    mode: z.enum(['standalone', 'strict']),
    status: z.enum(['allowed', 'refused']),
    code: z.string().nullable(),
    detail: z.string().nullable(),
    host: z
      .object({
        id: z.string(),
        version: z.string(),
        policyVersion: z.number().int().nullable(),
      })
      .strict(),
    collection: collectionIdentitySchema.nullable(),
    binding: z
      .object({
        projectId: z.string(),
        environmentId: z.string(),
        providerId: z.string(),
        harness: z.string().nullable(),
        threadId: z.string().nullable(),
        task: z.string(),
        participant: z.string(),
        role: roleSchema,
        cwd: z.string(),
      })
      .strict(),
    selection: z
      .object({
        source: z.enum(['declared', 'verified-legacy']),
        sourcePath: z.string(),
        revision: z.string(),
        harnesses: z.array(z.string()),
      })
      .strict()
      .nullable(),
    attemptId: z.string().nullable(),
    preparation: z
      .object({
        checkout: z.string(),
        contextRevision: z.string(),
        receiptId: z.string(),
      })
      .strict()
      .nullable(),
  })
  .strict();
export type LaunchAdmissionOutput = z.infer<typeof launchAdmissionOutputSchema>;

export const hostContract = defineRpcContract({
  launchAdmission: { input: launchAdmissionInputSchema, output: launchAdmissionOutputSchema },
  rootScope: { input: z.object({ root: z.string().min(1) }).strict(), output: ownerScope },
  rootLaunch: {
    input: z.discriminatedUnion('operation', [
      z.object({ operation: z.literal('begin'), root: z.string().min(1), intent: z.string().uuid() }).strict(),
      z
        .object({
          operation: z.literal('complete'),
          root: z.string().min(1),
          intent: z.string().uuid(),
          threadId: z.string().min(1),
          ownerScope,
        })
        .strict(),
    ]),
    output: ownerScope,
  },
  runtimeDescribe: { input: emptySchema, output: z.object({ identity: buildIdentitySchema.nullable() }).strict() },
  messageOrderRebuild: {
    input: z.object({ root: z.string().min(1) }).strict(),
    output: z
      .object({
        root: z.string(),
        home: z.string(),
        head: z.string().nullable(),
        messages: z.number().int().nonnegative(),
        intents: z.number().int().nonnegative(),
        fences: z.number().int().nonnegative(),
        identity: buildIdentitySchema.nullable(),
      })
      .strict(),
  },
  prepareContext: { input: z.object(bound).strict(), output: hostContextSchema },
  hostContext: { input: z.object({ ...bound, args: hostReadSchema }).strict(), output: z.unknown() },
  canonical: { input: z.object({ ...bound, args: hostCallSchema }).strict(), output: z.unknown() },
  launchControl: {
    input: z.object({ ...bound, predecessor: commandGrantSchema.optional() }).strict(),
    output: controlOutcomeSchema,
  },
  controlPublish: {
    input: z
      .object({
        publication: controlPublicationSchema,
        initialize: z.boolean(),
        denyOnly: z.boolean(),
        expectedRevision: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
        binding: bindingSchema.optional(),
      })
      .strict(),
    output: z
      .object({ revision: z.number().int().positive(), reference: controlPublicationSchema.shape.reference })
      .strict(),
  },
  read: {
    input: z.object({ root: z.string(), name: z.string(), args: z.record(z.string(), z.unknown()) }).strict(),
    output: z.unknown(),
  },
  engine: { input: engineInput, output: z.unknown() },
});
