import type { JsonRpcMessage } from '../dist/mcp/server.js';
import type { ServicePaths } from './service-state.js';
export declare function dispatch(paths: ServicePaths, session: {
    id: string;
    endpoint: string;
}, message: JsonRpcMessage, connection: {
    handle(message: JsonRpcMessage): object | null;
}, rootNonce?: string): object | null;
export declare function requireKnownRootOutcomes(paths: ServicePaths, nonce: string): void;
