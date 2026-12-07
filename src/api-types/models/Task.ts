/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { Schedule } from './Schedule';
import type { SpotifySync } from './SpotifySync';
import type { TaskKey } from './TaskKey';

export type Task = {
    key: TaskKey;
    title?: string;
    last_ran: number;
    last_confirmed: number;
    running: boolean;
    confirming: boolean;
    data: any;
    error: string;
    schedule: Schedule;
    /**
     * When the schedule next fires, in milliseconds since the epoch. Only set while the task is scheduled.
     */
    next_invocation?: number;
    /**
     * Counts from the last Auto-transcribe, Retrieve comments or Spotify playlist run. A Spotify
     * playlist's run counts tracks: listed by Spotify of the total its page gives, complete when
     * that is all of them, and tracks with a file in the library.
     */
    result?: { transcribed?: number; skipped?: number; failed?: number; retrieved?: number; updated?: number; empty?: number; deleted?: number;
        tracks?: number; listed?: number; total?: number | null; complete?: boolean; added?: number; removed?: number; kept?: number;
        waiting?: number; not_found?: number };
    spotify?: SpotifySync;
    options?: any;
};
