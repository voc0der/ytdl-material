/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { Category } from './Category';

export type DatabaseFile = {
    /**
     * What the local AI model wrote for the file, read from the media sidecar when requesting file details.
     */
    transcript?: {
        text?: string;
        /**
         * The model that wrote it, or null when what the Whisper server wrote down is kept as it is.
         */
        model?: string | null;
        /**
         * What the Whisper server ran when it wrote down what is said, or null when the model heard the audio itself.
         */
        whisper_model?: string | null;
        /**
         * How it wrote up speech, or null when it was not given the audio.
         */
        audio_style?: 'exact' | 'brief' | 'detailed' | 'descriptive' | 'novel' | null;
        /**
         * How it described what is on screen, or off when it was not given frames.
         */
        vision_style?: 'off' | 'exact' | 'brief' | 'detailed' | 'descriptive' | 'novel';
        created_at?: string;
    };
    id: string;
    title: string;
    /**
     * Backup if thumbnailPath is not defined
     */
    thumbnailURL: string;
    /**
     * Where the downloaded thumbnail sits on the server. Informational only: the
     * image is served by the thumbnail endpoint, which is keyed on this file's uid,
     * because a path does not say who owns it.
     */
    thumbnailPath?: string;
    /**
     * When this server last made the file's cover art, in epoch ms. Clients add it to
     * the thumbnail endpoint's address, so new art is not shown from a cache of the old.
     * Absent for art that came with the download.
     */
    thumbnail_updated_at?: number;
    isAudio: boolean;
    /**
     * In seconds
     */
    duration: number;
    url: string;
    uploader: string;
    /**
     * In bytes
     */
    size: number;
    path: string;
    upload_date: string;
    uid: string;
    user_uid?: string;
    sharingEnabled?: boolean;
    /**
     * When sharing ends, in milliseconds since the epoch. Past it, this is not shared,
     * whatever sharingEnabled says.
     */
    share_expires?: number | null;
    /**
     * The id in the file's short link, /s/{share_id}, which opens it in the player.
     */
    share_id?: string;
    category?: Category;
    view_count?: number;
    local_view_count?: number;
    sub_id?: string;
    registered?: number;
    /**
     * In pixels, only for videos
     */
    height?: number;
    /**
     * In Kbps
     */
    abr?: number;
    /**
     * Video codec of the file on disk, such as h264, hevc, av1 or vp9. Null for a file with no video. Absent until the file has been probed.
     */
    vcodec?: string | null;
    /**
     * Audio codec of the file on disk, such as aac, opus or mp3. Null for a file with no audio. Absent until the file has been probed.
     */
    acodec?: string | null;
    source_id?: string | null;
    source_extractor?: string | null;
    duplicate_key?: string | null;
    /**
     * Chapter metadata from the sidecar .info.json file, when available
     */
    chapters?: Array<{
        title: string;
        start_time: number;
        end_time: number;
    }>;
    subtitles?: Array<{
        label: string;
        language: string;
        kind?: string;
        default?: boolean;
    }>;
    favorite: boolean;
};
