/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { Schedule } from './Schedule';
import type { TaskKey } from './TaskKey';

export type UpdateTaskScheduleRequest = {
    task_key: TaskKey;
    new_schedule: Schedule;
};
