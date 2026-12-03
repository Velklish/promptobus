import { requireCurrentNativeLaunch } from './native-lifecycle.js';
import type { LibLaunchPlan } from './driver-runtime.js';
type ObservedSession = {
    sessionId: string | null | undefined;
    session: string | null | undefined;
};
type BindingAction = 'check' | 'revoke' | 'revoke-reviewer';
export declare function revokeFailedPointerLaunch(plan: LibLaunchPlan, error: unknown, owned: ObservedSession, undo: ReturnType<typeof bindBeforeLaunch>, retireNative: () => Promise<void>, beforeRevoke?: () => void): Promise<never>;
export declare function revokeFailedManagedLaunch(launch: LibLaunchPlan, error: unknown, afterRevoke?: () => void | Promise<void>, revokeRegistered?: () => Promise<void>, revokeReviewer?: () => void, beforeRevoke?: () => void): Promise<never>;
export declare function parseVersion(value: unknown): number[] | null;
export declare function versionLess(a: unknown, b: unknown): boolean;
export declare function sessionEnv(dropList: readonly string[] | null | undefined, base?: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv): {
    [x: string]: string | undefined;
};
export declare function sessionEnvFor(dropList: readonly string[] | null | undefined): (base?: NodeJS.ProcessEnv, extra?: NodeJS.ProcessEnv) => {
    [x: string]: string | undefined;
};
export declare function readRecordAt<T = Record<string, unknown>>(file: string): T | null;
type WakeSlot = {
    task: string;
    address: string;
};
export declare function joinWakeSession(home: string, declared: WakeSlot, primary: WakeSlot, session: string | null, record: {
    home?: unknown;
    task?: unknown;
    address?: unknown;
}, nativeId: unknown, file: string): string | null;
export declare function sayForeignWrite(home: string, task: string, addr: string, held: string, session: string | null, what: string): void;
export declare function bindBeforeLaunch(home: string | null, task: string | null, address: string | null, binding?: Record<string, unknown>, expected?: Parameters<typeof requireCurrentNativeLaunch>[1]): (() => void) | ((owned?: ObservedSession, action?: BindingAction) => true | undefined);
export {};
