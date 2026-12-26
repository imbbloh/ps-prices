// Telegram front end for the same price lookup the website uses.
//
// It shares server.js outright -- the catalogue, the resolver, the extractor,
// the cross-region reconciliation -- so a fix to prices is a fix here too, and
// there is no second copy of any of it to drift.
//
// Three ways in, because Telegram has no equivalent of a text box with a
// dropdown under it:
//
//   INLINE     Typing "@yourbot ghost" in any chat asks the bot for matches as
//              you type, and Telegram renders them as a live list. This is the
//              closest thing to the website's suggestion dropdown, and it is
//              the reason the catalogue matters here: matching runs in memory
//              against 12,000 names, so it answers instantly.
//   BUTTONS    Sending a title to the bot directly. When the text matches one
//              game it prices it; when it matches several it offers them as
//              buttons, which is the dropdown again in a form that works in a
//              plain chat.
//   COMMANDS   /start, /cur, and a concept ID or store URL pasted straight in.
//
// Prices take ten to forty seconds (twenty storefronts, and a cold Render dyno
// before them), which is far too long for a silent chat. So every lookup posts
// "Looking up..." immediately and edits that same message when the results
// land, rather than leaving the user wondering.
//
// On Render it runs by webhook, so a message wakes the sleeping free dyno.
// Anywhere else it long polls, which needs no public URL.

// Held as a module reference, not destructured. server.js requires this file
// back, and a circular require returns whatever the other module has exported so
// far -- which, at the moment it loads the bot, may be nothing at all.
// Destructuring freezes those undefined values forever; reading through the
// reference at call time picks up the real functions once both files finish
// loading.
const S = require('./server.js');

const TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const API = process.env.TELEGRAM_API || 'https://api.telegram.org';
const FX_URL = process.env.FX_URL || 'https://open.er-api.com/v6/latest/USD';

const TOP = 5;                       // regions shown before "Show more"
const SUGGEST = 8;                   // buttons offered when a title is ambiguous
const INLINE = 20;                   // Telegram's own cap on inline results
const TOP_N = 20;                    // entries in /top and /new
const FX_TTL = 6 * 3600 * 1000;      // the rates are daily; six hours is plenty
const CACHE_TTL = 10 * 60 * 1000;    // a "Show more" press long after the fact

// ---------------------------------------------------------------- transport

// Every failure here used to return null silently, which made a broken bot look
// like an idle one: no reply, no log line, nothing to go on. Telegram explains
// its refusals in `description`, so say so.
async function tg(method, body, ms = 20000) {
  if (!TOKEN) return null;
  try {
    const r = await fetch(API + '/bot' + TOKEN + '/' + method, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(ms)
    });
    const j = await r.json().catch(() => null);
    if (j && j.ok) return j.result;
    // 409 means a second instance is polling the same token -- an old Render
    // deploy still winding down, or a webhook left set. Updates go to whichever
    // asked last, so this looks exactly like messages being ignored.
    console.error('telegram: ' + method + ' -> ' +
      ((j && (j.description || j.error_code)) || 'HTTP ' + r.status));
    return null;
  } catch (e) {
    console.error('telegram: ' + method + ' -> ' + (e.name === 'TimeoutError' ? 'timed out' : e.message));
    return null;
  }
}

// ---------------------------------------------------------------- currency

let fxCache = { rates: null, ts: 0 };
async function getFx() {
  if (fxCache.rates && Date.now() - fxCache.ts < FX_TTL) return fxCache;
  try {
    const j = await (await fetch(FX_URL, { signal: AbortSignal.timeout(10000) })).json();
    if (j && j.rates) fxCache = { rates: j.rates, ts: Date.now() };
  } catch (e) { /* keep whatever we had: stale rates beat no prices */ }
  return fxCache;
}

// Rates are quoted against USD, so any pair is one divide and one multiply.
const convert = (price, from, to, rates) =>
  (rates && rates[from] && rates[to]) ? (price / rates[from]) * rates[to] : null;

