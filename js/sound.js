// Short signals, so the result of a scan is known without looking at the screen:
// the hands hold a parcel, the eyes look for the next one.
let ctx = null;
let on = true;

export function setSound(value) {
  on = !!value;
}

/** A page may make sound only after a touch: call this from a tap. Safe to call on every tap. */
export function wakeSound() {
  if (!on) return;
  try {
    if (!ctx) {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      ctx = new Ctx();
    }
    if (ctx.state !== 'running') ctx.resume().catch(() => {});
  } catch {}
}

// [frequency in Hz, start in seconds, length in seconds]
const TUNES = {
  ok: { wave: 'sine', notes: [[880, 0, 0.07], [1320, 0.07, 0.11]] }, // the parcel is on the map
  ask: { wave: 'sine', notes: [[620, 0, 0.09], [620, 0.17, 0.09]] }, // look at the screen
  bad: { wave: 'square', notes: [[220, 0, 0.15], [175, 0.18, 0.22]] }, // not read, or not from this district
  take: { wave: 'sine', notes: [[660, 0, 0.09], [880, 0.09, 0.09], [1320, 0.18, 0.17]] }, // it is in the run
  leave: { wave: 'square', notes: [[392, 0, 0.14], [262, 0.16, 0.26]] }, // it is not in the run
  done: { wave: 'sine', notes: [[1040, 0, 0.06]] }, // delivered
};

export function play(name) {
  const tune = TUNES[name];
  if (!on || !tune || !ctx || ctx.state !== 'running') return;
  try {
    const t0 = ctx.currentTime + 0.01;
    const loud = tune.wave === 'square' ? 0.11 : 0.3;
    for (const [freq, at, len] of tune.notes) {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = tune.wave;
      osc.frequency.value = freq;
      gain.gain.setValueAtTime(0.0001, t0 + at);
      gain.gain.exponentialRampToValueAtTime(loud, t0 + at + 0.012);
      gain.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(t0 + at);
      osc.stop(t0 + at + len + 0.03);
    }
  } catch {}
}
