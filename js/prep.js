// Prepares a label photo for the on-device reader: finds the label in the frame, straightens it,
// evens out the light (shadows across the paper) and enlarges small print.
// Claude does not need any of this, it reads the raw photo.

function scaled(src, k, box = null) {
  const [sx, sy, sw, sh] = box || [0, 0, src.width, src.height];
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(sw * k));
  c.height = Math.max(1, Math.round(sh * k));
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
  return c;
}

/** Summed-area table: sums over any rectangle in constant time. */
function integral(g, w, h) {
  const I = new Float64Array((w + 1) * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += g[y * w + x];
      I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row;
    }
  }
  return I;
}

function localMean(I, w, h, x, y, r) {
  const x0 = Math.max(0, x - r), y0 = Math.max(0, y - r), x1 = Math.min(w, x + r + 1), y1 = Math.min(h, y + r + 1);
  const W = w + 1;
  return (I[y1 * W + x1] - I[y0 * W + x1] - I[y1 * W + x0] + I[y0 * W + x0]) / ((x1 - x0) * (y1 - y0));
}

/** The brightest (max = true) or darkest value in the square of radius r around every pixel. */
function extreme(src, w, h, r, max) {
  const tmp = new Uint8Array(w * h), out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = src[y * w + x];
      for (let k = Math.max(0, x - r), e = Math.min(w - 1, x + r); k <= e; k++) {
        const s = src[y * w + k];
        if (max ? s > v : s < v) v = s;
      }
      tmp[y * w + x] = v;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = tmp[y * w + x];
      for (let k = Math.max(0, y - r), e = Math.min(h - 1, y + r); k <= e; k++) {
        const s = tmp[k * w + x];
        if (max ? s > v : s < v) v = s;
      }
      out[y * w + x] = v;
    }
  }
  return out;
}

/** Threshold that best splits the values counted in `hist` into a dark and a bright class (Otsu). */
function splitLevel(hist, total) {
  let sum = 0;
  for (let v = 0; v < 256; v++) sum += v * hist[v];
  let w0 = 0, s0 = 0, best = -1, level = 0, lo = 0, hi = 0;
  for (let v = 0; v < 255; v++) {
    w0 += hist[v];
    s0 += v * hist[v];
    const w1 = total - w0;
    if (!w0 || !w1) continue;
    const m0 = s0 / w0, m1 = (sum - s0) / w1;
    const between = w0 * w1 * (m1 - m0) * (m1 - m0);
    if (between > best) {
      best = between;
      level = v + 1;
      lo = m0;
      hi = m1;
    }
  }
  return { level, lo, hi };
}

const SIDE = 400; // the label is looked for on a small copy of the photo

/**
 * Where the label is and how far its print is tilted.
 *   skew - degrees to turn the photo clockwise to make the lines level (within +-40)
 *   box  - [x, y, w, h] of the label in the photo's own pixels; null when no sheet of paper stands out
 *          or when it fills the frame anyway
 * A label is a light, colourless sheet with thin dark marks on it. Print, rules and bars pile up in the
 * same pixel rows only when the sheet is level, so the angle with the "spikiest" row profile is the tilt.
 * Only marks on the sheet are counted: pavement joints, box edges and shadows would mislead.
 */
export function findLabel(canvas) {
  const k = Math.min(1, SIDE / Math.max(canvas.width, canvas.height));
  const small = scaled(canvas, k);
  const w = small.width, h = small.height, n = w * h;
  const { data } = small.getContext('2d').getImageData(0, 0, w, h);
  const g = new Uint8Array(n), grey = new Uint8Array(n);
  for (let i = 0, j = 0; j < n; i += 4, j++) {
    const r = data[i], gr = data[i + 1], b = data[i + 2];
    const mx = Math.max(r, gr, b), mn = Math.min(r, gr, b);
    g[j] = (r * 77 + gr * 150 + b * 29) >> 8;
    grey[j] = mx - mn <= Math.max(24, mx * 0.22) ? 1 : 0; // cardboard, skin, wood and tape are not grey
  }

  // closing wipes thin dark marks off: what is left is the paper under the print
  const paper = extreme(extreme(g, w, h, 3, true), w, h, 3, false);
  const mark = new Uint8Array(n);
  for (let j = 0; j < n; j++) mark[j] = paper[j] - g[j] > Math.max(22, paper[j] * 0.16) ? 1 : 0;

  // light and grey = sheet; the level between "light" and "not light" is taken from this very photo
  const hist = new Uint32Array(256);
  let greys = 0;
  for (let j = 0; j < n; j++) {
    if (grey[j]) {
      hist[paper[j]]++;
      greys++;
    }
  }
  let sheet = null;
  if (greys > n * 0.03) {
    const split = splitLevel(hist, greys);
    // one tone only (the label fills the frame): anything not much darker than the paper is paper
    const level = split.lo > split.hi * 0.72 ? split.hi * 0.6 : split.level;
    const light = new Uint8Array(n);
    for (let j = 0; j < n; j++) light[j] = grey[j] && paper[j] >= level ? 1 : 0;
    sheet = bestSheet(light, mark, w, h);
  }

  const xs = [], ys = [];
  for (let y = 0; y < h; y++) {
    const from = sheet ? sheet.left[y] : 0, to = sheet ? sheet.right[y] : w - 1;
    for (let x = from; x <= to; x++) {
      if (mark[y * w + x]) {
        xs.push(x - w / 2);
        ys.push(y - h / 2);
      }
    }
  }

  let box = null;
  if (sheet) {
    const pad = Math.round(Math.max(w, h) * 0.02);
    const x0 = Math.max(0, sheet.x0 - pad), y0 = Math.max(0, sheet.y0 - pad);
    const x1 = Math.min(w - 1, sheet.x1 + pad), y1 = Math.min(h - 1, sheet.y1 + pad);
    if ((x1 - x0 + 1) * (y1 - y0 + 1) < n * 0.8) box = [x0 / k, y0 / k, (x1 - x0 + 1) / k, (y1 - y0 + 1) / k].map(Math.round);
  }
  return { skew: tiltOf(xs, ys, w, h), box };
}