// Local prices use the disambiguated symbol, because twenty storefronts put
// several dollars and several kroner next to each other and a bare "$" would be
// a lie in half of them -- TWD prints NT$, UAH prints UAH. The converted column
// uses the narrow symbol instead: it repeats on every row, the header already
// names the currency, and "S$47.28" reads better than "SGD 47.28" twenty times.
function money(cur, n, narrow) {
  try {
    return new Intl.NumberFormat('en', {
      style: 'currency', currency: cur,
      currencyDisplay: narrow ? 'narrowSymbol' : 'symbol',
      maximumFractionDigits: n >= 1000 ? 0 : 2
    }).format(n);
  } catch (e) { return cur + ' ' + n; }
}

// The narrow symbol for SGD is a bare "$", which is exactly the ambiguity the
// disambiguated form exists to avoid -- and this is the column every row is
// compared on. These are the compact-but-unambiguous forms people actually
// write; anything not listed falls back to the narrow symbol.
const COMPACT = { SGD: 'S$', USD: 'US$', AUD: 'A$', CAD: 'C$', NZD: 'NZ$', HKD: 'HK$', TWD: 'NT$' };
function converted(cur, n) {
  const p = COMPACT[cur];
  if (!p) return money(cur, n, true);
  const digits = n >= 1000 ? 0 : 2;
  return p + new Intl.NumberFormat('en', {
    minimumFractionDigits: digits, maximumFractionDigits: digits
  }).format(n);
}

// Region codes are for the URL bar. A list of places to buy something should
// name the places.
const REGION_NAMES = {
  US: 'United States', UA: 'Ukraine', IN: 'India', JP: 'Japan', BR: 'Brazil',
  TR: 'Turkey', ID: 'Indonesia', MY: 'Malaysia', TW: 'Taiwan', HK: 'Hong Kong',
  KR: 'South Korea', ZA: 'South Africa', PL: 'Poland', NO: 'Norway',
  CA: 'Canada', AU: 'Australia', MX: 'Mexico', GB: 'United Kingdom',
  DE: 'Germany', SG: 'Singapore'
};

// US -> 🇺🇸. Telegram draws these itself on every platform, so unlike the
// website -- where Chrome on Windows has no glyphs and needs image flags --
// the emoji are safe here.
const flag = r => String.fromCodePoint(...[...r.toUpperCase()]
  .map(c => 0x1f1e6 + c.charCodeAt(0) - 65));

// ---------------------------------------------------------------- matching

// The same prefix logic the website's dropdown uses: match on the loose key so
// punctuation, trademark signs and case cannot get in the way.
function suggest(q, limit = SUGGEST) {
  const cat = S.getCatalog();
  const k = S.keyName(q || '');
  if (!cat || k.length < 2) return [];
  const starts = [], has = [];
  for (const [name, id] of cat) {
    if (name.startsWith(k)) starts.push([name, id]);
    else if (name.includes(k)) has.push([name, id]);
    if (starts.length >= limit) break;
  }
  // Prefixes first: someone typing "ghost of" wants Ghost of Tsushima before
  // any game with "ghost of" buried in the middle of its name.
  return [...starts, ...has].slice(0, limit).map(([name, id]) => ({
    conceptId: id,
    name: (cat.names && cat.names.get(id)) || name
  }));
}

// ---------------------------------------------------------------- rendering

