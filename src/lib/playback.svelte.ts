// The replay's clock. The map reads `now` every frame. The page reads `t`, which
// follows `now` a few times a second, so text and figures don't redraw at 60 fps.
// Times are seconds from the service origin.

/** How often the page's copy of the time catches up while playing. */
const UI_INTERVAL_MS = 120;

export const RATES = [10, 60, 180, 600] as const;
export type Rate = (typeof RATES)[number];

export class Playback {
  /** The page's copy of the time. */
  t = $state(0);
  playing = $state(false);
  rate = $state<Rate>(60);
  /** The exact time, read by the renderer. */
  now = 0;
  /** The day's span, which the timeline's axis follows. */
  from = $state(0);
  to = $state(0);
  private frame = 0;
  private last = 0;
  private lastUi = 0;
  private listeners = new Set<(now: number, seconds: number) => void>();

  /** Runs on every animation frame while playing, after the clock has moved. */
  onFrame(listener: (now: number, seconds: number) => void) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setRange(from: number, to: number) {
    this.from = from;
    this.to = Math.max(from, to);
    if (this.now < this.from || this.now > this.to) this.seek(this.from);
  }

  seek(t: number) {
    this.now = Math.max(this.from, Math.min(this.to, t));
    this.t = this.now;
    for (const listener of this.listeners) listener(this.now, 0);
  }

  play() {
    if (this.playing) return;
    if (this.now >= this.to) this.seek(this.from);
    this.playing = true;
    this.last = performance.now();
    this.frame = requestAnimationFrame(this.tick);
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.frame);
    this.t = this.now;
  }

  toggle() {
    if (this.playing) this.pause();
    else this.play();
  }

  private tick = (stamp: number) => {
    if (!this.playing) return;
    // A background tab or a long frame shouldn't send the clock leaping.
    const seconds = Math.min(0.1, Math.max(0, (stamp - this.last) / 1000));
    this.last = stamp;
    this.now += seconds * this.rate;
    // The day loops, so it can be left running on a screen.
    if (this.now > this.to) this.now = this.from;
    if (stamp - this.lastUi > UI_INTERVAL_MS) {
      this.lastUi = stamp;
      this.t = this.now;
    }
    for (const listener of this.listeners) listener(this.now, seconds);
    this.frame = requestAnimationFrame(this.tick);
  };

  destroy() {
    this.pause();
    this.listeners.clear();
  }
}
