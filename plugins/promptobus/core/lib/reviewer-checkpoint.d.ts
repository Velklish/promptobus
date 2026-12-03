import type { Engine, ParticipantV1 } from '../dist/index.js';
export declare const CHECKPOINT_MARK = "Reviewer finding checkpoint\n";
export declare const CHECKPOINT_NAME = "review-findings.txt";
export type Subject = Record<'assignmentAfterId' | 'head' | 'base' | 'diffSha256', string>;
export declare function prepareCheckpoint(task: string, producer: ParticipantV1, session: string | null, input: unknown): {
    schema: string;
    task: string;
    participant: string;
    session: string;
    subject: Subject;
    report: string;
    reportBytes: number;
    reportSha256: string;
};
export interface Reference {
    messageId: string;
    artifactId: string;
    filename: string;
    sha256: string;
    size: number;
    session: string;
    subject: Subject;
}
export declare function writeRecoveryReports(diffPath: string, reports: readonly (Reference & {
    report: string;
})[], result: string | null): void;
export declare function readReviewerCheckpoints(engine: Engine, task: string, participant: ParticipantV1): {
    messageId: string;
    artifactId: string;
    filename: string;
    sha256: string;
    size: number;
    session: string;
    subject: Subject;
    report: string;
}[];