const esc = s => ('' + s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Ranked cheapest first in the target currency. Regions the store redirected to
// a foreign currency are dropped: their price is real but it is not that
// region's, so ranking them would be comparing the wrong thing.
function rankRows(results, target, rates) {
  return results
    .filter(x => x.price != null && !x.redirected)
    .map(x => ({ ...x, conv: convert(x.price, x.currency, target, rates) }))
    .sort((a, b) => (a.conv == null) - (b.conv == null) || (a.conv - b.conv));
}

// The home store, worked out from the currency being converted into: SGD -> SG,
// EUR -> DE. A list of cheap regions means nothing without knowing what the game
// costs at home, and the home store is usually nowhere near the top five.
//
// It is a button rather than a line of text: it is a reference and a link, not
// a ranked result, and a button says both at a glance without competing with
// the list for space.
function homeRegion(target) {
  return Object.keys(S.EXPECT).find(r => S.EXPECT[r] === target) || null;
}

function homeButton(pr, target, rates) {
  const home = homeRegion(target);
  if (!home) return null;
  const row = pr.results.find(x => x.region === home && x.price != null);
  if (!row || !row.url) return null;
  const conv = convert(row.price, row.currency, target, rates);
  return {
    text: flag(home) + ' ' + (conv != null ? converted(target, conv) : money(row.currency, row.price)),
    url: row.url
  };
}

// Two lines per region: who and how much, then what the store itself charges.
//
//   1.  🇺🇦 Ukraine  ·  S$47.28
//       U̶A̶H̶ ̶2̶,̶1̶9̶9̶  UAH 1,649  🚫 ENG
//
// The rank is padded to a fixed width so country names start at the same
// indent. U+2007 FIGURE SPACE is exactly as wide as a digit, which is what it
// exists for; ordinary spaces cannot hold a column in a proportional font, and
// Telegram's only fixed-width context -- a code span -- allows no nesting, so it
// would cost both the links and the strikethrough.
//
// On the second line the old price comes first, struck through, and the price
// you actually pay follows it, which is the order the stores themselves use.
// Neither is a link: the converted price above already opens the same page, and
// three links to one destination in two lines is three chances to mistap.
//
// Only the absence of English is marked. A tick on nineteen rows out of twenty
// is noise; the one row where the game is not playable in a language you read is
// the whole point. Unknown stays blank -- the extractor reports null when a
// storefront's spec table could not be read, and a blank is honest where "no
// English" would be a guess.
const FIGURE_SPACE = '\u2007';

function rankLabel(i, total) {
  const n = String(i + 1);
  return FIGURE_SPACE.repeat(Math.max(0, String(total).length - n.length)) + n + '.';
}

function line(x, target, i, total) {
  const place = REGION_NAMES[x.region] || x.region;
  const link = t => x.url ? '<a href="' + esc(x.url) + '">' + esc(t) + '</a>' : esc(t);

  const head = '<b>' + rankLabel(i, total) + '  ' + flag(x.region) + ' ' + esc(place) +
               '  ·  ' + (x.conv != null ? link(converted(target, x.conv)) : '—') + '</b>';

  const bits = [];
  if (x.original != null) bits.push('<s>' + esc(money(x.currency, x.original)) + '</s>');
  bits.push(esc(money(x.currency, x.price)));
  if (x.english === false) bits.push('🚫 ENG');
  return head + '\n    <i>' + bits.join('  ') + '</i>';
}

// How many editions the game has, and which storefronts disagree.
//
// Nearly every region lists the same editions, so one number covers the lot:
// the count the most regions agree on. Where a storefront differs -- an extra
// bundle sold only in Korea, say -- it is named rather than averaged away,
// because that difference is exactly what a shopper comparing regions wants to
// see. Regions with no priced editions at all say nothing either way.
function editionSummary(results) {
  const counts = new Map();                    // edition count -> regions with it
  for (const x of results || []) {
    const n = (x.editions || []).length;
    if (!n) continue;
    if (!counts.has(n)) counts.set(n, []);
    counts.get(n).push(x.region);
  }
  if (!counts.size) return null;

  // The count the most regions agree on; on a tie, the smaller count, since the
  // extra listings are the anomaly rather than the norm.
  const common = [...counts.entries()]
    .sort((a, b) => b[1].length - a[1].length || a[0] - b[0])[0][0];
  const plural = n => n + (n === 1 ? ' Edition' : ' Editions');

  const odd = [...counts.entries()]
    .filter(([n]) => n !== common)
    .sort((a, b) => a[0] - b[0])
    .map(([n, regions]) => plural(n) + ' in ' + regions.map(flag).join(' '));

  return [plural(common) + ' Found.', ...odd].join(' ');
}

function formatPrices(pr, target, rates, limit) {
  const rows = rankRows(pr.results, target, rates);
  if (!rows.length) {
    return { text: '<b>' + esc(pr.title) + '</b>\nNo region has a price for this one.', rows: 0 };
  }
  const shown = rows.slice(0, limit);
  const body = shown.map((x, i) => line(x, target, i, shown.length)).join('\n');
  // No subtitle when the rates are fine: the prices are already in order and
  // each one carries its own currency symbol, so the line only restated what
  // the list shows. It stays for the one case that is not self-evident.
  const head = '🎮 <b>' + esc(pr.title) + '</b>' +
    (rates ? '' : '\n<i>Local prices only — no live exchange rates</i>');
  const foot = [pr.priced + '/' + pr.total + ' Regions Priced.', editionSummary(pr.results)]
    .filter(Boolean).join('\n');
  return {
    text: head + '\n\n' + body + '\n\n<i>' + esc(foot) + '</i>',
    rows: rows.length,
    home: homeButton(pr, target, rates)
  };
}

// One row: the home price on the left as a link, "Show More" on the right when
// there is more to show. Telegram sizes buttons to their row, so two in one row
// read as a pair of small chips rather than two full-width bars.
function keyboard(out, token) {
  const row = [];
  if (out.home) row.push(out.home);
  if (token) row.push({ text: 'Show More', callback_data: 'm:' + token });
  return row.length ? { inline_keyboard: [row] } : undefined;
}

// The cover art, shown as a link preview rather than a photo message.
//
// sendPhoto would put the artwork on top, but a photo's caption is capped at
// 1024 characters and the expanded twenty-region list runs well past that --
// and a caption cannot be swapped for longer text later, so pressing Show More
// would have nowhere to put the result. A preview keeps the message a message:
// unlimited length, editable in place, with the picture above the text.
//
// show_above_text puts it where a header belongs; prefer_large_media asks for
// the full-width rendering instead of a thumbnail. Clients too old for either
// fall back to a plain preview, and a game with no artwork gets none at all.
const preview = image => image
  ? { url: image, prefer_large_media: true, show_above_text: true }
  : { is_disabled: true };

// ---------------------------------------------------------------- state

// Two small in-memory maps. Losing either on restart costs a user one repeated
// search, so neither is worth a database.
const target = new Map();            // chat id -> currency to convert into
const recent = new Map();            // token -> a finished lookup, for "Show more"

function remember(pr) {
  const token = Math.random().toString(36).slice(2, 10);
  recent.set(token, { pr, ts: Date.now() });
  for (const [k, v] of recent) if (Date.now() - v.ts > CACHE_TTL) recent.delete(k);
  return token;
}

// ---------------------------------------------------------------- flows

// A title that opens the game's store page.
//
// The storefront follows the chat's currency rather than always being en-us:
// someone converting into SGD wants the Singapore page, and the concept id is
// global so the same id works on every storefront.
function storeLink(r, loc) {
  return '<a href="https://store.playstation.com/' + (loc || 'en-us') + '/concept/' + r.conceptId +
         '"><b>' + esc(r.name) + '</b></a>';
}

// The catalogue carries the store's own popularity order for the first few
// hundred games; everything past that is unranked and stays out of these lists.
function topList(limit, days) {
  const cat = S.getCatalog();
  if (!cat || !cat.rows) return [];
  const cutoff = days
    ? new Date(Date.now() - days * 86400000).toISOString().slice(0, 10)
    : null;
  // Free-to-play games are excluded: they top a best-sellers chart permanently
  // and there is no price to compare across regions.
  return cat.rows
    .filter(r => r.rank && !r.free && (!cutoff || (r.releaseDate && r.releaseDate >= cutoff)))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, limit);
}

