// The way in: the courier picks his district and types its pin. The pins are kept on the site in access.json,
// only as fingerprints (SHA-256), and the one who sorts the heap ("all") changes them from the app:
// the app writes the new file, he saves it on GitHub, and a minute later the new pin holds on every phone.
// A phone that entered with the old pin is let out the next time it sees the file.
// This is a lock against the casual hand, not a safe: the site is open and has no server behind it.

export const ALL = 'all'; // the one who sorts the heap of all the districts
export const FIRST_PIN = '1111';
export const PIN_RE = /^\d{4,8}$/;

/** The fingerprint of a pin of a district: hex SHA-256 of "paczki:<district>:<pin>". */
export async function pinHash(id, pin) {
  const bytes = new TextEncoder().encode(`paczki:${id}:${pin}`);
  const sum = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(sum)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** The key a set of districts is entered with: 'all' for the one who sorts, else the districts themselves. */
export const accessKeys = (ids, sorting) => (sorting ? [ALL] : [...ids]);

/**
 * Does the pin open all these keys? A key the file does not know opens with the first pin,
 * so that a district added later is not locked out before its pin is set.
 */
export async function pinOpens(file, keys, pin) {
  if (!keys.length || !PIN_RE.test(String(pin))) return false;
  for (const k of keys) {
    const want = (file && file.pins && file.pins[k]) || (await pinHash(k, FIRST_PIN));
    if ((await pinHash(k, pin)) !== want) return false;
  }
  return true;
}

/** The fingerprints the phone entered with: { key: hash } for the keys of its districts. */
export async function entered(file, keys) {
  const out = {};
  for (const k of keys) out[k] = (file && file.pins && file.pins[k]) || (await pinHash(k, FIRST_PIN));
  return out;
}

/** Has a pin the phone entered with been changed in the file since? */
export function pinChanged(file, held) {
  if (!file || !file.pins || !held) return false;
  return Object.keys(held).some((k) => file.pins[k] && file.pins[k] !== held[k]);
}

/** The file with new pins put in: changes is { key: '1234' }; keys not named keep their fingerprints. */
export async function withPins(file, keys, changes) {
  const pins = {};
  for (const k of keys) pins[k] = changes[k] ? await pinHash(k, changes[k]) : (file && file.pins && file.pins[k]) || (await pinHash(k, FIRST_PIN));
  return { v: 1, pins };
}

/** The text of access.json, one district a line, as it is saved on GitHub. */
export const fileText = (file) => '{\n  "v": 1,\n  "pins": {\n' + Object.entries(file.pins).map(([k, v]) => `    ${JSON.stringify(k)}: ${JSON.stringify(v)}`).join(',\n') + '\n  }\n}\n';
