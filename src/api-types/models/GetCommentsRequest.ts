/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type GetCommentsRequest = {
    /**
     * File UID
     */
    uid: string;
    /**
     * The owner of a share link's file
     */
    uuid?: string;
    /**
     * The shared playlist the file is watched through
     */
    playlist_id?: string;
};