const HELP = [
  '<b>PlayStation price check</b>',
  '',
  'Send a game title and I will price it in 20 regions, cheapest first.',
  '',
  '· Type <code>@BOT ghost of</code> in any chat for a live list of titles.',
  '· A concept ID or a store URL works too.',
  '· <code>/top</code> — what is popular now.  <code>/new</code> — popular recent releases.',
  '· <code>/cur USD</code> changes the currency I convert into (default SGD).'
].join('\n');

async function priceInto(chatId, messageId, query, cur) {
  const pr = await S.lookup(query);
  if (pr.error) {
    return tg('editMessageText', {
      chat_id: chatId, message_id: messageId, parse_mode: 'HTML',
      text: esc(pr.error)
    });
  }
  const { rates } = await getFx();
  const out = formatPrices(pr, cur, rates, TOP);
  const token = remember(pr);
  return tg('editMessageText', {
    chat_id: chatId, message_id: messageId, parse_mode: 'HTML',
    link_preview_options: preview(pr.image),
    text: out.text,
    reply_markup: keyboard(out, out.rows > TOP ? token : null)
  });
}

// Posts the placeholder first: twenty storefronts take far too long to leave a
// chat silent, and editing one message reads better than a second one arriving.
async function startLookup(chatId, query, label, cur) {
  const msg = await tg('sendMessage', {
    chat_id: chatId, parse_mode: 'HTML',
    text: 'Looking up <b>' + esc(label || query) + '</b>…'
  });
  if (!msg) return;
  return priceInto(chatId, msg.message_id, query, cur);
}

