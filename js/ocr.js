// Reading a label photo as text, when the label's codes have not settled the address (codes.js). Two engines:
//   aiRead   - Claude looks at the photo and returns the recipient address as fields (needs the user's API key)
//   localOcr - Tesseract runs on the phone and returns raw text (free, works offline once downloaded)
// Both libraries are loaded only when first needed.
import { prepare, findLabel } from './prep.js';

export { findLabel };

const TESSERACT_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js';
const SDK_URL = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.19.0/+esm';

export const MODELS = [
  { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', note: 'самая точная' },
  { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5', note: 'быстрее и вдвое дешевле' },
  { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', note: 'самая быстрая, в 40 раз дешевле' },
];

// Opus and Sonnet can hand a declined request to another model on the server side; Haiku 5.5 has no such fallback.
const HAS_SERVER_FALLBACK = new Set(['claude-opus-5-5', 'claude-sonnet-5-5']);

// US dollars for a million tokens, [read, written]: the models of the list and the ones a declined request may be
// handed to. A longer id comes before the one it begins with. The bill itself is in Claude Console.
const PRICES = [
  ['claude-opus-5-5', 4, 20],
  ['claude-sonnet-5-5', 2, 10],
  ['claude-haiku-5-5', 0.1, 0.5],
  ['claude-opus-5', 5, 25],
  ['claude-opus-4-8', 5, 25],
  ['claude-sonnet-5', 2, 10],
];

/**
 * About what one answer cost, in US dollars. usage: { model, asked, input, output }, where `model` is the one
 * that answered and `asked` the one the request named; a model the list does not know is priced as the asked one.
 */
export function costOf({ model = '', asked = '', input = 0, output = 0, searches = 0 }) {
  const find = (id) => PRICES.find(([name]) => String(id).startsWith(name));
  const [, read, written] = find(model) || find(asked) || PRICES[0];
  return (input * read + output * written) / 1e6 + searches * SEARCH_PRICE;
}
// a web search is paid for apart from the tokens: 10 dollars for a thousand
const SEARCH_PRICE = 0.01;

/** kind: auth | denied | billing | model | rate | network | server | refused | format | request | other */
export class ReadError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

// ---------- Claude ----------

let sdkPromise = null;
function loadSdk() {
  if (!sdkPromise) {
    sdkPromise = import(SDK_URL).then((m) => m.default || m.Anthropic).catch(() => {
      sdkPromise = null;
      throw new ReadError('network', 'Не загрузилась библиотека Claude: нет связи.');
    });
  }
  return sdkPromise;
}

const FIELDS = ['street', 'building', 'apartment', 'postcode', 'city', 'parcel'];
const ADDRESS_SCHEMA = {
  type: 'object',
  properties: { found: { type: 'boolean' }, ...Object.fromEntries([...FIELDS, 'company'].map((f) => [f, { type: 'string' }])) },
  required: ['found', ...FIELDS, 'company'],
  additionalProperties: false,
};

function systemPrompt(streets, city) {
  return `You read photos of courier parcel labels in Poland. A courier is sorting parcels for one delivery district, and an app places every parcel on a map by its delivery address, so a wrong house number sends the courier to the wrong building.

Find the recipient's delivery address. Labels head it "Odbiorca", "Adresat", "Dostawa", "Receiver" or "Do". Ignore the sender ("Nadawca"), return addresses, depot and routing codes, and phone numbers. On GLS labels the recipient block sits in the lower left under "Odbiorca", the sender is printed sideways along the right edge, and the large "Zip code" at the top is the recipient's postcode.

If the printed recipient address is torn, covered or cut off and somebody has written an address on the label by hand, use the handwritten one.

Return these fields:
- found: true when a recipient street address is readable, otherwise false.
- street: the street name only, without "ul.", "al." and without the house number.
- building: the building number exactly as printed, including a letter or a range, for example "12A" or "8/10".
- apartment: the flat or unit number when the label marks it separately (after "m.", "lok." and similar), otherwise an empty string.
- postcode: for example "00-738", or an empty string.
- city: the town, spelled the Polish way with its Polish letters even when the label prints it without them ("Ząbki" for "ZABKI", "Warszawa" for "Warsaw"), or an empty string.
- company: the recipient's business name when the recipient is a company, shop, office or institution (for example "Apteka Ziko", "ABC Sp. z o.o."). An empty string when the recipient is a private person: never write a person's name here.
- parcel: the parcel number, digits and letters only. On GLS labels it is the 12-digit number printed between the two square codes. On other labels use the main tracking number. An empty string if it cannot be read.

Polish building numbers can contain a slash themselves ("8/10" may be a single building). When the label prints something like "10/25" with no separate flat marker, put "10/25" into building and leave apartment empty: the app checks it against the real building numbers of the street.

The courier's district is in ${city} and has these streets:
${streets.join(', ')}

If the recipient's street is one of them, even abbreviated, printed without the first name or with a small misprint, write it exactly as in this list. If it is a different street, the parcel belongs to another district: write the street as the label names it, with its Polish letters ("Puławska" for "PULAWSKA"), and fill in the other fields as usual. The app looks that address up and shows the parcel on the map as a stranger.

Use an empty string for anything you cannot read. Never guess a digit: an empty building is better than a wrong one.`;
}

const PLAIN_JSON = ' Answer with one JSON object and nothing else. Its keys: found (true or false), street, building, apartment, postcode, city, parcel, company (all strings).';

/** What the API said, without the status code and the request details the library adds around it. */
const said = (e) =>
  String((e && e.message) || '')
    .replace(/^\d{3}\s+/, '')
    .replace(/\s*\(request_id:[^)]*\)\s*$/, '');

/** Any failure of a request, as one of the kinds the app knows what to do about. */
export function toReadError(e, Anthropic) {
  if (e instanceof ReadError) return e;
  // a class this version of the library does not have must not break the rest of the list
  const is = (name) => typeof Anthropic[name] === 'function' && e instanceof Anthropic[name];
  if (is('AuthenticationError')) return new ReadError('auth', 'Ключ Claude не подошёл. Проверь его в настройках.');
  // region, access or verification rules: the API's own message says what to do
  if (is('PermissionDeniedError')) return new ReadError('denied', 'Claude не пускает с этим ключом: ' + said(e));
  if (e && e.errorCode === 'enforced_spend_limit_reached') {
    return new ReadError('billing', 'Достигнут месячный лимит расходов Claude. Подними его в Claude Console или дождись нового месяца.');
  }
  // an empty balance comes as a billing error; older answers said it in words inside an ordinary refusal of the request
  if (e && (e.status === 402 || e.type === 'billing_error' || (is('BadRequestError') && /credit balance/i.test(e.message)))) {
    return new ReadError('billing', 'На счёте Claude закончились деньги. Пополни баланс в Claude Console.');
  }
  if (is('NotFoundError')) return new ReadError('model', 'Эта модель Claude недоступна для твоего ключа. Выбери другую в настройках.');
  if (is('RateLimitError')) return new ReadError('rate', 'Claude просит подождать: слишком много запросов подряд.');
  if (is('BadRequestError')) return new ReadError('request', 'Claude не принял запрос: ' + said(e));
  if (is('APIConnectionError')) return new ReadError('network', 'Нет связи с Claude.');
  if (is('APIError')) return new ReadError('server', 'Claude сейчас недоступен' + (e.status ? ` (ошибка ${e.status}).` : '.'));
  return new ReadError('other', 'Запрос к Claude не удался: ' + (said(e) || 'причина неизвестна') + '.');
}

// The request is tried in up to three shapes, richest first, and the first one the API accepts is remembered:
//   0 - structured answer + server-side fallback to another model if this one declines
//   1 - structured answer
//   2 - plain request, the answer is asked for as JSON in words
// A poorer shape is remembered for a week only: after that the richer one gets another try.
const SHAPE_KEY = 'paczki.aishape.';
const SHAPE_DAYS = 7;
const firstShape = (model) => {
  const lowest = HAS_SERVER_FALLBACK.has(model) ? 0 : 1;
  try {
    const [shape, since] = String(localStorage.getItem(SHAPE_KEY + model) || '').split(':').map(Number);
    return Number.isInteger(shape) && shape > lowest && shape <= 2 && Date.now() - since < SHAPE_DAYS * 86400000 ? shape : lowest;
  } catch {
    return lowest;
  }
};
const rememberShape = (model, shape) => {
  try {
    localStorage.setItem(SHAPE_KEY + model, shape + ':' + Date.now());
  } catch {}
};

/** Claude's answer as text -> the address fields. Throws when there is no JSON object in it. */
export function parseAnswer(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a === -1 || b <= a) throw new Error('no object');
  const raw = JSON.parse(text.slice(a, b + 1));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
  const out = { found: raw.found === true || raw.found === 'true' };
  for (const f of FIELDS) out[f] = raw[f] == null ? '' : String(raw[f]).trim();
  // a business name only when there is one: a private person's name is never kept
  const company = raw.company == null ? '' : String(raw.company).trim();
  if (company) out.company = company;
  return out;
}

/**
 * Ask Claude for the recipient address on a label photo.
 * Returns { found, street, building, apartment, postcode, city, parcel }.
 * onUsage({ model, asked, input, output }) is told how many tokens the answer took: see costOf().
 */
export async function aiRead(canvas, { apiKey, model, streets, city, onUsage = null }) {
  const Anthropic = await loadSdk();
  // The key belongs to the person using this phone and goes straight from their browser to Anthropic.
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: 30000 });
  return askClaude(Anthropic, client, canvas, { model, streets, city, onUsage });
}

