/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { TaskKey } from './TaskKey';

export type UpdateTaskOptionsRequest = {
    task_key: TaskKey;
    new_options: any;
};
