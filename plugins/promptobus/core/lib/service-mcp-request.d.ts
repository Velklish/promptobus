import type { IncomingHttpHeaders } from 'node:http';
import type { PromptobusHost } from '../dist/index.js';
import { busConnection } from './server.js';
import type { ServiceWarden } from './service-warden.js';
import type { ServicePaths } from './service-state.js';
import type { ServiceClientGrant, ServiceHostFactory } from './service.js';
import type { HarnessContext } from './harness-home.js';
interface ConnectionRecord {
    id: string;
    client: string;
    endpoint: Endpoint;
    protocol: string;
    initialized: boolean;
}
type Endpoint = 'bus' | 'reviewer_files';
interface ClientContext {
    grant: ServiceClientGrant;
    host: PromptobusHost;
    env: Readonly<NodeJS.ProcessEnv>;
}
export declare function readMcpConnection(paths: ServicePaths, id: string): ConnectionRecord | null;
interface RequestOwner {
    host: PromptobusHost;
    env: NodeJS.ProcessEnv;
    paths: ServicePaths;
    runtime: string;
    createHost: ServiceHostFactory;
    expectedHarness: HarnessContext;
    warden: Pick<ServiceWarden, 'observe'>;
    requireProcessLifetime(grant: ServiceClientGrant, status: number): Promise<void>;
    proveNativeBinding(grant: ServiceClientGrant): Promise<void>;
    finalizeStandaloneStartup(grant: ServiceClientGrant): Promise<void>;
    isClosing(): boolean;
}
interface McpRequest {
    endpoint: Endpoint;
    method?: string;
    headers: IncomingHttpHeaders;
    readBody(): Promise<unknown>;
}
interface McpReply {
    status: number;
    headers?: Record<string, string>;
    body?: unknown;
}
export declare function createMcpRequests({ paths, host, runtime, env, createHost, expectedHarness, warden, requireProcessLifetime, proveNativeBinding, finalizeStandaloneStartup, isClosing, }: RequestOwner, connectBus?: typeof busConnection): {
    handle: (request: McpRequest) => Promise<McpReply>;
    grants: () => ServiceClientGrant[];
    currentGrant: (grant: ServiceClientGrant) => ServiceClientGrant;
    contextFor: (grant: ServiceClientGrant, revalidate: () => Promise<unknown>) => Promise<ClientContext>;
    forgetClient: (id: string) => void;
    rememberContext: (context: ClientContext) => Map<string, ClientContext>;
    mutationPending: (nonce: string) => boolean;
};
export {};
