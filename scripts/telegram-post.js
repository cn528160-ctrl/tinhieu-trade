#!/usr/bin/env node
/*
 * Đăng bài tự động lên kênh Telegram (@botbtc2030) – chạy bằng GitHub Actions, không cần máy/ trợ lý nào bật.
 *
 *   node scripts/telegram-post.js --mode pre      # bài "Trước phiên Mỹ" (~19:50 VN)
 *   node scripts/telegram-post.js --mode result   # bài "Kết quả phiên Mỹ đêm qua" (~07:00 VN)
 *
 * Biến môi trường:
 *   TELEGRAM_BOT_TOKEN   token bot (repo secret). Không bao giờ được in ra log.
 *   TELEGRAM_CHAT_ID     mặc định -1005907974952 (kênh @botbtc2030)
 *   DRY_RUN=1            chỉ in nội dung bài, KHÔNG gửi lên Telegram (cũng bật bằng --dry-run)
 *   NOW=<ISO>            giả lập thời điểm chạy (cũng --now <ISO>), để thử lại các ngày cũ
 *   DATA_SOURCE=futures|spot   ép nguồn dữ liệu (mặc định: thử Futures trước, bị chặn thì dùng Spot)
 *   ORB_VWAP=1           bật lọc VWAP như trong app (mặc định tắt = mặc định của app)
 *   FORCE=1              bài "pre" vẫn đăng dù đã quá 21:00 giờ VN (dùng khi chạy tay)
 *
 * Chiến lược KHÔNG viết lại: script đọc index.html của chính repo và nạp nguyên các hàm của app
 * (orbInd, runOrb, orbStep, orbTrade…) nên luôn khớp với app. Lỗi dữ liệu → thoát mã ≠ 0, không đăng gì.
 */
'use strict';
const fs = require('fs');
const path = require('path');

const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '-1005907974952';
const COINS = ['BTCUSDT', 'ETHUSDT'];
const LOOKBACK_DAYS = 6;   // mô phỏng lùi vài ngày để lệnh mở từ các đêm trước (tối đa 48h) vẫn được tính / báo cáo

