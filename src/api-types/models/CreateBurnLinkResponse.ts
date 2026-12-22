/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

export type CreateBurnLinkResponse = {
    success: boolean;
    /**
     * Where the link is, from the root of the server, such as s/burn/{slug}.
     */
    link_path: string;
    /**
     * When it stops working, which the settings may have brought forward. Null when it does not.
     */
    expires: number | null;
};
