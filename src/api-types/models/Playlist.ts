/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type Playlist = {
    name: string;
    uids: Array<string>;
    id: string;
    thumbnailURL: string;
    /**
     * Informational only, as on DatabaseFile.
     */
    thumbnailPath?: string;
    /**
     * A playlist has no thumbnail of its own -- it borrows the thumbnail of a file it
     * contains, the one it plays first, or for an automatic one a file of its category.
     * This is the uid of that file, and it is what the thumbnail endpoint expects.
     * Absent when that file has no thumbnail on the server.
     */
    thumbnailFileUid?: string;
    /**
     * The thumbnail_updated_at of the file the thumbnail is borrowed from.
     */
    thumbnail_updated_at?: number;
    registered: number;
    duration: number;
    /**
     * How many files the playlist holds. Only automatic playlists carry it, as they
     * have no uids array to count; for a normal playlist, count uids.
     */
    file_count?: number;
    user_uid?: string;
    auto?: boolean;
    sharingEnabled?: boolean;
    /**
     * When sharing ends, in milliseconds since the epoch. Past it, this is not shared,
     * whatever sharingEnabled says.
     */
    share_expires?: number | null;
    /**
     * The id in the playlist's short link, /s/{share_id}. Automatic playlists have none.
     */
    share_id?: string;
    /**
     * Subscription whose downloads are automatically appended to this playlist
     */
    source_sub_id?: string;
    /**
     * For a playlist copied from a subscribed channel, the id of the channel's playlist
     */
    source_playlist_id?: string;
    /**
     * For the playlist a synced Spotify playlist fills, the uid of the sync
     */
    source_spotify_uid?: string;
    /**
     * For the playlist a synced YouTube playlist fills, the uid of the sync
     */
    source_youtube_uid?: string;
    /**
     * Whether every file of the playlist is audio. Kept with the playlist and set whenever its
     * files change, or one of them is deleted. A playlist with no files is not.
     */
    audio_only?: boolean;
};
