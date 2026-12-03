/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { FileType } from './FileType';
export type RemoteStream = {
    /**
     * Pass to streamRemote.
     */
    id: string;
    title: string;
    uploader: string | null;
    thumbnail: string | null;
    /**
     * Seconds. Null for a live stream, or when the source does not say.
     */
    duration: number | null;
    webpage_url: string;
    is_live: boolean;
    /**
     * direct streams seek by byte range; remux streams seek by asking again with start.
     */
    mode: RemoteStream.mode;
    type: FileType;
};
export namespace RemoteStream {
    /**
     * direct streams seek by byte range; remux streams seek by asking again with start.
     */
    export enum mode {
        DIRECT = 'direct',
        REMUX = 'remux',
    }
}

