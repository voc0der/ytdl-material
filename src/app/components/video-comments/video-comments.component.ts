import { ChangeDetectionStrategy, Component, ElementRef, EventEmitter, Input, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild } from '@angular/core';
import { NgTemplateOutlet } from '@angular/common';
import { MatIcon } from '@angular/material/icon';
import { MatProgressSpinner } from '@angular/material/progress-spinner';
import type { VideoComment } from '../../../api-types';
import { formatRelativeTime } from '../../utils/relative-time';
import { LinkifyPipe } from '../see-more/see-more.component';

// A longer comment is cut to a few lines until asked for in full.
const LONG_COMMENT_CHARACTERS = 400;
const LONG_COMMENT_LINES = 5;

export interface CommentView {
  id: string;
  text: string;
  author: string;
  initial: string;
  hue: number;
  age: string;
  likes: string;
  long: boolean;
  edited: boolean;
  pinned: boolean;
  favorited: boolean;
  uploader: boolean;
  verified: boolean;
  replies: CommentView[];
}

function toView(comment: VideoComment, likes_format: Intl.NumberFormat): CommentView {
  const author = comment.author ?? '';
  // A handle starts with @, which says nothing about whose it is.
  const name = author.replace(/^@/, '');
  let hue = 0;
  for (const character of name) hue = (hue * 31 + character.codePointAt(0)) % 360;
  return {
    id: comment.id,
    text: comment.text,
    author: author,
    initial: ([...name][0] ?? '?').toUpperCase(),
    hue: hue,
    age: comment.timestamp ? formatRelativeTime(comment.timestamp * 1000) : '',
    likes: comment.like_count > 0 ? likes_format.format(comment.like_count) : '',
    long: comment.text.length > LONG_COMMENT_CHARACTERS || comment.text.split('\n').length > LONG_COMMENT_LINES,
    edited: !!comment.edited,
    pinned: !!comment.is_pinned,
    favorited: !!comment.is_favorited,
    uploader: !!comment.author_is_uploader,
    verified: !!comment.author_is_verified,
    replies: []
  };
}

/** Comments in the source's order, each with the replies anywhere below it. */
export function buildThreads(comments: VideoComment[]): CommentView[] {
  const likes_format = new Intl.NumberFormat(undefined, {notation: 'compact', maximumFractionDigits: 1});
  const threads: CommentView[] = [];
  const thread_of = new Map<string, CommentView>();
  for (const comment of comments ?? []) {
    const view = toView(comment, likes_format);
    // A reply whose comment is missing stands on its own.
    const thread = comment.parent ? thread_of.get(comment.parent) : undefined;
    if (thread) thread.replies.push(view);
    else threads.push(view);
    thread_of.set(comment.id, thread ?? view);
  }
  return threads;
}

@Component({
  selector: 'app-video-comments',
  templateUrl: './video-comments.component.html',
  styleUrls: ['./video-comments.component.scss'],
  changeDetection: ChangeDetectionStrategy.Eager,
  imports: [NgTemplateOutlet, MatIcon, MatProgressSpinner, LinkifyPipe]
})
export class VideoCommentsComponent implements OnChanges, OnDestroy {
  @Input() comments: VideoComment[] = [];
  @Input() fetchedAt: string | null = null;
  /** Whether reaching the end asks for more. */
  @Input() canLoadMore = false;
  @Input() loadingMore = false;
  @Input() error: string | null = null;
  @Output() loadMore = new EventEmitter<void>();

  threads: CommentView[] = [];
  savedAge = '';
  // By comment id, so that what was opened stays open as the list is refreshed.
  readonly openReplies = new Set<string>();
  readonly openText = new Set<string>();

  private observer: IntersectionObserver | null = null;
  // Set while the end of the list is out of view. Reaching it is what asks for more, not
  // having it on screen already when a short list appears.
  private armed = false;

  @ViewChild('end') set end(element: ElementRef<HTMLElement> | undefined) {
    this.observer?.disconnect();
    this.observer = null;
    this.armed = false;
    if (!element || typeof IntersectionObserver !== 'function') return;
    this.observer = new IntersectionObserver(entries => this.onEndVisibility(entries[entries.length - 1].isIntersecting),
      {rootMargin: '0px 0px 200px 0px'});
    this.observer.observe(element.nativeElement);
  }

  ngOnChanges(changes: SimpleChanges): void {
    if (changes['comments']) this.threads = buildThreads(this.comments);
    if (changes['fetchedAt']) {
      const saved_at = Date.parse(this.fetchedAt);
      this.savedAge = Number.isNaN(saved_at) ? '' : formatRelativeTime(saved_at);
    }
  }

  ngOnDestroy(): void {
    this.observer?.disconnect();
    this.observer = null;
  }

  onEndVisibility(visible: boolean): void {
    if (!visible) {
      this.armed = true;
      return;
    }
    // A video filling the screen has the page out of sight behind it.
    if (!this.armed || this.loadingMore || this.error || document.fullscreenElement) return;
    this.armed = false;
    this.loadMore.emit();
  }

  toggle(set: Set<string>, id: string): void {
    if (!set.delete(id)) set.add(id);
  }

  countLabel(): string {
    const count = this.comments?.length ?? 0;
    return count === 1 ? $localize`1 comment` : $localize`${count}:count: comments`;
  }

  repliesLabel(thread: CommentView): string {
    if (this.openReplies.has(thread.id)) return $localize`Hide replies`;
    const count = thread.replies.length;
    return count === 1 ? $localize`1 reply` : $localize`${count}:count: replies`;
  }
}
