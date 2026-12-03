import type { ParticipantV1 } from '../dist/index.js';
import { reviewerFiles } from './reviewer-files.js';
import type { ServicePaths } from './service-state.js';
import type { ServiceClientGrant, ServiceClientLifetime, ServiceNativeBinding } from './service.js';
export declare class HttpFailure extends Error {
    readonly status: number;
    constructor(status: number, message: string);
}
export declare const CLIENT_ID: RegExp;
export declare const tokenEquals: (a: string, b: string) => boolean;
export declare const clientFile: (paths: ServicePaths, id: string) => string;
export declare function lifetimeOf(value: unknown): ServiceClientLifetime | null;
export declare function environmentOf(value: unknown): NodeJS.ProcessEnv;
export declare const nativeThreadId: (value: unknown) => value is string;
export declare function nativeBindingOf(value: unknown): ServiceNativeBinding | undefined;
export declare function filesOf(value: unknown): ServiceClientGrant['files'];
export declare function grantOf(value: unknown): ServiceClientGrant;
export declare function managedParticipant(proof: Extract<ServiceClientLifetime, {
    kind: 'managed';
}>, home: string): ParticipantV1 | null;
export type Liveness = 'alive' | 'dead' | 'unknown';
export interface LifetimeObservations {
    process(grant: ServiceClientGrant): Liveness;
    managed(grant: ServiceClientGrant, participant: ParticipantV1): Liveness;
}
export declare const unavailableObservations: LifetimeObservations;
export declare function lifetimeState(grant: ServiceClientGrant, home: string, observe: LifetimeObservations): Liveness;
export declare function requireManagedNativeIdentity(grant: ServiceClientGrant, nativeId: string, status: number): void;
export declare function requireLifetime(grant: ServiceClientGrant, home: string, observe: LifetimeObservations, status?: number): void;
export declare function privateReadGrants(paths: ServicePaths, files: NonNullable<ServiceClientGrant['files']>): ReturnType<typeof reviewerFiles>;