/** The connected light area that carries the most marks: a sheet with print on it. */
function bestSheet(light, mark, w, h) {
  const n = w * h;
  const seen = new Uint8Array(n);
  const stack = new Int32Array(n);
  let best = null;
  for (let start = 0; start < n; start++) {
    if (!light[start] || seen[start]) continue;
    const left = new Int16Array(h).fill(w), right = new Int16Array(h).fill(-1);
    let top = 0, count = 0, x0 = w, x1 = -1, y0 = h, y1 = -1;
    stack[top++] = start;
    seen[start] = 1;
    while (top) {
      const j = stack[--top];
      const x = j % w, y = (j / w) | 0;
      count++;
      if (x < left[y]) left[y] = x;
      if (x > right[y]) right[y] = x;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
      if (x > 0 && light[j - 1] && !seen[j - 1]) { seen[j - 1] = 1; stack[top++] = j - 1; }
      if (x < w - 1 && light[j + 1] && !seen[j + 1]) { seen[j + 1] = 1; stack[top++] = j + 1; }
      if (y > 0 && light[j - w] && !seen[j - w]) { seen[j - w] = 1; stack[top++] = j - w; }
      if (y < h - 1 && light[j + w] && !seen[j + w]) { seen[j + w] = 1; stack[top++] = j + w; }
    }
    if (count < n * 0.025) continue;
    let marks = 0;
    for (let y = y0; y <= y1; y++) for (let x = left[y]; x <= right[y]; x++) marks += mark[y * w + x];
    if (marks >= 80 && (!best || marks > best.marks)) best = { marks, left, right, x0, x1, y0, y1 };
  }
  return best;
}

function tiltOf(xs, ys, w, h) {
  if (xs.length < 150) return 0;
  const R = Math.ceil(Math.hypot(w, h) / 2) + 1;
  const hist = new Uint32Array(2 * R + 1);
  const score = (deg) => {
    const a = (deg * Math.PI) / 180, sin = Math.sin(a), cos = Math.cos(a);
    hist.fill(0);
    for (let i = 0; i < xs.length; i++) hist[Math.round(xs[i] * sin + ys[i] * cos) + R]++;
    let s = 0;
    for (let i = 0; i < hist.length; i++) s += hist[i] * hist[i];
    return s;
  };
  const all = [];
  let best = 0, top = -1;
  for (let d = -40; d <= 40; d += 1.25) {
    const s = score(d);
    all.push(s);
    if (s > top) { top = s; best = d; }
  }
  const coarse = best;
  for (let d = coarse - 1; d <= coarse + 1; d += 0.25) {
    const s = score(d);
    if (s > top) { top = s; best = d; }
  }
  // a flat profile means there was nothing to go by
  all.sort((p, q) => p - q);
  return top > all[all.length >> 1] * 1.2 ? best : 0;
}

/** Turn the picture by `deg` degrees clockwise on white, keeping all of it. */
function turned(canvas, deg) {
  if (!deg) return canvas;
  const a = (deg * Math.PI) / 180, sin = Math.abs(Math.sin(a)), cos = Math.abs(Math.cos(a));
  const c = document.createElement('canvas');
  c.width = Math.round(canvas.width * cos + canvas.height * sin);
  c.height = Math.round(canvas.width * sin + canvas.height * cos);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.translate(c.width / 2, c.height / 2);
  ctx.rotate(a);
  ctx.drawImage(canvas, -canvas.width / 2, -canvas.height / 2);
  return c;
}

/** Grey-scale with the light evened out: paper becomes white everywhere, print stays dark, shadows go. */
function flattened(canvas) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data, w = canvas.width, h = canvas.height;
  const g = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
  // the paper's brightness around each point: a wide mean, lifted a little because print darkens it
  const I = integral(g, w, h);
  const r = Math.max(12, Math.round(Math.max(w, h) / 28));
  const step = 4;
  const gw = Math.ceil(w / step), gh = Math.ceil(h / step);
  const bg = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) bg[y * gw + x] = localMean(I, w, h, x * step, y * step, r);
  for (let y = 0, j = 0; y < h; y++) {
    const row = ((y / step) | 0) * gw;
    for (let x = 0; x < w; x++, j++) {
      const back = Math.max(24, bg[row + ((x / step) | 0)] * 1.06);
      let v = (g[j] * 255) / back; // 255 = as bright as the paper around
      v = (v - 96) * (255 / (224 - 96)); // push print to black and paper to white, keep soft edges
      const o = v < 0 ? 0 : v > 255 ? 255 : v;
      const p = j * 4;
      d[p] = d[p + 1] = d[p + 2] = o;
      d[p + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

/**
 * The photo made ready for reading: cut to `box`, enlarged `scale` times, turned by `skew` degrees
 * plus `quarter` right angles (for labels shot sideways or upside down), light evened out.
 * Returns a new canvas; the photo itself is left as it was.
 */
export function prepare(canvas, { box = null, scale = 1, skew = 0, quarter = 0 } = {}) {
  return flattened(turned(scaled(canvas, scale, box), skew + quarter * 90));
}
