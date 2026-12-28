import { ChangeDetectionStrategy, Component, EventEmitter, Input, OnChanges, Output } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { MatSlideToggle } from '@angular/material/slide-toggle';
import { Schedule, Task, TaskKey, TaskType } from 'api-types';
import { isSpotifyTask, isSyncTask, isYouTubeSyncTask } from 'app/components/tasks/task-info';
import { PostsService } from 'app/posts.services';
import { PickerComponent, type PickerOption } from 'app/components/picker/picker.component';
import { toDateInput } from 'app/utils/date-input';
import { Observable, forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';

/** How often a task repeats, which is the only part of a schedule worth a choice. */
export type RepeatChoice = 'off' | 'hourly' | 'every_3_hours' | 'every_6_hours' | 'every_12_hours' | 'daily' | 'weekly' | 'once';

export const REPEAT_OPTIONS: PickerOption<RepeatChoice>[] = [
  { value: 'off', label: $localize`Off` },
  { value: 'hourly', label: $localize`Hourly` },
  { value: 'every_3_hours', label: $localize`Every 3 hours` },
  { value: 'every_6_hours', label: $localize`Every 6 hours` },
  { value: 'every_12_hours', label: $localize`Every 12 hours` },
  { value: 'daily', label: $localize`Daily` },
  { value: 'weekly', label: $localize`Weekly` },
  { value: 'once', label: $localize`Once` }
];

/** The choices that repeat every few hours, and how many hours apart their runs are. */
const EVERY_HOURS: Partial<Record<RepeatChoice, number>> = {
  hourly: 1,
  every_3_hours: 3,
  every_6_hours: 6,
  every_12_hours: 12
};

// Monday first, which is what the backend's dayOfWeek 0-6 means here.
export const WEEKDAY_LABELS = [
  $localize`:Monday initial:M`,
  $localize`:Tuesday initial:T`,
  $localize`:Wednesday initial:W`,
  $localize`:Thursday initial:T`,
  $localize`:Friday initial:F`,
  $localize`:Saturday initial:S`,
  $localize`:Sunday initial:S`
];

const WEEKDAY_NAMES = [
  $localize`Monday`, $localize`Tuesday`, $localize`Wednesday`, $localize`Thursday`,
  $localize`Friday`, $localize`Saturday`, $localize`Sunday`
];

/**
 * When a task runs and how it behaves, on the task's own card rather than in a dialog. It
 * opens on what the task has now, and Save writes back only what was changed and closes.
 */
// How Auto-transcribe writes up what the model hears and sees, in the task's options.
const SPEECH_OPTIONS: PickerOption<string>[] = [
  {value: 'exact', label: $localize`Exact`, detail: $localize`Word for word`},
  {value: 'brief', label: $localize`Brief`, detail: $localize`A short summary`},
  {value: 'detailed', label: $localize`Detailed`, detail: $localize`Notes on every point`},
  {value: 'descriptive', label: $localize`Descriptive`, detail: $localize`Words and other sounds`},
  {value: 'novel', label: $localize`Novel`, detail: $localize`Retold as a story`}
];

const VISUAL_CUE_OPTIONS: PickerOption<string>[] = [
  {value: 'off', label: $localize`:Visual cues setting|No visual cues are added:Off`},
  {value: 'exact', label: $localize`Exact`, detail: $localize`On-screen text, stated plainly`},
  {value: 'brief', label: $localize`Brief`, detail: $localize`Only what matters most`},
  {value: 'detailed', label: $localize`Detailed`, detail: $localize`What helps follow along`},
  {value: 'descriptive', label: $localize`Descriptive`, detail: $localize`People, places and mood`},
  {value: 'novel', label: $localize`Novel`, detail: $localize`Woven in as scenery`}
];

// What a synced Spotify playlist downloads its tracks as.
const SPOTIFY_TYPE_OPTIONS: PickerOption<string>[] = [
  {value: 'audio', label: $localize`Audio`, detail: $localize`Songs from YouTube Music`},
  {value: 'video', label: $localize`Video`, detail: $localize`Music videos from YouTube`}
];

// What a synced YouTube playlist downloads its videos as.
const YOUTUBE_TYPE_OPTIONS: PickerOption<string>[] = [
  {value: 'audio', label: $localize`Audio`, detail: $localize`The audio of each video`},
  {value: 'video', label: $localize`Video`, detail: $localize`Each video as it is`}
];

// The options a run of the task switches off again.
const ONE_TIME_OPTIONS: { [key in TaskType]?: string[] } = {
  [TaskType.RETRIEVE_COMMENTS]: ['delete_all'],
  [TaskType.GENERATE_TRICKPLAY]: ['redo_all', 'delete_all']
};

@Component({
  selector: 'app-task-settings',
  templateUrl: './task-settings.component.html',
  styleUrls: ['./task-settings.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [FormsModule, MatSlideToggle, PickerComponent]
})
export class TaskSettingsComponent implements OnChanges {
  @Input() task: Task = null;
  /** Emitted once the panel is done with, whether anything was saved or not. */
  @Output() closed = new EventEmitter<void>();

  readonly repeatOptions = REPEAT_OPTIONS;
  readonly weekdayLabels = WEEKDAY_LABELS;
  readonly weekdayNames = WEEKDAY_NAMES;
  readonly repeatLabel = $localize`Repeat`;
  readonly timeLabel = $localize`Time`;
  readonly dateLabel = $localize`Date`;
  readonly speechLabel = $localize`Speech`;
  readonly visualCuesLabel = $localize`Visual cues`;
  readonly speechOptions = SPEECH_OPTIONS;
  readonly visualCueOptions = VISUAL_CUE_OPTIONS;
  readonly syncTypeLabel = $localize`:Setting of what a synced Spotify playlist downloads:Download as`;

  repeat: RepeatChoice = 'off';
  days_of_week: number[] = [];
  // "HH:MM", as an <input type="time"> reads and writes it.
  time = '';
  // "YYYY-MM-DD", as an <input type="date"> reads and writes it.
  date = '';
  options: Record<string, any> = {};
  saving = false;

  private saved_schedule = '';
  private saved_options = '';
  private loaded_key: TaskKey = null;

  constructor(private postsService: PostsService) { }

  // The page polls, so the task object is replaced every few seconds. Re-reading on each of
  // those would wipe what is being typed, so the panel only loads when it opens on a new task.
  ngOnChanges(): void {
    if (this.task?.key === this.loaded_key) {
      this.syncOneTimeOptions();
      return;
    }
    this.loaded_key = this.task?.key ?? null;
    this.readTask();
  }

  // A panel left open must not save an option back on that a run has switched off since.
  private syncOneTimeOptions(): void {
    const one_time = ONE_TIME_OPTIONS[this.task?.key as TaskType];
    if (!one_time) return;
    const saved = JSON.parse(this.saved_options);
    const switched_off = one_time.filter(option => saved[option] === true && this.task.options?.[option] === false);
    if (switched_off.length === 0) return;
    const off = Object.fromEntries(switched_off.map(option => [option, false]));
    this.saved_options = JSON.stringify({...saved, ...off});
    this.options = {...this.options, ...off};
  }

  get timeZone(): string | null {
    try {
      return Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
    } catch {
      return null;
    }
  }

  get today(): string {
    return toDateInput(new Date());
  }

  /** How many hours apart the runs are, for a choice that repeats every few hours. */
  get everyHours(): number | null {
    return EVERY_HOURS[this.repeat] ?? null;
  }

  get hasOwnOptions(): boolean {
    return this.task?.key === TaskType.DELETE_OLD_FILES;
  }

  get hasTranscriptionOptions(): boolean {
    return this.task?.key === TaskType.AUTO_TRANSCRIBE;
  }

  get hasCommentOptions(): boolean {
    return this.task?.key === TaskType.RETRIEVE_COMMENTS;
  }

  get hasTrickplayOptions(): boolean {
    return this.task?.key === TaskType.GENERATE_TRICKPLAY;
  }

  get commentLimitInvalid(): boolean {
    if (!this.hasCommentOptions) return false;
    const limit = Number(this.options['max_comments']);
    return !Number.isSafeInteger(limit) || limit < 1 || limit > 10000;
  }

  // What the saved settings say can be heard and seen: speech by a Whisper server or by the
  // model itself. Visual cues are only offered when the model can see.
  get speechEnabled(): boolean {
    const ai = this.postsService.config?.Advanced?.ai;
    return ai?.audio === true || !!ai?.whisper_url?.trim();
  }

  get visionEnabled(): boolean {
    return this.postsService.config?.Advanced?.ai?.vision === true;
  }

  get transcriptionLimitInvalid(): boolean {
    if (!this.hasTranscriptionOptions) return false;
    const limit = Number(this.options['max_files']);
    return !Number.isSafeInteger(limit) || limit < 1 || limit > 1000;
  }

  get hasCodecOptions(): boolean {
    return this.task?.key === TaskType.CODEC_DISCOVERY;
  }

  // A synced playlist's only option: whether it downloads audio or video.
  get hasSyncOptions(): boolean {
    return isSyncTask(this.task);
  }

  get isYouTubeSync(): boolean {
    return isYouTubeSyncTask(this.task);
  }

  get syncTypeOptions(): PickerOption<string>[] {
    return isSpotifyTask(this.task) ? SPOTIFY_TYPE_OPTIONS : YOUTUBE_TYPE_OPTIONS;
  }

  get hasDuplicateOptions(): boolean {
    return this.task?.key === TaskType.DUPLICATE_FILES_CHECK;
  }

  /**
   * Blank leaves the age unset, and the task deletes nothing. Anything else has to be more
   * than zero days: a negative age puts the cutoff in the future, and every file is older.
   */
  get thresholdInvalid(): boolean {
    if (!this.hasOwnOptions) return false;
    const threshold = this.options['threshold_days'];
    if (threshold === '' || threshold === null || threshold === undefined) return false;
    return !(Number(threshold) > 0);
  }

  /** Blank reads as no limit, the same as 0. */
  setMaxConversions(value: unknown): void {
    const parsed = Math.floor(Number(value));
    this.setOption('max_conversions', Number.isFinite(parsed) && parsed > 0 ? parsed : 0);
  }

  get changed(): boolean {
    return JSON.stringify(this.buildSchedule()) !== this.saved_schedule
      || JSON.stringify(this.options) !== this.saved_options;
  }

  /** A schedule is only complete once it has a time, and a date too when it runs once. */
  get incomplete(): boolean {
    if (this.repeat === 'off') return false;
    if (!this.time) return true;
    if (this.repeat === 'once' && !this.date) return true;
    return this.repeat === 'weekly' && this.days_of_week.length === 0;
  }

  /** A single run at a time already gone by would never happen. */
  get alreadyPassed(): boolean {
    if (this.repeat !== 'once' || !this.time || !this.date) return false;
    return onceAt(this.date, this.time).getTime() <= Date.now();
  }

  chooseRepeat(repeat: RepeatChoice): void {
    this.repeat = repeat;
    // Something to start from, so a schedule is never saved half-filled.
    if (repeat !== 'off' && !this.time) this.time = '03:00';
    // The next time that comes round. Today's 03:00 has gone by for most of the day, and a
    // run set for it would never happen.
    if (repeat === 'once' && !this.date) this.date = this.nextDateAt(this.time);
    if (repeat === 'weekly' && this.days_of_week.length === 0) this.days_of_week = [0];
  }

  toggleDay(day: number): void {
    this.days_of_week = this.days_of_week.includes(day)
      ? this.days_of_week.filter(selected_day => selected_day !== day)
      : [...this.days_of_week, day].sort((day1, day2) => day1 - day2);
  }

  isDaySelected(day: number): boolean {
    return this.days_of_week.includes(day);
  }

  setOption(key: string, value: unknown): void {
    this.options = {...this.options, [key]: value};
  }

  save(): void {
    if (this.saving || !this.task || this.incomplete || this.thresholdInvalid || this.transcriptionLimitInvalid || this.commentLimitInvalid
      || this.alreadyPassed) return;

    const schedule = this.buildSchedule();
    const schedule_changed = JSON.stringify(schedule) !== this.saved_schedule;
    const options_changed = JSON.stringify(this.options) !== this.saved_options;
    if (!schedule_changed && !options_changed) {
      this.closed.emit();
      return;
    }

    this.saving = true;
    const requests: Observable<unknown>[] = [];
    if (schedule_changed) {
      requests.push(this.postsService.updateTaskSchedule(this.task.key, schedule).pipe(catchError(() => of({success: false}))));
    }
    if (options_changed) {
      requests.push(this.postsService.updateTaskOptions(this.task.key, this.options).pipe(catchError(() => of({success: false}))));
    }

    forkJoin(requests).subscribe(results => {
      this.saving = false;
      if (results.some(result => !result || !result['success'])) {
        this.postsService.openSnackBar($localize`Couldn't save the task settings.`);
        return;
      }
      this.closed.emit();
    });
  }

  cancel(): void {
    this.readTask();
    this.closed.emit();
  }

  private readTask(): void {
    this.options = JSON.parse(JSON.stringify(this.task?.options ?? {}));
    this.readSchedule(this.task?.schedule);
    this.saved_schedule = JSON.stringify(this.buildSchedule());
    this.saved_options = JSON.stringify(this.options);
  }

  private readSchedule(schedule: Schedule): void {
    if (!schedule) {
      this.repeat = 'off';
      this.days_of_week = [];
      this.time = '';
      this.date = '';
      return;
    }

    if (schedule.type === 'recurring') {
      this.time = toTimeInput(schedule.data?.hour ?? 0, schedule.data?.minute ?? 0);
      this.days_of_week = Array.isArray(schedule.data?.dayOfWeek) ? [...schedule.data.dayOfWeek] : [];
      const every_hours = (Object.keys(EVERY_HOURS) as RepeatChoice[]).find(choice => EVERY_HOURS[choice] === schedule.data?.everyHours);
      this.repeat = every_hours ?? (this.days_of_week.length > 0 ? 'weekly' : 'daily');
      this.date = '';
      return;
    }

    const scheduled_at = new Date(schedule.data?.timestamp);
    this.repeat = 'once';
    this.days_of_week = [];
    this.time = toTimeInput(scheduled_at.getHours(), scheduled_at.getMinutes());
    this.date = toDateInput(scheduled_at);
  }

  private buildSchedule(): Schedule | null {
    if (this.repeat === 'off' || this.incomplete) return null;

    const time_zone = this.timeZone;

    if (this.repeat === 'once') {
      return {type: 'timestamp', data: {timestamp: onceAt(this.date, this.time).getTime(), tz: time_zone}};
    }

    const [hours, minutes] = this.time.split(':').map(part => parseInt(part, 10));
    const data: Schedule['data'] = {hour: hours, minute: minutes, tz: time_zone};
    if (this.everyHours) data.everyHours = this.everyHours;
    if (this.repeat === 'weekly') data.dayOfWeek = [...this.days_of_week];
    return {type: 'recurring', data: data};
  }

  private nextDateAt(time: string): string {
    if (onceAt(this.today, time).getTime() > Date.now()) return this.today;
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    return toDateInput(tomorrow);
  }
}

/** The moment a date field and a time field name together, in local time. */
function onceAt(date: string, time: string): Date {
  const [year, month, day] = date.split('-').map(part => parseInt(part, 10));
  const [hours, minutes] = time.split(':').map(part => parseInt(part, 10));
  return new Date(year, month - 1, day, hours, minutes, 0, 0);
}

function toTimeInput(hours: number, minutes: number): string {
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}`;
}
