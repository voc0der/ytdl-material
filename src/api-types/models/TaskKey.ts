/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { TaskType } from './TaskType';

/**
 * A task's key. A synced Spotify playlist's task is spotify_playlist_ followed by the uid of its sync.
 */
export type TaskKey = (TaskType | string);
