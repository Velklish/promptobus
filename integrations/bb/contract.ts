import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';
import { controlPublicationSchema, controlOutcomeSchema, commandGrantSchema } from './control-schema.js';
import { buildIdentitySchema } from './build-identity.js';
import {
  artifactSchema,
  bindingSchema,
  emptySchema,
  hostCallSchema,
  hostContextSchema,
  hostReadSchema,
  mailboxSchema,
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

export const hostContract = defineRpcContract({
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