/* ---------- nạp các hàm chiến lược từ index.html của app ---------- */
function loadApp(htmlPath) {
  const L = fs.readFileSync(htmlPath || path.join(__dirname, '..', 'index.html'), 'utf8').split('\n');
  const find = re => { const i = L.findIndex(l => re.test(l)); if (i < 0) throw new Error('index.html đổi cấu trúc: không tìm thấy ' + re); return i; };
  const iFmt = find(/^const fmtN =/), iIsF = find(/^const isF =/), iEnd = find(/^if \(typeof module !== 'undefined' && typeof window === 'undefined'/);
  const code = [
    L[iFmt], L[find(/^const sgn\$ =/)], L[find(/^const esc =/)],
    L.slice(iIsF, iEnd).join('\n'),               // chỉ báo + engine + khối ORB (orbInd, orbSignal, orbStep, runOrb, ...)
    'return { ORB_P, BOT_DEF, orbInd, orbBias, runOrb, newBotState, orbWhy };'
  ].join('\n');
  // cfg/TZ/$ chỉ là giá trị giả cho phần giao diện của app; logic chiến lược không dùng tới
  return new Function('cfg', 'TZ', '$', code)({}, 7 * 3600, () => ({}));
}

/* ---------- dữ liệu thị trường ---------- */
const SOURCES = [
  { id: 'futures', label: 'Binance Futures', rest: 'https://fapi.binance.com', kl: '/fapi/v1/klines', probe: '/fapi/v1/time', lim: 1500 },
  { id: 'spot', label: 'Binance Spot (data-api.binance.vision)', rest: 'https://data-api.binance.vision', kl: '/api/v3/klines', probe: '/api/v3/time', lim: 1000 },
  { id: 'spot', label: 'Binance Spot (api.binance.com)', rest: 'https://api.binance.com', kl: '/api/v3/klines', probe: '/api/v3/time', lim: 1000 }
];
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function getJ(url, tries = 3) {
  let err;
  for (let k = 0; k < tries; k++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(15000) });
      const j = await r.json().catch(() => null);
      if (!r.ok) throw new Error('HTTP ' + r.status + (j && j.msg ? ' ' + j.msg : ''));
      return j;
    } catch (e) { err = e; await sleep(500 * (k + 1)); }
  }
  throw err;
}
async function pickSource() {
  const want = (process.env.DATA_SOURCE || '').toLowerCase(), errs = [];
  for (const s of SOURCES) {
    if (want && s.id !== want) continue;
    try { await getJ(s.rest + s.probe, 1); return s; } catch (e) { errs.push(s.label + ': ' + e.message); }
  }
  throw new Error('Không có nguồn dữ liệu nào dùng được' + (want ? ' (DATA_SOURCE=' + want + ')' : '') + ' → ' + errs.join(' | '));
}
const kmap = a => ({ t: a[0] / 1000, o: +a[1], h: +a[2], l: +a[3], c: +a[4], v: +a[5] });
async function klines(src, sym, tf, limit, endMs) {
  const rows = await getJ(src.rest + src.kl + '?symbol=' + sym + '&interval=' + tf + '&limit=' + Math.min(limit, src.lim) + '&endTime=' + endMs);
  if (!Array.isArray(rows) || !rows.length) throw new Error('Không có nến ' + sym + ' ' + tf);
  return rows.map(kmap);
}
/* Tải M15 / H1 / H4 của từng coin. all = gồm cả nến đang chạy; closed = chỉ nến đã đóng tại thời điểm nowS */
async function loadData(src, nowS) {
  const endMs = nowS * 1000, out = {};
  await Promise.all(COINS.map(async s => {
    const [m, h1, h4] = await Promise.all([klines(src, s, '15m', 1000, endMs), klines(src, s, '1h', 1000, endMs), klines(src, s, '4h', 1000, endMs)]);
    const cl = (a, sec) => a.filter(b => b.t + sec <= nowS);
    out[s] = { m15: cl(m, 900), h1: cl(h1, 3600), h4: cl(h4, 14400), last: m[m.length - 1] };
    const bars = out[s].m15;
    if (bars.length < 700) throw new Error(s + ': thiếu nến M15 (' + bars.length + ')');
    if (nowS - (bars[bars.length - 1].t + 900) > 1800) throw new Error(s + ': nến M15 mới nhất đã cũ (' + new Date(bars[bars.length - 1].t * 1000).toISOString() + ')');
    if (out[s].h1.length < 400 || out[s].h4.length < 400) throw new Error(s + ': thiếu nến H1/H4');
  }));
  return out;
}

/* ---------- mô phỏng bằng đúng code của app ---------- */
function orbParams(app) {
  return Object.assign({}, app.BOT_DEF, app.ORB_P, { sizing: 'full', riskUsd: 5, retest: false, vwap: process.env.ORB_VWAP === '1', chop: false, chopMax: 42.5,
    margin: 50, lev: 20, risk: 1, maxLev: 20, dayLoss: 1e9, maxPos: 1, orbMax: 1, tz: 7 * 3600, thr: 0, slAtr: 0, r1: 1.25, r2: 0, gap: true });
}
function simulate(app, D, nowS, lookbackDays) {
  const P = orbParams(app), data = {}, from = nowS - (lookbackDays || LOOKBACK_DAYS) * 86400;
  for (const s of COINS) { const bars = D[s].m15; data[s] = { bars, ind: app.orbInd(bars, D[s].h1, D[s].h4), last: bars.length - 1 }; }
  const st = app.newBotState(1000); st.orb = {};
  for (const s in data) { const k = data[s].bars.findIndex(b => b.t >= from); if (k < 301) throw new Error(s + ': không đủ nến để khởi động mô phỏng'); st.orb[s] = { lt: data[s].bars[k - 1].t, day: null, lastSigT: null, vt: null }; st.lastT[s] = st.orb[s].lt; }
  for (const s in data) {   // dựng lại trạng thái theo dõi trước mốc 'from' (giống nút Backtest của app)
    const D0 = data[s], k = D0.bars.findIndex(b => b.t >= from), sub = Object.assign({}, D0, { last: k - 1 });
    const tmp = { pos: {}, lastT: {}, sigs: [], orb: { [s]: { lt: -Infinity, day: null, lastSigT: null, vt: null } } };
    app.runOrb(tmp, { [s]: sub }, P, { shadow: true }); st.orb[s] = tmp.orb[s];
  }
  app.runOrb(st, data, P, { trade: true });
  return { st, data, P };
}

