/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { DatabaseFile } from './DatabaseFile';
import type { Playlist } from './Playlist';

export type GetPlaylistResponse = {
    playlist: Playlist;
    success: boolean;
    /**
     * File objects for every uid in the playlist's uids property, in the same order
     */
    file_objs?: Array<DatabaseFile>;
    /**
     * Whether Retrieve comments leaves this playlist out: it is a synced Spotify playlist with
     * the task's Exclude Spotify playlists option on, or a synced YouTube Music playlist with its
     * Exclude YouTube Music playlists option on. The player then plays it as music when every
     * file is audio.
     */
    comments_excluded?: boolean;
};
