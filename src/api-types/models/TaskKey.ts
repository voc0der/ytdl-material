/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { TaskType } from './TaskType';

/**
 * A task's key. A synced playlist's task is spotify_playlist_ or youtube_playlist_ followed by the uid of its sync.
 */
export type TaskKey = (TaskType | string);
