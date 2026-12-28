import { Injectable, inject, signal } from '@angular/core';
import { EMPTY, Observable, Subject, catchError, map, of, switchMap, tap } from 'rxjs';
import { PostsService } from './posts.services';

/**
 * The files marked to watch later. The mark is on the file itself, as a favorite's is, so this only
 * counts them: the side menu leads to their page while there are any.
 */
@Injectable({
  providedIn: 'root'
})
export class WatchLaterService {
  readonly count = signal(0);

  private readonly postsService = inject(PostsService);
  private readonly asked = new Subject<void>();

  constructor() {
    // Only the newest count matters, so asking again gives up on the one before.
    this.asked.pipe(switchMap(() => this.countFiles())).subscribe(count => this.count.set(count));
  }

  refresh(): void {
    this.asked.next();
  }

  /** Marks a file, or takes its mark away. Says whether the server did. */
  set(uid: string, watch_later: boolean): Observable<boolean> {
    return this.postsService.updateFile(uid, {watch_later}).pipe(
      map(res => !!res?.success),
      catchError(() => of(false)),
      tap(saved => { if (saved) this.refresh(); })
    );
  }

  private countFiles(): Observable<number> {
    // Marking a file takes the same permission, and an account of one's own where there are any.
    if (!this.postsService.hasPermission('filemanager')
        || (this.postsService.config?.Advanced?.multi_user_mode && !this.postsService.isLoggedIn)) return of(0);
    // One file is the smallest page there is. What is wanted is the count that comes with it.
    return this.postsService.getAllFiles(null, [0, 1], null, undefined, false, null, false, null, null, true).pipe(
      map(res => res.file_count ?? 0),
      catchError(() => EMPTY)
    );
  }
}
