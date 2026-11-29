/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { Schedule } from './Schedule';
import type { TaskType } from './TaskType';

export type Task = {
    key: TaskType;
    title?: string;
    last_ran: number;
    last_confirmed: number;
    running: boolean;
    confirming: boolean;
    data: any;
    error: string;
    schedule: Schedule;
    /**
     * When the schedule next fires, in milliseconds since the epoch. Only set while the task is scheduled.
     */
    next_invocation?: number;
    result?: { transcribed?: number; skipped?: number; failed?: number; retrieved?: number; updated?: number; empty?: number; deleted?: number };
    options?: any;
};
