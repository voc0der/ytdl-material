/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { FileType } from './FileType';
export type CreateStreamRequest = {
    /**
     * One http or https link.
     */
    url: string;
    type?: FileType;
    /**
     * Tallest video to stream, between 144 and 4320. Defaults to 1080.
     */
    maxHeight?: number | null;
};

