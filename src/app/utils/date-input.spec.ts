import { endOfDateInput, toDateInput } from './date-input';

describe('date inputs', () => {
  it('hold a local day, to its last moment', () => {
    const evening = new Date(2030, 0, 5, 21, 30);
    expect(toDateInput(evening)).toBe('2030-01-05');
    expect(endOfDateInput('2030-01-05')).toBe(new Date(2030, 0, 5, 23, 59, 59, 999).getTime());
    expect(toDateInput(new Date(endOfDateInput('2030-01-05')))).toBe('2030-01-05');
  });

  it('are empty for no date', () => {
    expect(toDateInput(new Date(Number.NaN))).toBe('');
    expect(toDateInput(null)).toBe('');
    expect(endOfDateInput('')).toBeNull();
    expect(endOfDateInput(null)).toBeNull();
  });
});
