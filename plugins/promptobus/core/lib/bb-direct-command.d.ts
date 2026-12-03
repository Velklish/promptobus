import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
type DirectChild = ChildProcessByStdio<null, Readable, Readable>;
export interface DirectCommandReceipt {
    command: readonly string[];
    by: string;
    cwd: string;
    complete: boolean;
    exit: number | null;
    signal: NodeJS.Signals | null;
    error: string | null;
    [key: string]: unknown;
}
export interface DirectCommandInput {
    command: readonly string[];
    stem: string;
    by: string;
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    beforeSpawn?: (start: () => DirectChild) => unknown;
    onReceipt?: (receipt: DirectCommandReceipt, publishedSha256: string) => unknown;
    receiptFields?: Record<string, unknown>;
    spawnPlan?: {
        file: string;
        args: readonly string[];
        verbatim?: boolean;
    };
}
export declare function digestRegularEvidence(file: string, maximum: number, budgetMs?: number): {
    bytes: number;
    sha256: string;
};
export declare function publishCommandEvidence(file: string, content: string): void;
export declare function capturedStreamMatches(captured: {
    bytes: number;
    sha256: string;
}, stored: ReturnType<typeof digestRegularEvidence>): boolean;
export declare function assertBbDirectCommand(command: readonly string[]): void;
export declare function recordBbDirectCommand({ command, stem, by, cwd, env, beforeSpawn, onReceipt, receiptFields, spawnPlan, }: DirectCommandInput): Promise<{
    receipt: {
        command: readonly string[];
        by: string;
        cwd: string;
        exit: number | null;
        signal: NodeJS.Signals | null;
        error: string | null;
        complete: boolean;
        finalizationComplete?: boolean | undefined;
        finalizationError?: string | undefined;
        stdout: {
            bytes: number;
            sha256: string;
            file: string;
        };
        stderr: {
            bytes: number;
            sha256: string;
            file: string;
        };
    };
    exitCode: number;
}>;
export {};
