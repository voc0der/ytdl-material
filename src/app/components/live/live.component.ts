import { BreakpointObserver } from '@angular/cdk/layout';
import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { map } from 'rxjs';
import { PostsService } from 'app/posts.services';
import { NARROW_SCREEN_QUERY } from 'app/utils/narrow-screen';
import { DiscoverComponent } from '../discover/discover.component';
import { DiscoverStateService } from '../discover/discover-state.service';

/**
 * The Live page: what is streaming on YouTube now, the most watched first, played over the page
 * without downloading it.
 *
 * It is Discover on its live feed, with state of its own, so the home page's Discover keeps the
 * feed it was left on. The state goes with the page, so coming back asks again who is live.
 */
@Component({
  selector: 'app-live',
  templateUrl: './live.component.html',
  changeDetection: ChangeDetectionStrategy.Eager,
  providers: [DiscoverStateService],
  imports: [DiscoverComponent]
})
export class LiveComponent {
  readonly postsService = inject(PostsService);
  // One stream per row on a phone, as the library lists its files there.
  readonly narrowScreen = toSignal(
    inject(BreakpointObserver).observe(NARROW_SCREEN_QUERY).pipe(map(state => state.matches)), {initialValue: false});

  constructor() {
    const state = inject(DiscoverStateService);
    state.source = {feed: 'live'};
    // There are no pills here to turn the filter off with.
    state.notInLibrary = false;
  }
}