/* ---------- định dạng ---------- */
const vn = t => new Date((t + 7 * 3600) * 1000);
const pad = n => String(n).padStart(2, '0');
const dm = t => { const d = vn(t); return pad(d.getUTCDate()) + '/' + pad(d.getUTCMonth() + 1); };
const hm = t => { const d = vn(t); return pad(d.getUTCHours()) + ':' + pad(d.getUTCMinutes()); };
const nf = (x, d = 0) => (+x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
const px = (sym, x) => nf(x, sym === 'BTCUSDT' ? 0 : 2);
const usd = x => (x >= 0 ? '+' : '-') + nf(Math.abs(x), 2) + '$';
const base = s => s.replace('USDT', '');
const side = d => (d === 1 ? 'LONG' : 'SHORT');

/* ---------- bài 1: trước phiên Mỹ ---------- */
function buildPre(app, D, nowS) {
  const info = {};
  for (const s of COINS) {
    const bars = D[s].m15, ind = app.orbInd(bars, D[s].h1, D[s].h4), i = bars.length - 1;
    const b1 = ind.b1[i], b4 = ind.b4[i], adx = ind.adx1[i];
    if (!isFinite(adx)) throw new Error(s + ': không tính được ADX');
    const price = D[s].last.c, bias = b1 === b4 ? b1 : 0;
    info[s] = { price, b1, b4, bias, adx, label: bias === -1 ? 'GIẢM' : bias === 1 ? 'TĂNG' : 'lệch nhau', act: bias === -1 ? 'chỉ SHORT' : bias === 1 ? 'chỉ LONG' : 'bot đứng ngoài' };
  }
  const [a, b] = COINS.map(s => info[s]);
  const trend = a.label === b.label ? 'Xu hướng H1/H4: ' + a.label + ' → ' + a.act + '.'
    : 'Xu hướng H1/H4: ' + COINS.map(s => base(s) + ' ' + info[s].label + ' → ' + info[s].act).join('; ') + '.';
  const active = COINS.filter(s => info[s].bias && info[s].adx >= 25), trendOnly = COINS.filter(s => info[s].bias);
  let concl;
  if (active.length) concl = 'Đủ điều kiện xu hướng + ADX: bot sẽ chờ nến M15 đóng phá vùng 20:30–21:30 theo chiều ' + [...new Set(active.map(s => side(info[s].bias)))].join('/') + ' (' + active.map(base).join(', ') + ').';
  else if (trendOnly.length) concl = 'ADX còn thấp nên nhiều khả năng bot đứng ngoài tối nay, trừ khi ADX lên ≥ 25 trước khi có nến phá vùng 20:30–21:30.';
  else concl = 'H1/H4 đang lệch nhau nên nhiều khả năng bot đứng ngoài tối nay.';
  return ['📅 ' + dm(nowS) + ' · Trước phiên Mỹ',
    COINS.map(s => base(s) + ' ~' + nf(info[s].price)).join(', ') + '. ' + trend,
    'ADX H1: ' + COINS.map(s => base(s) + ' ~' + nf(info[s].adx, 1)).join(', ') + ' (cần ≥ 25).',
    '👉 ' + concl,
    'Sáng mai mình cập nhật kết quả.'].join('\n');
}

/* ---------- bài 2: kết quả đêm qua ---------- */
function noTradeReason(app, ind, bars, o1, s) {
  const adxs = [], ok = [];
  for (let i = 0; i < bars.length; i++) { const t = bars[i].t; if (t < o1 || t > o1 + 4 * 3600) continue; const a = ind.adx1[i]; adxs.push(a); if (a >= 25) ok.push(app.orbBias(ind, i)); }
  if (!adxs.length) throw new Error(s + ': thiếu nến trong cửa sổ tín hiệu');
  const lo = Math.min(...adxs), hi = Math.max(...adxs);
  if (hi < 25) return 'ADX H1 ~' + (Math.floor(lo) === Math.floor(hi) ? Math.floor(hi) : Math.floor(lo) + '–' + Math.floor(hi)) + ' < 25';   // làm tròn xuống để không bao giờ hiện "25 < 25"
  if (!ok.some(x => x !== 0)) return 'xu hướng H1–H4 lệch nhau';
  return 'không có nến M15 đóng phá vùng theo xu hướng';
}
function statusTxt(c) { return c.status === 'Dừng lỗ' ? 'dừng lỗ' : c.status; }
function buildResult(app, D, nowS) {
  const { st, data, P } = simulate(app, D, nowS);
  const S = Math.floor((nowS - 10 * 3600) / 86400) * 86400, o0 = S + P.sess, o1 = o0 + 3600;   // phiên Mỹ của "đêm qua" (ngày UTC S)
  for (const s of COINS) {   // phải đủ nến từ 20:30 VN tới hết cửa sổ tín hiệu, nếu không "đứng ngoài" sẽ là kết luận sai
    const have = new Set(data[s].bars.map(b => b.t));
    for (let t = o0; t <= o1 + 4 * 3600; t += 900) if (!have.has(t)) throw new Error(s + ': thiếu nến ' + new Date(t * 1000).toISOString());
  }
  const last = {}; for (const s of COINS) last[s] = data[s].bars[data[s].bars.length - 1].c;
  const mine = [], carry = [];
  for (const c of st.closed) { if (c.t >= o0 && c.t < o0 + 86400) mine.push({ c, open: false }); else if (c.t < o0 && (c.exitT > o0 || c.exitT > nowS - 86400)) carry.push({ c, open: false }); }
  for (const s of Object.keys(st.pos)) { const p = st.pos[s]; if (p.t >= o0 && p.t < o0 + 86400) mine.push({ c: p, open: true }); else if (p.t < o0) carry.push({ c: p, open: true }); }
  mine.sort((x, y) => x.c.t - y.c.t);
  const head = '📅 ' + dm(nowS) + ' · Kết quả phiên Mỹ đêm qua';
  const line = ({ c, open }, withDate) => {
    const sym = c.sym, tr = open ? c.tr : null, sl = c.sl0, t1 = c.t1;
    const pnl = open ? c.pnl + c.d * (last[sym] - c.e) * c.qty : c.pnl;
    const stt = open ? 'đang mở' + (c.half ? ' (đã chốt TP1, SL dời về hoà vốn/trailing)' : '') : statusTxt(c);
    return base(sym) + ' ' + side(c.d) + ' · vào ' + hm(c.t) + (withDate ? ' ' + dm(c.t) : '') + ' giá ' + px(sym, c.e) + ' · SL ' + px(sym, sl) + ' · TP1 ' + px(sym, t1) + ' (1,25R)\n→ ' + stt + (open ? ', PnL tạm tính ' : ', PnL ') + usd(pnl) + ' (50$×20)';
  };
  const tail = 'Bot mô phỏng theo nến, có lãi có lỗ; không phải lời khuyên đầu tư.';
  if (mine.length) {
    const tot = mine.reduce((a, { c, open }) => a + (open ? c.pnl + c.d * (last[c.sym] - c.e) * c.qty : c.pnl), 0);
    const lines = mine.map(m => line(m, false));
    if (mine.length > 1) lines.push('Tổng đêm qua: ' + usd(tot));
    for (const m of carry.slice(0, 1)) lines.push('Lệnh cũ ' + base(m.c.sym) + ' ' + side(m.c.d) + ' (vào ' + dm(m.c.t) + '): ' + (m.open ? 'vẫn đang mở' : 'đã đóng ' + hm(m.c.exitT) + ' ' + dm(m.c.exitT) + ', ' + statusTxt(m.c) + ' ' + usd(m.c.pnl)));
    return [head, ...lines, tail].join('\n');
  }
  // không có lệnh mới đêm qua → nêu lý do từng coin
  const reasons = {};
  for (const s of COINS) {
    const sg = st.sigs.find(x => x.sym === s && Math.floor(x.t / 86400) * 86400 === S);
    const held = carry.find(m => m.c.sym === s && (m.open || m.c.exitT > o1));   // lệnh cũ của chính coin này còn giữ trong phiên → app không xét tín hiệu mới
    if (!(sg && sg.skip) && held) { reasons[s] = 'đang giữ lệnh ' + base(s) + ' ' + side(held.c.d) + ' mở từ ' + dm(held.c.t) + ' (mỗi coin 1 lệnh)'; continue; }
    reasons[s] = sg && sg.skip ? (/1 lệnh\/lần|mỗi coin 1 lệnh/.test(sg.skip) ? 'đang có lệnh mở từ trước nên không vào thêm (1 lệnh/lần)' : sg.skip) : noTradeReason(app, data[s].ind, data[s].bars, o1, s);
  }
  const uniq = [...new Set(Object.values(reasons))];
  const adxOnly = COINS.every(s => /^ADX H1/.test(reasons[s]));
  const why = uniq.length === 1 ? uniq[0]
    : adxOnly ? 'ADX H1 < 25 (' + COINS.map(s => base(s) + ' ~' + reasons[s].replace(/^ADX H1 ~|\s*< 25$/g, '')).join(', ') + ')'
    : COINS.map(s => base(s) + ': ' + reasons[s]).join('; ');
  const lines = [head + ': bot đứng ngoài.', 'Lý do: ' + why + '.'];
  for (const m of carry.slice(0, 1)) lines.push('Lệnh cũ ' + base(m.c.sym) + ' ' + side(m.c.d) + ' (vào ' + dm(m.c.t) + '): ' + (m.open ? 'vẫn đang mở, PnL tạm tính ' + usd(m.c.pnl + m.c.d * (last[m.c.sym] - m.c.e) * m.c.qty) : 'đã đóng ' + hm(m.c.exitT) + ' ' + dm(m.c.exitT) + ', ' + statusTxt(m.c) + ' ' + usd(m.c.pnl)));
  return lines.join('\n');
}

/* ---------- Telegram ---------- */
async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) throw new Error('Thiếu TELEGRAM_BOT_TOKEN');
  let err;
  for (let k = 0; k < 3; k++) {
    try {
      const r = await fetch('https://api.telegram.org/bot' + token + '/sendMessage', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: CHAT_ID, text, disable_web_page_preview: true }), signal: AbortSignal.timeout(20000) });
      const j = await r.json().catch(() => null);
      if (r.ok && j && j.ok) return j.result.message_id;
      err = new Error('Telegram trả lỗi HTTP ' + r.status + (j && j.description ? ': ' + j.description : ''));
      if (r.status < 500 && r.status !== 429) break;
    } catch (e) { err = new Error('Không gọi được Telegram: ' + (e && e.name || 'lỗi mạng')); }   // không in e.message/URL để tránh lộ token
    await sleep(2000 * (k + 1));
  }
  throw err;
}

