/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { TaskKey } from './TaskKey';

export type UpdateTaskDataRequest = {
    task_key: TaskKey;
    new_data: any;
};
