/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { SharedLinkType } from './SharedLinkType';

export type DeleteSharedLinkRequest = {
    type: SharedLinkType;
    id: string;
    /**
     * Whether it is a link that works once, as getSharedLinks says.
     */
    burn?: boolean;
};