/** The request itself, apart from the library that carries it: the tests hand in a client of their own. */
export async function askClaude(Anthropic, client, canvas, { model, streets, city, onUsage = null }) {
  const data = canvas.toDataURL('image/jpeg', 0.85).split(',')[1];
  const request = (shape) => {
    const params = {
      model,
      max_tokens: 4096,
      system: systemPrompt(streets, city),
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data } },
            { type: 'text', text: 'Read the recipient address on this parcel label.' + (shape === 2 ? PLAIN_JSON : '') },
          ],
        },
      ],
    };
    if (shape < 2) params.output_config = { effort: 'low', format: { type: 'json_schema', schema: ADDRESS_SCHEMA } };
    if (shape === 0) return client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    return client.messages.create(params);
  };

  const start = firstShape(model);
  let response;
  for (let shape = start; ; shape++) {
    try {
      response = await request(shape);
      if (shape !== start) rememberShape(model, shape);
      break;
    } catch (e) {
      const err = toReadError(e, Anthropic);
      // the API did not take the request as it is written: the next, plainer shape may pass
      if (err.kind === 'request' && shape < 2) continue;
      throw err;
    }
  }

  // an answer is paid for whatever it says, a refusal included
  if (onUsage && response.usage) {
    try {
      onUsage({ model: String(response.model || model), asked: model, input: Number(response.usage.input_tokens) || 0, output: Number(response.usage.output_tokens) || 0 });
    } catch {}
  }
  if (response.stop_reason === 'refusal') throw new ReadError('refused', 'Claude отказался читать это фото.');
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return parseAnswer(text);
  } catch {
    throw new ReadError('format', response.stop_reason === 'max_tokens' ? 'Claude не успел дописать ответ. Сними этикетку ещё раз.' : 'Claude ответил не по форме. Сними этикетку ещё раз.');
  }
}

