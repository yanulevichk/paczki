// Where an address usually falls in a run. After every run the place of each stop handed over is kept,
// as a share of the way: 0 the first stop, 1 the last. When a label is shot later, the app says where
// that address has mostly been ("в конце рейса в 8 из 10"), so that the parcel goes where it belongs in the van:
// the first stops deep inside, by the cab; the last ones by the back door.
// Only on this phone; nothing is sent anywhere.

export const KEEP = 10; // the last runs kept for an address
const MIN_HOUSE = 3; // runs an address needs before it is told about
const MIN_STREET = 5; // the same for a street, when the house itself is too new
const SURE = 0.6; // the share of runs one part of the way needs

/** The part of the way a share falls in: 0 the start, 1 the middle, 2 the end. */
export const partOf = (f) => (f < 1 / 3 ? 0 : f > 2 / 3 ? 2 : 1);

/**
 * The book learns a run: `stops` in the order they were handed over, each { key, street }.
 * A run of fewer than three stops says nothing about start and end, and is not learned.
 */
export function learn(book, stops) {
  const n = stops.length;
  if (n < 3) return book;
  const out = { houses: { ...(book && book.houses) }, streets: { ...(book && book.streets) } };
  const put = (shelf, key, f) => {
    if (!key) return;
    shelf[key] = [...(shelf[key] || []), Math.round(f * 100) / 100].slice(-KEEP);
  };
  const seen = new Set();
  stops.forEach((s, i) => {
    const f = i / (n - 1);
    put(out.houses, s.key, f);
    // a street is counted once a run, by its first stop
    if (s.street && !seen.has(s.street)) {
      seen.add(s.street);
      put(out.streets, s.street, f);
    }
  });
  return out;
}

/** → { part: 0|1|2, times, of, street: bool } where the address has mostly been, or null when it is not clear. */
export function habitOf(book, key, street) {
  if (!book) return null;
  const judge = (list, min, byStreet) => {
    if (!list || list.length < min) return null;
    const count = [0, 0, 0];
    for (const f of list) count[partOf(f)]++;
    const part = count.indexOf(Math.max(...count));
    return count[part] / list.length >= SURE ? { part, times: count[part], of: list.length, street: byStreet } : null;
  };
  const house = book.houses && book.houses[key];
  if (house && house.length >= MIN_HOUSE) return judge(house, MIN_HOUSE, false);
  return judge(book.streets && book.streets[street], MIN_STREET, true);
}

/** "обычно в конце рейса (8 из 10) — к задней двери" */
export function habitText(h) {
  if (!h) return '';
  const where = ['в начале рейса', 'в середине рейса', 'в конце рейса'][h.part];
  const put = ['вглубь, к кабине', 'в середину буса', 'к задней двери'][h.part];
  return `${h.street ? 'улица ' : ''}обычно ${where} (${h.times} из ${h.of}): клади ${put}`;
}
