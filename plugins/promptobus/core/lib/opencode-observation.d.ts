import type { HolderActionFence } from './opencode-session.js';
import { type ObservationEvent, type ObservationProtocol } from './observed-session.js';
type NativeRow = {
    id: string;
    type: string;
    text?: string;
    outcome?: string;
    error?: {
        message?: string;
    };
    time?: {
        completed?: number;
    };
    content?: Part[];
};
type Part = {
    type: string;
    id?: string;
    text?: string;
    name?: string;
    state?: ToolState;
};
type ToolState = {
    status?: string;
    input?: unknown;
    metadata?: Record<string, unknown>;
    content?: {
        type: string;
        text?: string;
    }[];
    error?: unknown;
};
type Source = {
    home?: string | null;
    task?: string | null;
    sessionId?: string | null;
    url?: string | null;
    password?: string | null;
    launchId?: string | null;
    holderPid?: number | null;
    cwd?: string;
};
type ShellSample = {
    id: string;
    cursor: number;
    output: string;
};
export declare function openCodeObservation(history?: Iterable<ObservationEvent>, cwd?: string, protocol?: ObservationProtocol, nativeVersion?: 1 | 2): (value: unknown, closing?: boolean, append?: (events: ObservationEvent[]) => boolean, shells?: Map<string, ShellSample>) => ObservationEvent[] | null;
export declare function readOpenCodeObservationHistory(read: (cursor?: string) => Promise<{
    status: number;
    data: unknown;
}>, anchor: string | undefined): Promise<NativeRow[] | null>;
export declare function startOpenCodeObservation(file: string, source: Source): void;
export declare function finishOpenCodeObservation(source: Source, perform?: HolderActionFence): Promise<void>;
export {};
