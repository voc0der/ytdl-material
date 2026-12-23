import { ComponentFixture, TestBed } from '@angular/core/testing';

import { DownloadProgressRingComponent, DownloadRingState } from './download-progress-ring.component';

/*************************************************
 * The toolbar's downloads ring, rendered: how much
 * of the circle it draws, the number in it, and
 * what replaces the number once the downloads end.
 ************************************************/
describe('DownloadProgressRingComponent', () => {
  let fixture: ComponentFixture<DownloadProgressRingComponent>;
  const host = () => fixture.nativeElement as HTMLElement;
  const arc = () => host().querySelector<SVGCircleElement>('.ring-arc');
  const centre = () => host().querySelector('.ring-center').textContent.trim();
  const circumference = 2 * Math.PI * 14;
  // The share of the circle the arc covers, from its dash offset.
  const drawn = () => Math.round(100 * (1 - Number(arc().getAttribute('stroke-dashoffset')) / circumference));

  function render(inputs: {percent?: number | null, state?: DownloadRingState, count?: number, failed?: boolean}): void {
    for (const [name, value] of Object.entries(inputs)) fixture.componentRef.setInput(name, value);
    fixture.detectChanges();
  }

  beforeEach(async () => {
    await TestBed.configureTestingModule({ imports: [DownloadProgressRingComponent] }).compileComponents();
    fixture = TestBed.createComponent(DownloadProgressRingComponent);
  });

  it('fills as far as the downloads have got and says it in the middle', () => {
    render({ percent: 55 });

    expect(drawn()).toBe(55);
    expect(centre()).toBe('55%');
    expect(host().getAttribute('data-state')).toBe('active');
    expect(host().getAttribute('aria-hidden')).toBe('true');
  });

  it.each([
    [99.9, '99%', 100], [0.4, '0%', 0], [-5, '0%', 0], [140, '100%', 100]
  ])('rounds %s down and keeps it between 0 and 100', (percent, label, arc_drawn) => {
    render({ percent });
    expect(centre()).toBe(label);
    expect(drawn()).toBe(arc_drawn);
  });

  it('draws no dot for nothing yet', () => {
    render({ percent: 0 });
    expect(arc().classList).toContain('is-empty');
    render({ percent: 1 });
    expect(arc().classList).not.toContain('is-empty');
  });

  it('spins a quarter of the ring until a download has a percentage', () => {
    render({ percent: null });

    expect(host().classList).toContain('is-indeterminate');
    expect(drawn()).toBe(25);
    expect(centre()).toBe('0%');
  });

  it('spins around a symbol for subscription checks, which have no percentage', () => {
    render({ percent: 40, state: 'checking', count: 3 });

    expect(host().getAttribute('data-state')).toBe('checking');
    expect(host().classList).toContain('is-indeterminate');
    expect(drawn()).toBe(25);
    expect(centre()).toBe('subscriptions');
    expect(host().querySelector('.ring-count').textContent.trim()).toBe('3');
  });

  it.each([
    ['complete', 'check'],
    ['failed', 'priority_high'],
    ['idle', 'download']
  ] as const)('shows the %s state with a symbol rather than colour alone', (state, icon) => {
    render({ percent: 40, state, count: 3, failed: true });

    expect(host().getAttribute('data-state')).toBe(state);
    expect(centre()).toBe(icon);
    expect(drawn()).toBe(state === 'idle' ? 0 : 100);
    expect(host().classList).not.toContain('is-indeterminate');
    // The count and the failure mark belong to downloads still under way.
    expect(host().querySelector('.ring-count')).toBeNull();
    expect(host().querySelector('.ring-alert')).toBeNull();
  });

  it('says how many downloads it averages once there is more than one', () => {
    render({ percent: 10, count: 1 });
    expect(host().querySelector('.ring-count')).toBeNull();

    render({ count: 2 });
    expect(host().querySelector('.ring-count').textContent.trim()).toBe('2');

    render({ count: 140 });
    expect(host().querySelector('.ring-count').textContent.trim()).toBe('99+');
  });

  it('marks a failure while the rest carry on', () => {
    render({ percent: 10, failed: false });
    expect(host().querySelector('.ring-alert')).toBeNull();

    render({ failed: true });
    expect(host().querySelector('.ring-alert')).not.toBeNull();
  });
});