async function onText(chatId, text) {
  const cur = target.get(chatId) || 'SGD';
  const t = text.trim();

  // "/start 235227" is what a tapped title in /top sends back.
  const started = t.match(/^\/start\s+(\d{5,})$/);
  if (started) {
    const cat0 = S.getCatalog();
    const known = cat0 && cat0.names && cat0.names.get(started[1]);
    return startLookup(chatId, started[1], known || started[1], cur);
  }
  if (/^\/(start|help)/.test(t)) {
    return tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML', text: HELP });
  }
  // What is popular now, and what is popular among recent releases. Both read
  // the catalogue in memory: no store request, so they answer instantly, unlike
  // a price lookup.
  if (/^\/(top|new)\b/i.test(t)) {
    const days = /^\/new/i.test(t) ? 30 : 0;
    const n = Math.min(parseInt((t.match(/\s(\d+)/) || [])[1], 10) || TOP_N, 40);
    const list = topList(n, days);
    if (!list.length) {
      return tg('sendMessage', { chat_id: chatId,
        text: 'No popularity data yet — the catalogue needs a ranking run.' });
    }
    // A list of twenty will not fit in buttons -- Telegram would stack twenty
    // full-width bars under the message -- so each title is a link instead.
    const loc = S.LOCALES[homeRegion(cur)] || 'en-us';
    const rows = list.map((r, i) => rankLabel(i, list.length) + '  ' + storeLink(r, loc) +
      (days && r.releaseDate ? '  <i>' + esc(r.releaseDate) + '</i>' : ''));
    return tg('sendMessage', {
      chat_id: chatId, parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      text: '<b>' + (days ? 'Best selling, released in the last 30 days' : 'Best selling right now') +
            '</b>\n\n' + rows.join('\n') +
            '\n\n<i>Tap a title for its store page, or send it to me to price it.</i>'
    });
  }

  if (/^\/cur/i.test(t)) {
    const c = (t.split(/\s+/)[1] || '').toUpperCase();
    if (!/^[A-Z]{3}$/.test(c)) {
      return tg('sendMessage', { chat_id: chatId, text: 'Currency now: ' + cur + '. Use e.g. /cur USD' });
    }
    target.set(chatId, c);
    return tg('sendMessage', { chat_id: chatId, text: 'Converting into ' + c + ' from now on.' });
  }

  // "/p 235227" is what an inline pick sends back; a pasted URL or bare ID is
  // the same thing typed by hand. All go straight to the lookup.
  const direct = t.replace(/^\/p\s+/, '');
  if (/^\d{5,}$/.test(direct) || /store\.playstation\.com/.test(direct)) {
    return startLookup(chatId, direct, direct, cur);
  }

  // One catalogue match, or a title specific enough to resolve on its own:
  // price it. Several matches: offer them, which is the dropdown in a chat.
  const cat = S.getCatalog();
  const exact = cat && (cat.get(S.keyName(t)) || S.catalogPrefix(t));
  if (exact) return startLookup(chatId, t, t, cur);

  const hits = suggest(t);
  if (hits.length === 1) return startLookup(chatId, hits[0].conceptId, hits[0].name, cur);
  if (hits.length) {
    return tg('sendMessage', {
      chat_id: chatId, parse_mode: 'HTML',
      text: 'Which one?',
      reply_markup: {
        inline_keyboard: hits.map(h => [{
          text: h.name.length > 60 ? h.name.slice(0, 57) + '…' : h.name,
          callback_data: 'g:' + h.conceptId
        }])
      }
    });
  }
  // Nothing catalogued: the store's own search still resolves plenty.
  return startLookup(chatId, t, t, cur);
}

