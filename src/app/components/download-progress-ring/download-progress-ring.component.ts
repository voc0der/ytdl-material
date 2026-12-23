import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import { MatIcon } from '@angular/material/icon';

// What the ring is showing: downloads under way, every one of them done, one or more failed,
// subscriptions being checked with nothing downloading, or nothing at all (the menu can stay open
// after the last download is cancelled).
export type DownloadRingState = 'active' | 'complete' | 'failed' | 'checking' | 'idle';

// The arc runs round a circle of this radius, 3px wide, inside a 32px box.
const RADIUS = 14;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * The toolbar's downloads glyph: a ring that fills with how far the downloads have got, with
 * that percentage in the middle. Until any download has a percentage to give, the ring spins.
 * Done, it turns green around a check; failed, red around an exclamation mark. Colour is never
 * the only sign, so each of those has its symbol too. Checking subscriptions is never part way,
 * so it spins, around their symbol rather than a number.
 *
 * It only draws. The button around it carries the label and does the clicking.
 */
@Component({
  selector: 'app-download-progress-ring',
  templateUrl: './download-progress-ring.component.html',
  styleUrls: ['./download-progress-ring.component.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [MatIcon],
  host: {
    'aria-hidden': 'true',
    '[attr.data-state]': 'state()',
    '[class.is-indeterminate]': 'indeterminate()'
  }
})
export class DownloadProgressRingComponent {
  // 0 to 100, or null while no download has said how far it is.
  readonly percent = input<number | null>(null);
  readonly state = input<DownloadRingState>('active');
  // How many downloads the percentage is the average of, or how many checks are left. Shown once
  // there is more than one.
  readonly count = input(0);
  // Set while downloads carry on after one of their batch failed.
  readonly failed = input(false);

  readonly radius = RADIUS;
  readonly circumference = CIRCUMFERENCE;

  readonly indeterminate = computed(() => this.state() === 'checking' || (this.state() === 'active' && this.percent() === null));

  // How much of the circle the arc covers, out of 100. A finished or failed ring is whole, and a
  // spinning one is a quarter.
  readonly arc = computed(() => {
    switch (this.state()) {
      case 'complete':
      case 'failed':
        return 100;
      case 'idle':
        return 0;
      default:
        return this.indeterminate() ? 25 : clampPercent(this.percent());
    }
  });

  readonly dashOffset = computed(() => CIRCUMFERENCE * (1 - this.arc() / 100));

  // Whole percent, rounded down, so the ring never reads 100 before the download is done.
  readonly label = computed(() => Math.floor(clampPercent(this.percent())));

  readonly countLabel = computed(() => this.count() > 99 ? '99+' : `${this.count()}`);
}

function clampPercent(value: number | null): number {
  if (value === null || !Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, value));
}
