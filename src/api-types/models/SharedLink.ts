/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { SharedLinkType } from './SharedLinkType';

export type SharedLink = {
    type: SharedLinkType;
    title: string | null;
    is_audio: boolean;
    user_uid: string | null;
    /**
     * Whose link it is. Only in a list of every account's.
     */
    user_name?: string | null;
    /**
     * What deleteSharedLink calls it.
     */
    id: string;
    /**
     * Whether it works only once.
     */
    burn: boolean;
    /**
     * Where the link is, from the root of the server.
     */
    link_path: string | null;
    /**
     * When it was made, in milliseconds since the epoch. Only for links that work once.
     */
    created: number | null;
    /**
     * When it stops working, in milliseconds since the epoch. Null when it does not.
     */
    expires: number | null;
};
