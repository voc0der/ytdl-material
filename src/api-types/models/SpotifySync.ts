/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { FileType } from './FileType';

export type SpotifySync = {
    uid: string;
    url: string;
    name: string;
    type: FileType;
    cover_url?: string | null;
    /**
     * The library playlist it fills, once it has a track.
     */
    playlist_id?: string | null;
    user_uid?: string | null;
    /**
     * Whose library it fills, in multi-user mode.
     */
    user_name?: string | null;
};