/* ---------- main ---------- */
function arg(name) { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : undefined; }
async function main() {
  const mode = arg('mode');
  if (mode !== 'pre' && mode !== 'result') throw new Error('Dùng: --mode pre|result');
  const dry = process.env.DRY_RUN === '1' || process.argv.includes('--dry-run');
  const nowIso = arg('now') || process.env.NOW, simulated = !!nowIso;
  const nowS = nowIso ? Math.floor(Date.parse(nowIso) / 1000) : Math.floor(Date.now() / 1000);
  if (!isFinite(nowS)) throw new Error('NOW không hợp lệ');
  if (mode === 'pre' && !simulated && process.env.FORCE !== '1' && !process.argv.includes('--force')) {
    const h = vn(nowS).getUTCHours();
    if (h >= 21 || h < 12) { console.log('Đã quá 21:00 giờ VN (hoặc ngoài khung 12:00–21:00) – bỏ qua bài "trước phiên" vì không còn ý nghĩa. Dùng FORCE=1 để đăng vẫn.'); return; }
  }
  const app = loadApp(), src = await pickSource();
  console.log('Nguồn dữ liệu: ' + src.label + (src.id === 'spot' ? ' (giá Spot, gần như trùng Futures nhưng có thể lệch nhẹ so với app)' : ''));
  const D = await loadData(src, nowS);
  const text = mode === 'pre' ? buildPre(app, D, nowS) : buildResult(app, D, nowS);
  console.log('---- ' + (dry ? 'DRY RUN, không gửi' : 'nội dung bài') + ' (' + text.length + ' ký tự) ----\n' + text + '\n----');
  if (text.length > 900) throw new Error('Bài quá dài (' + text.length + ' ký tự)');
  if (dry) return;
  const id = await sendTelegram(text);
  console.log('Đã đăng lên kênh, message_id=' + id);
}
module.exports = { loadApp, pickSource, loadData, simulate, orbParams, buildPre, buildResult, getJ, kmap, COINS };
if (require.main === module) main().catch(e => { console.error('LỖI: ' + (e && e.message || e)); process.exit(1); });
