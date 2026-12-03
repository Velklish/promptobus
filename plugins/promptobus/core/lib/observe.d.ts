import { type PromptobusHost } from '../dist/index.js';
export declare function observe(host: PromptobusHost, opts: {
    task?: string;
    after?: string;
    wait?: string;
}, env?: NodeJS.ProcessEnv): Promise<{
    schemaVersion: number;
    task: string;
    observedAt: string;
    status: string;
    closed: boolean;
    more: boolean;
    messages: {
        kind: string;
        id: string;
        task: string;
        at: string;
        type: string;
        from: string;
        to: string[];
        originTask?: string | undefined;
        body: string;
        truncated?: boolean | undefined;
    }[];
    changes: ({
        reason?: undefined;
        kind: string;
        task: string;
        at: string;
        status: "done";
        address?: undefined;
    } | {
        status?: undefined;
        kind: string;
        task: string;
        address: string;
        at: string | null;
        reason: string;
    } | {
        reason?: undefined;
        status?: undefined;
        kind: string;
        task: string;
        address: string;
        at: null;
    })[];
    nextCursor: string;
}>;
