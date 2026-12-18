import { Download } from 'api-types';
import { isWaitingToRetry } from './download-retry';

describe('isWaitingToRetry', () => {
  const now = Date.UTC(2026, 11, 18, 12, 0);
  const download = (fields: Partial<Download>) => ({ uid: 'a', running: false, finished: false, paused: false, ...fields }) as Download;

  it('is true only until the next try is due', () => {
    expect(isWaitingToRetry(download({ retry_at: now + 1000 }), now)).toBe(true);
    expect(isWaitingToRetry(download({ retry_at: now }), now)).toBe(false);
    expect(isWaitingToRetry(download({ retry_at: null }), now)).toBe(false);
    expect(isWaitingToRetry(download({}), now)).toBe(false);
  });

  it('is false for a download that is running, paused, finished or failed', () => {
    for (const fields of [{ running: true }, { paused: true }, { finished: true }, { error: 'boom' }]) {
      expect(isWaitingToRetry(download({ retry_at: now + 1000, ...fields }), now)).toBe(false);
    }
    expect(isWaitingToRetry(null, now)).toBe(false);
  });
});