// ---------- how to get into a firm ----------
// A courier loses most time at firms: which gate, which block, reception on what floor, when they are open.
// Claude looks it up on the web once; the app keeps the answer for that address (firms.js) and never asks again.
// Only the firm's name and its street address go out: never a person's name, never a flat.

const FIRM_KEYS = ['name', 'entrance', 'floor', 'hours', 'how', 'phone'];
const FIRM_SCHEMA = {
  type: 'object',
  properties: { found: { type: 'boolean' }, ...Object.fromEntries(FIRM_KEYS.map((f) => [f, { type: 'string' }])), sure: { type: 'string', enum: ['yes', 'partly', 'no'] } },
  required: ['found', ...FIRM_KEYS, 'sure'],
  additionalProperties: false,
};

const FIRM_SYSTEM = `You help a parcel courier in Poland deliver to businesses. A courier with a van and a parcel in hand needs to know, in a few seconds, how to physically reach the recipient at the given street address: which entrance, gate or building of a complex, which floor, whether there is a reception desk, when they are open, and anything else that saves time at the door (goods entrance, intercom name, "wejście od podwórza", a parcel point at the reception).

Search the web: the firm's own site (contact page, "dojazd", "jak do nas trafić"), Google and other business listings, office building pages. Prefer facts about this exact address; a firm with several branches may have a different one elsewhere.

Answer in Russian, short, for a person reading at a door. Fields:
- found: true when you found the firm at this address.
- name: the firm's name as it is known at this address.
- entrance: which entrance, gate, block or staircase, and from which street or side. Empty when unknown.
- floor: the floor or the office number. Empty when unknown.
- hours: opening hours of the office or of goods receipt, as short as "пн–пт 8–16". Empty when unknown.
- how: one or two short sentences of what else helps at the door. Empty when there is nothing.
- phone: the firm's public phone at this address, or empty.
- sure: "yes" when the sources clearly say it about this address, "partly" when some of it is likely but not certain, "no" when you found almost nothing.

Never invent: an empty field is better than a guess. No links and no source names in the fields.`;

