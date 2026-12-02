import { z } from 'zod';

export const observationDirectory = 'promptobus-observations';
export const observationChunkBytes = 512 * 1024;
const sourceKeySchema = z.string().regex(/^[a-f0-9]{64}$/);
const positionSchema = z.object({ frame: z.number().int().nonnegative(), offset: z.number().int().nonnegative() });
export const sessionFeedInput = z.object({
  storageRootPath: z.string().min(1),
  positions: z.record(sourceKeySchema, positionSchema),
  parked: z.array(sourceKeySchema).optional(),
});
export const observationHeader = z.object({
  version: z.literal(1),
  sourceKey: sourceKeySchema,
  nativeSessionId: z.string().min(1).max(512),
  driver: z.enum(['codex', 'opencode']),
  title: z.string().min(1).max(512),
});
export const observationEvents = z.array(z.object({ type: z.string() }).passthrough());
export const sessionFeedOutput = z.array(
  observationHeader.extend({
    chunks: z.array(z.object({ data: z.string(), complete: z.boolean() })).max(128),
    next: positionSchema,
  }),
);
export type SessionFeedInput = z.infer<typeof sessionFeedInput>;
export type SessionFeed = z.infer<typeof sessionFeedOutput>;
export type ObservationCursors = Record<string, { frame: number; count: number }>;
export type ObservationSource = {
  parentThreadId: string;
  sourceKey: string;
  nativeSessionId: string;
  providerId: string;
  title: string;
};
export type ObservationPublisher = {
  experimental_observedNativeProtocolVersion?: 2;
  experimental_publishObservedThread?: (
    args: ObservationSource & {
      after: number;
      events: z.infer<typeof observationEvents>;
    },
  ) => { threadId: string; cursor: number };
  experimental_openObservedNativeThread?: (
    source: ObservationSource,
  ) => (batch: { after: number; events: z.infer<typeof observationEvents> }) => { threadId: string; cursor: number };
};