async function onCallback(cb) {
  const chatId = cb.message && cb.message.chat && cb.message.chat.id;
  const data = cb.data || '';
  await tg('answerCallbackQuery', { callback_query_id: cb.id });
  if (!chatId) return;
  const cur = target.get(chatId) || 'SGD';

  if (data.startsWith('g:')) {                     // a title was picked
    const cat = S.getCatalog();
    const id = data.slice(2);
    const name = (cat && cat.names && cat.names.get(id)) || id;
    return tg('editMessageText', {
      chat_id: chatId, message_id: cb.message.message_id, parse_mode: 'HTML',
      text: 'Looking up <b>' + esc(name) + '</b>…'
    }).then(() => priceInto(chatId, cb.message.message_id, id, cur));
  }

  if (data.startsWith('m:')) {                     // show every region
    const hit = recent.get(data.slice(2));
    if (!hit) {
      return tg('sendMessage', { chat_id: chatId, text: 'That search has expired — send the title again.' });
    }
    const { rates } = await getFx();
    const out = formatPrices(hit.pr, cur, rates, Object.keys(S.LOCALES).length);
    return tg('editMessageText', {
      chat_id: chatId, message_id: cb.message.message_id, parse_mode: 'HTML',
      link_preview_options: preview(hit.pr.image), text: out.text,
      reply_markup: keyboard(out, null)      // expanded: the home link stays
    });
  }
}

// The live dropdown. Answers from the in-memory catalogue only -- no store
// request, no price lookup -- because Telegram expects an inline answer in well
// under a second and prices take tens of them.
async function onInline(q) {
  const hits = suggest(q.query, INLINE);
  return tg('answerInlineQuery', {
    inline_query_id: q.id,
    cache_time: 60,
    results: hits.map(h => ({
      type: 'article',
      id: String(h.conceptId),
      title: h.name,
      description: 'Price it in 20 regions',
      input_message_content: { message_text: '/p ' + h.conceptId }
    }))
  });
}

// ---------------------------------------------------------------- auto-reply

// Telegram's Chat Automation lets the owner attach this bot to their personal
// account; messages people send to that account then arrive as business_message.
// They get one fixed reply, sent from the owner's account. They never reach
// onText: a customer saying "hi" must not trigger a price lookup.
const AUTO_REPLY = process.env.AUTO_REPLY ||
  'Hi, for game orders at the moment only via WhatsApp:\nhttps://wa.me/imbblohgames';