const FIRM_JSON = ' Answer with one JSON object and nothing else. Its keys: found (true or false), name, entrance, floor, hours, how, phone (strings), sure ("yes", "partly" or "no").';

/** Claude's answer about a firm as text -> the fields. Throws when there is no JSON object in it. */
export function parseFirm(text) {
  const a = text.indexOf('{');
  const b = text.lastIndexOf('}');
  if (a === -1 || b <= a) throw new Error('no object');
  const raw = JSON.parse(text.slice(a, b + 1));
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('not an object');
  const out = { found: raw.found === true || raw.found === 'true', sure: ['yes', 'partly', 'no'].includes(raw.sure) ? raw.sure : 'no' };
  for (const f of FIRM_KEYS) out[f] = raw[f] == null ? '' : String(raw[f]).trim();
  return out;
}

/**
 * Look up on the web how to get into a firm. firm: its name ('' to ask what is at the address at all);
 * address: "Puławska 12, 02-566 Warszawa". Returns the fields of FIRM_SCHEMA and `sources`: [{ url, title }].
 */
export async function findFirm({ apiKey, model, firm, address, onUsage = null }) {
  const Anthropic = await loadSdk();
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 1, timeout: 120000 });
  return askFirm(Anthropic, client, { model, firm, address, onUsage });
}

