// Which entrance of a block of flats leads to a given flat.
// The ranges come from OpenStreetMap (addr:flats on the entrances) and are known only for some houses.

/** "12A" -> [12, 'A']; null when the text is not a flat number. */
function flatKey(text) {
  const m = String(text ?? '').trim().toUpperCase().match(/^(\d{1,4})\s?([A-Z]?)$/);
  return m ? [Number(m[1]), m[2]] : null;
}

const cmp = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);

/** Does a list of ranges like "1-8;10;12A-14" hold this flat? */
export function holdsFlat(ranges, apt) {
  const want = flatKey(apt);
  if (!want) return false;
  for (const part of String(ranges ?? '').split(/[;,]/)) {
    const ends = part.split(/\s*[-–—]\s*/);
    if (ends.length > 2) continue;
    const from = flatKey(ends[0]);
    const to = ends.length === 2 ? flatKey(ends[1]) : from;
    if (from && to && cmp(want, from) >= 0 && cmp(want, to) <= 0) return true;
  }
  return false;
}

/**
 * The entrance for a flat: { ref, range, lat, lon }, or null when it is not known.
 * `list` is what the map keeps for one house: [[ref, range, lat, lon], ...].
 */
export function doorFor(list, apt) {
  if (!Array.isArray(list) || !apt) return null;
  const hit = list.find((d) => holdsFlat(d[1], apt));
  return hit ? { ref: hit[0] || '', range: hit[1], lat: hit[2], lon: hit[3] } : null;
}

/** "подъезд 2" / "подъезд (кв. 12-21)" when the entrance has no number of its own. */
export function doorName(door) {
  return door.ref ? `подъезд ${door.ref}` : `подъезд с кв. ${door.range}`;
}
