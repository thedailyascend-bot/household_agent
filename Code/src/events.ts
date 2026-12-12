import { EventEmitter } from 'node:events';

/** In-process events: 'message' (any stored message), 'clock' (time skipped). Feeds the simulator's live view. */
export const bus = new EventEmitter();
bus.setMaxListeners(100);
