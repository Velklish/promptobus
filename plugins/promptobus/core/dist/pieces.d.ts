import type { MessageV1, ParticipantV1 } from './v1/index.js';
type Header = Pick<MessageV1, 'id' | 'sender' | 'recipients' | 'type'>;
/** One piece of work: its slug, the step that holds it and its participants by step. */
export interface Piece {
    readonly slug: string;
    /** The holding step; `null` once every step from the piece's first one has a current result. */
    readonly step: string | null;
    /** The participant of each step the piece has one at, in pipeline order. */
    readonly participants: readonly {
        readonly step: string;
        readonly id: string;
    }[];
}
/** The participant's newest result after its current assignment — the newest task or review sent to it
 * past its recorded boundary — or `null`; a participant without a valid boundary has none. */
export declare function currentResult<T extends Header>(participant: ParticipantV1 | null | undefined, messages: readonly T[]): T | null;
/** Pieces in step order, done last: held by the first step from the piece's first participant whose
 * participant is missing or has no current result. An address whose prefix is not in `steps` is skipped. */
export declare function piecesOf(participants: readonly ParticipantV1[], messages: readonly Header[], steps: readonly string[]): Piece[];
export {};