const REPLY_GAP = 12 * 3600 * 1000;    // per person; forgotten if the dyno restarts
const TELEGRAM_SERVICE = 777000;       // Telegram's own login-code chat
const replied = new Map();             // "connection:chat" -> time of last reply

async function onBusiness(m) {
  if (!m.from || !m.chat || m.chat.type !== 'private') return;
  const now = Date.now();
  for (const [k, at] of replied) if (now - at >= REPLY_GAP) replied.delete(k);
  const key = m.business_connection_id + ':' + m.chat.id;

  // Written by the owner: they are handling this chat, so stay out of it.
  if (m.from.id !== m.chat.id) { replied.set(key, now); return; }
  if (m.from.is_bot || m.from.id === TELEGRAM_SERVICE || replied.has(key)) return;

  replied.set(key, now);               // before sending: a burst gets one reply
  const sent = await tg('sendMessage', {
    business_connection_id: m.business_connection_id, chat_id: m.chat.id, text: AUTO_REPLY
  });
  if (!sent) replied.delete(key);
}

async function handleUpdate(u) {
  try {
    // One line per update, so a quiet bot can be told apart from a deaf one.
    const what = u.inline_query ? 'inline ' + JSON.stringify(u.inline_query.query)
      : u.callback_query ? 'button ' + u.callback_query.data
      : (u.message && u.message.text) ? 'text ' + JSON.stringify(u.message.text)
      : Object.keys(u).filter(k => k !== 'update_id').join(',');
    console.log('telegram: ' + what);
    if (u.business_message) return await onBusiness(u.business_message);
    if (u.inline_query) return await onInline(u.inline_query);
    if (u.callback_query) return await onCallback(u.callback_query);
    const m = u.message || u.edited_message;
    if (m && m.text && m.chat) return await onText(m.chat.id, m.text);
  } catch (e) {
    // One malformed update must never take the bot down.
    console.error('bot: ' + (e && e.message));
  }
}

// ---------------------------------------------------------------- polling

// Used where there is no public URL. It does not keep a free Render dyno awake:
// only inbound traffic does, so on Render the bot uses startWebhook instead.
const UPDATES = ['message', 'callback_query', 'inline_query', 'business_message'];
const POLL = 25;                       // seconds Telegram holds an empty poll open

async function startPolling() {
  if (!TOKEN) return;
  await tg('deleteWebhook', { drop_pending_updates: false });
  let offset = 0;
  console.log('telegram: polling');
  for (;;) {
    // The abort has to outlast the long poll. It did not -- a 50 s poll under a
    // 20 s abort was cancelled every single time, so the bot spent its life
    // restarting the connection and answered only what happened to arrive in
    // the first few seconds of a window.
    const ups = await tg('getUpdates',
      { offset, timeout: POLL, allowed_updates: UPDATES },
      (POLL + 15) * 1000);
    if (!ups) { await new Promise(r => setTimeout(r, 3000)); continue; }
    for (const u of ups) {
      offset = u.update_id + 1;
      handleUpdate(u);                 // not awaited: a slow lookup must not
    }                                  // stall the next person's message
  }
}

// Telegram calls us, and that inbound request is what wakes a sleeping dyno.
// Falls back to polling if Telegram refuses the address.
async function startWebhook(url) {
  const ok = await tg('setWebhook', { url, allowed_updates: UPDATES });
  if (ok) return console.log('telegram: webhook registered');
  console.error('telegram: webhook refused, polling instead');
  return startPolling();
}

module.exports = {
  startWebhook,
  handleUpdate, startPolling, suggest, rankRows, formatPrices,
  convert, money, converted, flag, rankLabel, editionSummary, preview, topList, storeLink, homeButton, homeRegion, keyboard, remember, recent, target, tg, hasToken: () => !!TOKEN
};