/** The lookup itself, apart from the library that carries it. */
export async function askFirm(Anthropic, client, { model, firm, address, onUsage = null }) {
  const question = firm
    ? `Firm: ${firm}\nAddress: ${address}\nHow does a courier get to this firm at this address?`
    : `Address: ${address}\nWhich businesses or offices are at this address, and how does a courier get in (entrance, floor, reception, hours)? Put the main one in "name".`;
  const tools = [{ type: 'web_search_20260318', name: 'web_search', max_uses: 3, user_location: { type: 'approximate', city: 'Warsaw', region: 'Mazowieckie', country: 'PL', timezone: 'Europe/Warsaw' } }];
  const usage = { input: 0, output: 0, searches: 0, model: '' };
  const sources = new Map();

  const request = (shape, messages) => {
    const params = { model, max_tokens: 8000, system: FIRM_SYSTEM, tools, messages };
    if (shape < 2) params.output_config = { effort: 'low', format: { type: 'json_schema', schema: FIRM_SCHEMA } };
    else params.output_config = { effort: 'low' };
    if (shape === 0) return client.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' });
    return client.messages.create(params);
  };

  let shape = HAS_SERVER_FALLBACK.has(model) ? 0 : 1;
  const first = () => [{ role: 'user', content: shape === 2 ? question + FIRM_JSON : question }];
  let messages = first();
  let response;
  for (let turn = 0; turn < 4; turn++) {
    try {
      response = await request(shape, messages);
    } catch (e) {
      const err = toReadError(e, Anthropic);
      // the API did not take the request as written: on the first turn a plainer shape may pass
      if (err.kind === 'request' && shape < 2 && turn === 0) {
        shape++;
        messages = first();
        turn--;
        continue;
      }
      throw err;
    }
    const u = response.usage || {};
    usage.input += Number(u.input_tokens) || 0;
    usage.output += Number(u.output_tokens) || 0;
    usage.searches += Number(u.server_tool_use && u.server_tool_use.web_search_requests) || 0;
    usage.model = String(response.model || model);
    for (const b of response.content || []) {
      if (b.type === 'web_search_tool_result' && Array.isArray(b.content)) {
        for (const r of b.content) if (r && r.url && sources.size < 4 && !sources.has(r.url)) sources.set(r.url, { url: r.url, title: String(r.title || '') });
      }
    }
    // a long search may stop halfway: it is sent back as it stands and Claude goes on
    if (response.stop_reason !== 'pause_turn') break;
    messages = [...messages, { role: 'assistant', content: response.content }];
  }

  if (onUsage) {
    try {
      onUsage({ model: usage.model, asked: model, input: usage.input, output: usage.output, searches: usage.searches });
    } catch {}
  }
  if (response.stop_reason === 'refusal') throw new ReadError('refused', 'Claude отказался искать эту фирму.');
  const text = (response.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  try {
    return { ...parseFirm(text), sources: [...sources.values()] };
  } catch {
    throw new ReadError('format', 'Claude ответил не по форме. Попробуй ещё раз.');
  }
}

/** Can this key use this model? Costs nothing: only the model's description is asked for. */
export async function checkModel(apiKey, model) {
  const Anthropic = await loadSdk();
  const client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 0, timeout: 15000 });
  try {
    await client.models.retrieve(model);
    return true;
  } catch (e) {
    throw toReadError(e, Anthropic);
  }
}

// ---------- on-device reading ----------

let workerPromise = null;
let chain = Promise.resolve();

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.crossOrigin = 'anonymous';
    s.onload = resolve;
    s.onerror = () => {
      s.remove();
      reject(new Error('script failed: ' + src));
    };
    document.head.append(s);
  });
}

function getWorker() {
  if (!workerPromise) {
    workerPromise = (async () => {
      if (!window.Tesseract) await loadScript(TESSERACT_URL);
      const worker = await window.Tesseract.createWorker('pol', 1);
      await worker.setParameters({ preserve_interword_spaces: '1' });
      return worker;
    })().catch(() => {
      workerPromise = null;
      throw new ReadError('network', 'Чтение на телефоне ещё не скачано, а связи нет.');
    });
  }
  return workerPromise;
}

/**
 * Read all text on the photo.
 * mode 'auto' lets the reader find the text blocks itself (a whole label with codes and boxes),
 * mode 'sparse' looks for scattered lines anywhere in the frame, mode 'block' reads the frame as one column.
 * box, skew - where the label is and how it is tilted, as findLabel() reports them;
 * scale enlarges the picture, quarter turns it by that many right angles. See prep.js.
 */
export function localOcr(canvas, { mode = 'auto', box = null, scale = 1, skew = 0, quarter = 0 } = {}) {
  const job = async () => {
    const worker = await getWorker();
    await worker.setParameters({ tessedit_pageseg_mode: mode === 'sparse' ? '11' : mode === 'block' ? '6' : '3' });
    const { data } = await worker.recognize(prepare(canvas, { box, scale, skew, quarter }));
    return data.text || '';
  };
  const p = chain.then(job, job);
  chain = p.catch(() => {});
  return p;
}

/** Download and start the on-device reader ahead of time, so it also works later without signal. */
export function warmLocalOcr() {
  return getWorker().then(() => true, () => false);
}
