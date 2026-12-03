export declare const OBSERVATION_DIRECTORY = "promptobus-observations";
export type ObservationProtocol = 'legacy' | 'native';
type Origin = {
    threadId: string;
    storage: string;
    protocol?: ObservationProtocol;
    nativeVersion?: 1 | 2;
};
export type ObservationEvent = {
    type: string;
    turnId?: string;
} & Record<string, unknown>;
export declare function bbObservationFields(env?: NodeJS.ProcessEnv): {
    bbObservation?: Origin;
};
export declare function openObservedSession(home: string | null | undefined, task: string | null | undefined, driver: 'codex' | 'opencode', nativeSessionId: string, title: string): (((fileEvents: readonly ObservationEvent[], stoppedLaunchId?: string) => boolean) & {
    file: string;
    history: () => Generator<ObservationEvent>;
    isFinished: (launchId: string) => boolean;
    protocol: ObservationProtocol;
    nativeVersion: 1 | 2;
}) | null;
export declare function bufferObservation(append: (events: ObservationEvent[]) => boolean): ((events: ObservationEvent[]) => void) & {
    flush: () => boolean;
};
export {};
