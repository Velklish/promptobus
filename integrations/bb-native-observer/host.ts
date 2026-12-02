import { randomUUID } from 'node:crypto';
import { experimental_defineHostEntry } from '@get-bb/plugin-sdk';
import { hostContract } from './contract.js';
import { readBoard, readPieceHistory } from './board.js';
import { readOwnerFeed, readProjection, readTasks } from './projection.js';
import { readSessionFeed } from './session-feed-host.js';

const instance = randomUUID();
export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    sessionFeed: readSessionFeed,
    snapshot: (selection) => readProjection(selection, instance, process.pid),
    tasks: (selection) => readTasks(selection),
    ownerFeed: (selection) => readOwnerFeed(selection),
    board: (roots) => readBoard(roots, instance, process.pid),
    pieceHistory: (selection) => readPieceHistory(selection),
  },
});
