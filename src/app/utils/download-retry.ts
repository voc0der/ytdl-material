import { Download } from 'api-types';

/**
 * Whether a download is back in the queue after a failure that passes, such as the
 * downloader's JavaScript runtime being killed, and waits for its next try.
 */
export function isWaitingToRetry(download: Download | null | undefined, now = Date.now()): boolean {
  if (!download || download.finished || download.paused || download.running || download.error) return false;
  return Number(download.retry_at) > now;
}
