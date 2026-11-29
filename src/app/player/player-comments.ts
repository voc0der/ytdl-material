import { Subscription } from 'rxjs';
import type { PostsService } from 'app/posts.services';
import type { CommentRetrievalStatusResponse, VideoComment } from '../../api-types';

// Retrieving takes from a few seconds to minutes, so the page asks how it is going.
export const COMMENT_POLL_INTERVAL_MS = 2000;

/** The file playing, and what a read of it has to say to be allowed. */
export interface CommentSource {
  uid: string;
  uuid: string | null;
  playlist_id: string | null;
  library: string | null;
}

/*************************************************
 * The comments of the file in the player: what is
 * saved with it, retrieving them when there are
 * none, and reading past the saved ones as the
 * viewer scrolls.
 ************************************************/
export class PlayerComments {
  comments: VideoComment[] = [];
  fetched_at: string | null = null;
  // The first retrieval: from the button, or one a download started.
  retrieving = false;
  // A later page, asked for by scrolling.
  loading_more = false;
  // Saved comments say nothing about whether the source has more, so it is asked once.
  has_more = true;
  error: string | null = null;

  private uid: string | null = null;
  private supported = false;
  private can_retrieve = false;
  private page = 1;
  // Moves on with the file, so an answer about an earlier one is dropped.
  private token = 0;
  private request: Subscription | null = null;
  private poll_timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private postsService: PostsService, private notify: (message: string) => void) {}

  /** Whether the page should offer to retrieve them: only while there are none. */
  get offerRetrieve(): boolean {
    return this.supported && this.can_retrieve && this.comments.length === 0;
  }

  get canLoadMore(): boolean {
    return this.can_retrieve && this.has_more && this.comments.length > 0
      && this.postsService.config?.['Extra']?.['allow_interactive_comment_scroll'] === true;
  }

  /** Follows the player to another file, or to none when comments are not shown. */
  show(source: CommentSource | null): void {
    if ((source?.uid ?? null) === this.uid) return;
    this.reset();
    if (!source) return;
    this.uid = source.uid;
    this.load(source);
  }

  reset(): void {
    this.token += 1;
    this.request?.unsubscribe();
    this.request = null;
    if (this.poll_timer) clearTimeout(this.poll_timer);
    this.poll_timer = null;
    this.uid = null;
    this.comments = [];
    this.fetched_at = null;
    this.supported = false;
    this.can_retrieve = false;
    this.retrieving = false;
    this.loading_more = false;
    this.has_more = true;
    this.error = null;
    this.page = 1;
  }

  retrieve(): void {
    if (!this.uid || this.retrieving) return;
    this.retrieving = true;
    this.start(1);
  }

  loadMore(): void {
    if (!this.canLoadMore || this.loading_more) return;
    this.loading_more = true;
    this.error = null;
    this.start(this.page + 1);
  }

  private load(source: CommentSource): void {
    const token = this.token;
    this.request = this.postsService.getComments(source.uid, source.uuid, source.playlist_id, source.library).subscribe({
      next: res => {
        if (token !== this.token || !res?.success) return;
        this.comments = res.comments ?? [];
        this.fetched_at = res.fetched_at ?? null;
        this.supported = !!res.supported;
        this.can_retrieve = !!res.can_retrieve;
        // One already under way, such as for a file that has just been downloaded.
        if (res.retrieving && this.can_retrieve && this.comments.length === 0) {
          this.retrieving = true;
          this.poll(1);
        }
      },
      // The page is the same as for a file with no comments.
      error: error => console.error('Failed to get comments', error)
    });
  }

  private start(page: number): void {
    const token = this.token;
    this.request = this.postsService.retrieveComments(this.uid, page).subscribe({
      next: res => {
        if (token !== this.token) return;
        if (res?.success) this.poll(page);
        else this.fail(page, res?.['error']);
      },
      error: () => {
        if (token === this.token) this.fail(page);
      }
    });
  }

  private poll(page: number): void {
    const token = this.token;
    this.request = this.postsService.getCommentRetrievalStatus(this.uid, page).subscribe({
      next: res => {
        if (token !== this.token) return;
        if (!res?.success) this.fail(page, res?.error);
        else if (res.status === 'running') this.poll_timer = setTimeout(() => this.poll(page), COMMENT_POLL_INTERVAL_MS);
        else if (res.status === 'complete') this.finish(page, res);
        else if (res.status === 'failed') this.fail(page, res.error);
        else this.reloadSaved(page);
      },
      error: () => {
        if (token === this.token) this.fail(page);
      }
    });
  }

  // A retrieval the server no longer remembers, such as one a download made. What it saved is
  // there to read.
  private reloadSaved(page: number): void {
    if (page > 1) {
      this.fail(page);
      return;
    }
    const token = this.token;
    // Only a viewer who may retrieve gets this far, and such a viewer owns the file.
    this.request = this.postsService.getComments(this.uid).subscribe({
      next: res => {
        if (token !== this.token) return;
        this.retrieving = false;
        this.comments = res?.comments ?? [];
        this.fetched_at = res?.fetched_at ?? null;
      },
      error: () => {
        if (token === this.token) this.retrieving = false;
      }
    });
  }

  private finish(page: number, res: CommentRetrievalStatusResponse): void {
    const comments = res.comments ?? [];
    if (page === 1) {
      this.retrieving = false;
      if (comments.length === 0) {
        this.notify(res.available === false
          ? $localize`Comments are turned off for this video.`
          : $localize`No comments found.`);
        return;
      }
    } else {
      this.loading_more = false;
      if (comments.length === 0) {
        // Nothing came back, so what is on the page stays.
        this.has_more = false;
        return;
      }
    }
    // Read from the top, so the saved part is fresh as well as what follows it.
    this.comments = comments;
    this.fetched_at = res.fetched_at ?? this.fetched_at;
    this.has_more = !!res.has_more;
    this.page = page;
  }

  private fail(page: number, error: string | null = null): void {
    const message = error || $localize`Couldn't retrieve the comments.`;
    if (page === 1) {
      this.retrieving = false;
      this.notify(message);
      return;
    }
    this.loading_more = false;
    this.error = message;
  }
}
