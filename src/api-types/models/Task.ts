/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { Schedule } from './Schedule';
import type { SpotifySync } from './SpotifySync';
import type { TaskKey } from './TaskKey';
import type { YouTubeSync } from './YouTubeSync';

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
     * Counts from the last Auto-transcribe, Retrieve comments, Spotify playlist or YouTube playlist
     * run. A synced playlist's run counts tracks or videos: listed of the total the playlist gives,
     * complete when that is all of them, and those with a file in the library. A YouTube playlist's
     * also counts videos made private or deleted that have no file.
     */
    result?: { transcribed?: number; skipped?: number; failed?: number; retrieved?: number; updated?: number; empty?: number; deleted?: number;
        tracks?: number; listed?: number; total?: number | null; complete?: boolean; added?: number; removed?: number; kept?: number;
        waiting?: number; not_found?: number; unavailable?: number };
    spotify?: SpotifySync;
    youtube?: YouTubeSync;
    options?: any;
};
