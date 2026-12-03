import { Injectable, signal } from '@angular/core';
import { FileType } from 'api-types';
import { PostsService } from './posts.services';

export type StreamDownloadState = 'queuing' | 'queued' | 'failed';

/**
 * Downloads started from something being streamed, rather than from the link box: one press
 * queues the link at the default settings, and nothing navigates, reloads or waits on it, so
 * item after item can be queued as fast as they can be pressed. A link already queued from here
 * is not queued again; one that failed can be tried again.
 */
@Injectable({ providedIn: 'root' })
export class StreamDownloadsService {
  private readonly states = signal<ReadonlyMap<string, StreamDownloadState>>(new Map());

  constructor(private postsService: PostsService) {}

  state(url: string, type: FileType = FileType.VIDEO): StreamDownloadState | null {
    return this.states().get(this.key(url, type)) ?? null;
  }

  download(url: string, type: FileType = FileType.VIDEO, title: string | null = null): void {
    const key = this.key(url, type);
    const current = this.states().get(key);
    if (current === 'queuing' || current === 'queued') return;

    this.set(key, 'queuing');
    this.postsService.downloadFile(url, type, null, null).subscribe({
      next: res => {
        const queued = (Array.isArray(res?.['downloads']) && res['downloads'].length > 0) || !!res?.['download'];
        this.set(key, queued ? 'queued' : 'failed');
        if (!queued) this.failed(title || url);
      },
      error: () => {
        this.set(key, 'failed');
        this.failed(title || url);
      }
    });
  }

  private failed(name: string): void {
    this.postsService.openSnackBar($localize`:Snackbar when a download from a stream could not be queued:Couldn't queue ${name}:name:`);
  }

  private set(key: string, state: StreamDownloadState): void {
    this.states.update(states => new Map(states).set(key, state));
  }

  private key(url: string, type: FileType): string {
    return `${type}:${url}`;
  }
}
