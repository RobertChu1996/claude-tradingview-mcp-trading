/**
 * Strategy DN: Donchian Breakout (4H)
 * 牛市（BTC > MA200日線）：4H收盤突破 N120根最高 → 做多，SL = N60根最低（上移）
 * 熊市（BTC < MA200日線）：4H收盤突破 N120根最低 → 做空，SL = N60根最高（下移）
 * N120=20天/N60=10天（4H等效日線）| 止盈 3:1 | 每15分鐘掃一次
 * 回測（18個月45幣雙向,含手續費）：20天突破 PF 1.48 / +$641，樣本內外皆正(1.44/1.56)；
 *   對比舊 30天 PF 1.27 且樣本內為負(0.91)——2026-09-24 由 30天→20天。
 */

import "dotenv/config";
import { readFileSync, writeFileSync, existsSync, appendFileSync } from "fs";
import crypto from "crypto";
import {
  POSITIONS_DN_FILE as POSITIONS_FILE,
  LOG_DN_FILE       as LOG_FILE,
  CSV_DN_FILE       as CSV_FILE,
  WATCHLIST_DN_FILE,
} from "./paths.js";

// ─── 策略參數 ─────────────────────────────────────────────────────────────────
const N_HIGH      = 120;   // 突破：前120根4H（= 20天）
const N_LOW       = 60;    // 止損：前60根4H（= 10天）
const TP_RATIO    = 2.0;   // 止盈比（2026-11-18 由 3.0→2.0：回測顯示 3:1 幾乎不觸發、近 TP 全期/樣本內外皆較優）
const BTC_MA_BARS = 200;   // BTC 趨勢過濾
const COOLDOWN_MS = 3 * 24 * 3600 * 1000; // 3天冷卻

const CONFIG = {
  paperTrading:    process.env.DONCHIAN_PAPER_TRADING !== "false",
  portfolioValue:  parseFloat(process.env.PORTFOLIO_VALUE_USD  || "1000"),
  maxTradeSizeUSD: parseFloat(process.env.MAX_TRADE_SIZE_USD   || "200"),
  riskPct:         parseFloat(process.env.RISK_PCT             || "0.01"),
  maxOpen:         parseInt  (process.env.DONCHIAN_MAX_OPEN    || "8"),
  dailyLossLimitPct: parseFloat(process.env.DAILY_LOSS_LIMIT_PCT || "0.05"),
  okx: {
    apiKey:     process.env.OKX_API_KEY,
    secretKey:  process.env.OKX_SECRET_KEY,
    passphrase: process.env.OKX_PASSPHRASE,
    baseUrl:    process.env.OKX_BASE_URL || "https://www.okx.com",
  },
};

// Issue 1: 資產家族（同家族最多1倉，避免相關性過高）
const MAX_PER_FAMILY = 1;
const ASSET_FAMILY_MAP = {
  "ETHUSDT":    "ETH", "ETHFIUSDT":  "ETH", "RETHUSDT":   "ETH",
  "STETHUSDT":  "ETH", "WETHUSDT":   "ETH", "CBETHUSDT":  "ETH", "WSTETHUSDT": "ETH",
  "BTCUSDT":    "BTC", "WBTCUSDT":   "BTC",
  "SOLUSDT":    "SOL", "MSOLUSDT":   "SOL", "JSOLUSDT":   "SOL",
  "BNBUSDT":    "BNB",
};
function getFamily(symbol) { return ASSET_FAMILY_MAP[symbol] || symbol; }

// ─── 幣種清單（動態讀取，每週由 optimize_dn.js 更新）─────────────────────────
const FALLBACK_SYMBOLS = [
  "BTCUSDT","ETHUSDT","BNBUSDT","SOLUSDT","XRPUSDT",
  "ADAUSDT","AVAXUSDT","DOGEUSDT","DOTUSDT","LINKUSDT",
  "LTCUSDT","NEARUSDT","UNIUSDT","AAVEUSDT","ATOMUSDT",
  "FILUSDT","ETCUSDT","XLMUSDT","ALGOUSDT",
  "CRVUSDT","INJUSDT","APTUSDT","ARBUSDT","OPUSDT",
  "LDOUSDT","SEIUSDT","SUIUSDT","TIAUSDT",
  "STXUSDT","ORDIUSDT","WLDUSDT","PENDLEUSDT",
  "FETUSDT","RENDERUSDT","JUPUSDT","ENAUSDT",
  "BCHUSDT","TRXUSDT","ICPUSDT","HBARUSDT",
  "ZECUSDT",
  // 2026-10-19 更新：移除 OKX 已下架的 RUNE/VET；補結構性大市值幣（OKX 有掛牌+歷史足，非回測選）
  "POLUSDT","ONDOUSDT","TAOUSDT","PYTHUSDT","ENSUSDT","IMXUSDT",
  // 2026-12-29：每月結構性審計淘汰 DYDX/GMX（OKX 永續 24h 周轉乾掉 <$1M + 掉出市值前 100，非回測績效）
  // 2026-12-29：審計加入候選，人工確認後納入結構性大市值幣（CoinGecko 市值前段 + OKX 現貨/永續+歷史足，非回測選）
  "HYPEUSDT","SHIBUSDT",

];

function loadSymbols() {
  if (existsSync(WATCHLIST_DN_FILE)) {
    try {
      const wl = JSON.parse(readFileSync(WATCHLIST_DN_FILE, "utf8"));
      if (Array.isArray(wl.symbols) && wl.symbols.length > 0) {
        log(`[DN] 動態清單 ${wl.symbols.length} 幣（更新於 ${wl.updatedAt?.slice(0,10)}）`);
        return wl.symbols;
      }
    } catch {}
  }
  log(`[DN] 使用靜態兜底清單 ${FALLBACK_SYMBOLS.length} 幣`);
  return FALLBACK_SYMBOLS;
}

const CSV_HEADERS = "Date,Time(UTC),Symbol,Side,Entry,Exit,PnL,Reason,Mode,OrderID,MarginPct";

// ─── 工具函式 ─────────────────────────────────────────────────────────────────
function loadPositions() {
  if (!existsSync(POSITIONS_FILE)) return { open: [], closed: [], cooldown: {} };
  try { return JSON.parse(readFileSync(POSITIONS_FILE, "utf8")); }
  catch { return { open: [], closed: [], cooldown: {} }; }
}
function savePositions(p) {
  // 只保留最近90天已平倉
  const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
  p.closed = (p.closed || []).filter(t => t.exitTime > cutoff);
  writeFileSync(POSITIONS_FILE, JSON.stringify(p, null, 2));
}

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  console.log(line);
  try { appendFileSync(LOG_FILE, line + "\n"); } catch {}
}

function initCsv() {
  if (!existsSync(CSV_FILE)) writeFileSync(CSV_FILE, CSV_HEADERS + "\n");
}
function appendCsv(pos, exitPrice, pnl, reason) {
  const d = new Date().toISOString();
  writeFileSync(CSV_FILE,
    `${d.slice(0,10)},${d.slice(11,19)},${pos.symbol},${pos.side ?? "long"},` +
    `${pos.entryPrice},${exitPrice?.toFixed(6) ?? ""},${pnl?.toFixed(2) ?? ""},` +
    `${reason},${CONFIG.paperTrading ? "PAPER" : "LIVE"},${pos.orderId},` +
    `${pos.marginPct != null ? (pos.marginPct*100).toFixed(2) : ""}\n`,
    { flag: "a" }
  );
}

// Issue 5: 今日已實現損失（讀 CSV）
function getTodayLoss() {
  const today = new Date().toISOString().slice(0, 10);
  try {
    if (!existsSync(CSV_FILE)) return 0;
    const lines = readFileSync(CSV_FILE, "utf8").trim().split("\n").slice(1);
    let loss = 0;
    for (const line of lines) {
      if (!line) continue;
      const parts = line.split(",");
      if (parts[0] !== today) continue;
      if (parts[7] === "開倉") continue; // Reason欄（index 7）
      const pnl = parseFloat(parts[6]);  // PnL欄（index 6）
      if (!isNaN(pnl) && pnl < 0) loss += Math.abs(pnl);
    }
    return loss;
  } catch { return 0; }
}

// Issue 2: 動態投資組合價值（Paper=初始+已實現PnL；Live=OKX帳戶淨值）
async function fetchPortfolioValue() {
  if (!CONFIG.paperTrading) {
    try {
      const r = await okxGet("/api/v5/account/balance");
      const totalEq = parseFloat(r.data?.[0]?.totalEq || 0);
      if (totalEq > 0) return totalEq;
    } catch {}
  }
  const pos = loadPositions();
  const closedPnl = (pos.closed || []).reduce((s, t) => s + (t.pnl || 0), 0);
  return CONFIG.portfolioValue + closedPnl;
}

// ─── 市場資料 ────────────────────────────────────────────────────────────────
function toOkxInstId(sym) {
  for (const q of ["USDT", "USDC", "BTC", "ETH"]) {
    if (sym.endsWith(q)) return `${sym.slice(0, -q.length)}-${q}`;
  }
  return sym;
}

const OKX_BAR = { "4h": "4H", "1d": "1D" };

async function fetchCandles(symbol, interval, limit) {
  const instId = toOkxInstId(symbol);
  const bar    = OKX_BAR[interval] || interval;
  const url    = `https://www.okx.com/api/v5/market/candles?instId=${instId}&bar=${bar}&limit=${Math.min(limit, 300)}`;
  const res    = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`OKX ${res.status}`);
  const data = await res.json();
  if (!data.data?.length) throw new Error(`OKX no data for ${symbol}`);
  // OKX 回傳最新在前，需反轉；欄位: [ts, o, h, l, c, vol, ...]
  return data.data.reverse().map(k => ({
    time: +k[0], open: +k[1], high: +k[2], low: +k[3], close: +k[4],
  }));
}

// BTC MA200 用日線
function fetchDailyCandles(symbol, limit = 260) {
  return fetchCandles(symbol, "1d", limit);
}

// 信號/止損用 4H
function fetch4HCandles(symbol, limit) {
  return fetchCandles(symbol, "4h", limit);
}

// 排除當前未收盤的 4H K棒
function completed4H(candles) {
  const h4ms = 4 * 3600 * 1000;
  const curBarOpen = Math.floor(Date.now() / h4ms) * h4ms;
  return candles.filter(c => c.time < curBarOpen);
}

// 排除今日未收盤日線（BTC MA200 用）
function completedDaily(candles) {
  const todayOpen = new Date().setUTCHours(0, 0, 0, 0);
  return candles.filter(c => c.time < todayOpen);
}

// ─── 指標計算 ─────────────────────────────────────────────────────────────────
function rollingHigh(candles, n) {
  return Math.max(...candles.slice(-n).map(c => c.high));
}
function rollingLow(candles, n) {
  return Math.min(...candles.slice(-n).map(c => c.low));
}
function sma(closes, n) {
  const sl = closes.slice(-n);
  return sl.reduce((a, b) => a + b, 0) / sl.length;
}

// ─── BTC 趨勢過濾（日線 MA200）───────────────────────────────────────────────
async function isBtcBull() {
  try {
    const c = completedDaily(await fetchDailyCandles("BTCUSDT", BTC_MA_BARS + 5));
    if (c.length < BTC_MA_BARS) return true;
    const ma = sma(c.map(x => x.close), BTC_MA_BARS);
    return c[c.length - 1].close >= ma;
  } catch { return true; }
}

// ─── 進場信號（4H）───────────────────────────────────────────────────────────
async function checkLongSignal(symbol) {
  const raw = await fetch4HCandles(symbol, N_HIGH + N_LOW + 10);
  const c   = completed4H(raw);
  if (c.length < N_HIGH + N_LOW) return null;

  const last     = c[c.length - 1];
  const prev     = c.slice(0, -1);
  const prevHigh = rollingHigh(prev.slice(-N_HIGH), N_HIGH);
  const curLow   = rollingLow(c.slice(-N_LOW), N_LOW);

  if (last.close <= prevHigh) return null;

  const entry = last.close;
  const sl    = curLow;
  const slPct = (entry - sl) / entry;

  if (sl >= entry) return null;
  if (slPct < 0.003 || slPct > 0.25) return null;

  const tp = entry + (entry - sl) * TP_RATIO;
  const marginPct = (entry - prevHigh) / entry;   // 突破幅度：收盤超出軌道多少（埋點，不影響交易）
  return { side: "long", entry, sl, tp, slPct, level: prevHigh, marginPct, candle: last };
}

async function checkShortSignal(symbol) {
  const raw = await fetch4HCandles(symbol, N_HIGH + N_LOW + 10);
  const c   = completed4H(raw);
  if (c.length < N_HIGH + N_LOW) return null;

  const last    = c[c.length - 1];
  const prev    = c.slice(0, -1);
  const prevLow = rollingLow(prev.slice(-N_HIGH), N_HIGH);
  const curHigh = rollingHigh(c.slice(-N_LOW), N_LOW);

  if (last.close >= prevLow) return null;

  const entry = last.close;
  const sl    = curHigh;
  const slPct = (sl - entry) / entry;

  if (sl <= entry) return null;
  if (slPct < 0.003 || slPct > 0.25) return null;

  const tp = entry - (sl - entry) * TP_RATIO;
  if (tp <= 0) return null;
  const marginPct = (prevLow - entry) / entry;    // 突破幅度：收盤低於軌道多少（埋點，不影響交易）
  return { side: "short", entry, sl, tp, slPct, level: prevLow, marginPct, candle: last };
}

// ─── 追蹤止損更新（4H）───────────────────────────────────────────────────────
async function calcNewLongSL(symbol, currentSL) {
  try {
    const raw = await fetch4HCandles(symbol, N_LOW + 5);
    const c   = completed4H(raw);
    if (c.length < N_LOW) return currentSL;
    const newSL = rollingLow(c.slice(-N_LOW), N_LOW);
    return newSL > currentSL ? newSL : currentSL;
  } catch { return currentSL; }
}

async function calcNewShortSL(symbol, currentSL) {
  try {
    const raw = await fetch4HCandles(symbol, N_LOW + 5);
    const c   = completed4H(raw);
    if (c.length < N_LOW) return currentSL;
    const newSL = rollingHigh(c.slice(-N_LOW), N_LOW);
    return newSL < currentSL ? newSL : currentSL;
  } catch { return currentSL; }
}

// ─── OKX API ──────────────────────────────────────────────────────────────────
function sign(ts, method, path, body = "") {
  return crypto.createHmac("sha256", CONFIG.okx.secretKey)
    .update(`${ts}${method}${path}${body}`).digest("base64");
}
async function okxPost(path, bodyObj) {
  const ts   = new Date().toISOString();
  const body = JSON.stringify(bodyObj);
  const res  = await fetch(`${CONFIG.okx.baseUrl}${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(15000),
    headers: {
      "Content-Type": "application/json",
      "OK-ACCESS-KEY":        CONFIG.okx.apiKey,
      "OK-ACCESS-SIGN":       sign(ts, "POST", path, body),
      "OK-ACCESS-TIMESTAMP":  ts,
      "OK-ACCESS-PASSPHRASE": CONFIG.okx.passphrase,
    },
    body,
  });
  return res.json();
}
async function okxGet(path) {
  const ts  = new Date().toISOString();
  const res = await fetch(`${CONFIG.okx.baseUrl}${path}`, {
    signal: AbortSignal.timeout(15000),
    headers: {
      "OK-ACCESS-KEY":        CONFIG.okx.apiKey,
      "OK-ACCESS-SIGN":       sign(ts, "GET", path),
      "OK-ACCESS-TIMESTAMP":  ts,
      "OK-ACCESS-PASSPHRASE": CONFIG.okx.passphrase,
    },
  });
  return res.json();
}

// OKX 錯誤詳情：頂層 msg 常為空，真正原因在 data[0].sCode/sMsg
function okxErr(res) {
  const d = res?.data?.[0];
  let s = `code=${res?.code ?? "?"} msg="${res?.msg ?? ""}"`;
  if (d?.sCode) s += ` sCode=${d.sCode} sMsg="${d.sMsg ?? ""}"`;
  return s;
}

const _specCache = {};
async function fetchSpec(instId) {
  if (_specCache[instId]) return _specCache[instId];
  const d    = await okxGet(`/api/v5/public/instruments?instType=SWAP&instId=${instId}`);
  const inst = d.data?.[0];
  if (!inst) throw new Error(`找不到合約: ${instId}`);
  const spec = { ctVal: +inst.ctVal, minSz: +inst.minSz, lotSz: +inst.lotSz };
  _specCache[instId] = spec;
  return spec;
}
function floorLot(v, lotSz) {
  const f = Math.pow(10, Math.round(-Math.log10(lotSz)));
  return Math.floor(v * f) / f;
}

// ─── 下單：市場進場 + OCO（SL + TP）─────────────────────────────────────────
async function placeEntry(symbol, sig, portfolioValue) {
  const instId  = symbol.replace("USDT", "-USDT-SWAP");
  const spec    = await fetchSpec(instId);
  const riskUSD = portfolioValue * CONFIG.riskPct;
  const rawSz   = riskUSD / sig.slPct / sig.entry / spec.ctVal;
  const sz      = String(floorLot(Math.min(rawSz, CONFIG.maxTradeSizeUSD / sig.entry / spec.ctVal), spec.lotSz));

  if (+sz < spec.minSz) throw new Error(`倉位太小 ${sz} < ${spec.minSz}`);

  const isShort   = sig.side === "short";
  const entrySide = isShort ? "sell" : "buy";
  const exitSide  = isShort ? "buy"  : "sell";
  const posSide   = isShort ? "short" : "long";

  // 1. 市場進場
  const entryRes = await okxPost("/api/v5/trade/order", {
    instId, tdMode: "isolated", side: entrySide, posSide,
    ordType: "market", sz,
  });
  if (entryRes.code !== "0") throw new Error(`進場失敗: ${okxErr(entryRes)}`);
  const orderId = entryRes.data?.[0]?.ordId;

  // 1b. 回讀實際成交均價（市價單 avgPx）：OKX 可能略有延遲，短暫重試幾次。
  //     僅用於「誠實記錄進場價 + 滑價」；SL/TP/張數仍沿用訊號價(sig)，不在此處重算風控。
  let fillPx = null;
  if (orderId) {
    for (let i = 0; i < 4; i++) {
      try {
        const od = await okxGet(`/api/v5/trade/order?instId=${instId}&ordId=${orderId}`);
        const o  = od.data?.[0];
        const ap = parseFloat(o?.avgPx);
        if (o?.state === "filled" && ap > 0) { fillPx = ap; break; }
      } catch (_) { /* 容忍暫時性查詢失敗，續試 */ }
      await new Promise(r => setTimeout(r, 250));
    }
  }
  if (fillPx) {
    const slipPct = (fillPx - sig.entry) / sig.entry * 100;   // 空單成交低於訊號=負;多單高於訊號=正
    const adverse = isShort ? fillPx < sig.entry : fillPx > sig.entry;
    log(`[DN][FILL] ${symbol}(${sig.side}) 訊號價 $${sig.entry.toFixed(6)} → 實際成交 $${fillPx.toFixed(6)} | 滑價 ${slipPct >= 0 ? "+" : ""}${slipPct.toFixed(2)}%${adverse ? " ⚠️不利" : ""}`);
  } else {
    log(`⚠️ [DN][FILL] ${symbol} 無法回讀成交均價，進場價暫記訊號價 $${sig.entry.toFixed(6)}`);
  }

  // 2. OCO（止損 + 止盈）── 仍以訊號價算出的 sig.sl/sig.tp 掛單（真實成交價重算風控待議）
  const ocoRes = await okxPost("/api/v5/trade/order-algo", {
    instId, tdMode: "isolated", side: exitSide, posSide,
    ordType: "oco", sz,
    slTriggerPx: sig.sl.toFixed(8), slOrdPx: "-1", slTriggerPxType: "last",
    tpTriggerPx: sig.tp.toFixed(8), tpOrdPx: "-1", tpTriggerPxType: "last",
  });
  if (ocoRes.code !== "0") throw new Error(`OCO失敗: ${okxErr(ocoRes)}`);
  const algoId = ocoRes.data?.[0]?.algoId;

  return { orderId, algoId, entryPx: fillPx, sz: +sz * spec.ctVal * (fillPx || sig.entry) };
}

// 更新追蹤止損：優先用 amend-algos 原子改 SL 觸發價（最穩）；失敗才退回「查實際持倉→取消→重掛」
//   舊版單純 cancel+重掛，遇到 stale algoId / 張數對不上就整個失敗，導致停損從沒真正上移（幽靈鎖利）。
async function updateOCO(pos, newSL, newTp = null) {
  const instId   = pos.symbol.replace("USDT", "-USDT-SWAP");
  const isShort  = pos.side === "short";
  const posSide  = isShort ? "short" : "long";
  const exitSide = isShort ? "buy" : "sell";

  // 1) 優先：amend-algos 只改 SL 觸發價（原子、不動 TP、algoId 不變）
  //    若有帶 newTp（要同時改止盈），跳過此捷徑，直接走取消+重掛，確保 TP 一併更新
  if (pos.algoId && newTp == null) {
    const amend = await okxPost("/api/v5/trade/amend-algos", {
      instId, algoId: pos.algoId,
      newSlTriggerPx: newSL.toFixed(8), newSlTriggerPxType: "last",
    });
    if (amend.code === "0") { log(`[DN] amend 停損 ${pos.symbol} → $${newSL.toFixed(6)}`); return pos.algoId; }
    log(`⚠️ amend-algos 失敗 ${pos.symbol}: ${okxErr(amend)} → 改走 取消+重掛`);
  }

  // 2) fallback：以 OKX「實際持倉張數」+「實際 pending OCO」重建，避免 stale algoId / 張數不符
  const spec = await fetchSpec(instId);
  const [posRes, algoPend] = await Promise.all([
    okxGet(`/api/v5/account/positions?instType=SWAP&instId=${instId}`),
    okxGet(`/api/v5/trade/orders-algo-pending?instType=SWAP&instId=${instId}&ordType=oco`),
  ]);
  const livePos = (posRes.data || []).find(p => parseFloat(p.pos) !== 0);
  if (!livePos) { log(`⚠️ ${pos.symbol} OKX 無實際持倉，略過更新停損`); return pos.algoId; }
  const sz = String(floorLot(Math.abs(parseFloat(livePos.pos)), spec.lotSz));  // pos 已是張數

  const toCancel = (algoPend.data || []).map(a => ({ algoId: a.algoId, instId }));
  if (toCancel.length) {
    const cancel = await okxPost("/api/v5/trade/cancel-algos", toCancel);
    if (cancel.code !== "0") log(`⚠️  取消舊OCO失敗 ${pos.symbol}: ${okxErr(cancel)}`);
  }

  const ocoRes = await okxPost("/api/v5/trade/order-algo", {
    instId, tdMode: "isolated", side: exitSide, posSide,
    ordType: "oco", sz,
    slTriggerPx: newSL.toFixed(8), slOrdPx: "-1", slTriggerPxType: "last",
    tpTriggerPx: (newTp ?? pos.tp).toFixed(8), tpOrdPx: "-1", tpTriggerPxType: "last",
  });
  if (ocoRes.code !== "0") throw new Error(`新OCO失敗: ${okxErr(ocoRes)}`);
  return ocoRes.data?.[0]?.algoId;
}

// 檢查 OCO 狀態
async function checkAlgoStatus(algoId, instId) {
  const res = await okxGet(`/api/v5/trade/order-algo?ordType=oco&algoId=${algoId}&instId=${instId}`);
  return res.data?.[0]?.state; // "live" | "effective" | "filled" | "cancelled" | "stopped"
}

// ─── Paper Trading 出場模擬（4H）────────────────────────────────────────────
// Issue 3: 同根K棒同時觸SL和TP時，按K棒方向決定先後順序
//   上漲棒（close>open）→ 多: TP先; 空: SL先
//   下跌棒（close<open）→ 多: SL先; 空: TP先
async function checkPaperExit(pos) {
  try {
    const raw  = await fetch4HCandles(pos.symbol, 5);
    const c    = completed4H(raw);
    if (!c.length) return null;
    const last    = c[c.length - 1];
    const isShort = pos.side === "short";

    const slHit = isShort ? last.high >= pos.currentSL : last.low  <= pos.currentSL;
    const tpHit = isShort ? last.low  <= pos.tp        : last.high >= pos.tp;

    if (slHit && tpHit) {
      const isUpBar = last.close > last.open;
      const tpFirst = isShort ? !isUpBar : isUpBar;
      return tpFirst
        ? { reason: "止盈", price: pos.tp }
        : { reason: "止損", price: pos.currentSL };
    }
    if (slHit) return { reason: "止損", price: pos.currentSL };
    if (tpHit) return { reason: "止盈", price: pos.tp };
    return null;
  } catch { return null; }
}

// ─── 主流程 ───────────────────────────────────────────────────────────────────
async function run() {
  initCsv();
  const positions = loadPositions();
  if (!positions.cooldown) positions.cooldown = {};

  const now       = Date.now();
  const longOpen  = positions.open.filter(p => p.side !== "short").length;
  const shortOpen = positions.open.filter(p => p.side === "short").length;

  // Issue 2: 動態資產規模
  const portfolioValue = await fetchPortfolioValue();
  log(`[DN] 開始 | 模式:${CONFIG.paperTrading?"PAPER":"LIVE"} | 開倉:${positions.open.length}/${CONFIG.maxOpen}(多${longOpen}/空${shortOpen}) | 資產:$${portfolioValue.toFixed(2)}`);

  // Paper→Live 防衛
  if (!CONFIG.paperTrading) {
    const paperOpen = positions.open.filter(p => p.orderId?.startsWith("DONCHIAN-PAPER-"));
    if (paperOpen.length > 0) {
      log(`⚠️ 偵測到 PAPER→LIVE 切換，清除 ${paperOpen.length} 筆模擬倉位，本輪跳過`);
      positions.open = positions.open.filter(p => !p.orderId?.startsWith("DONCHIAN-PAPER-"));
      savePositions(positions);
      return;
    }
  }

  // ── Reconcile（Live）：清幽靈持倉 + 清孤兒 OCO 委託 ──────────────────────────
  //   (1) 狀態檔有、OKX 無 → 幽靈倉，清掉（否則「滿倉跳過」卡死）。
  //   (2) OKX 有 pending OCO、卻無對應持倉 → 孤兒委託（舊倉平掉後殘留），取消掉，
  //       否則之後在同幣開新倉時可能誤觸孤兒止損、在錯價位平倉。
  //   每輪都跑（孤兒委託在狀態檔有倉時也可能存在）；僅在查詢成功時動作，避免誤刪真倉。
  if (!CONFIG.paperTrading) {
    try {
      const [posRes, algoRes] = await Promise.all([
        okxGet("/api/v5/account/positions?instType=SWAP"),
        okxGet("/api/v5/trade/orders-algo-pending?instType=SWAP&ordType=oco"),
      ]);
      if (!posRes.data) throw new Error(`持倉查詢回應異常: ${okxErr(posRes)}`);
      const realInst = new Set((posRes.data || []).filter(p => Math.abs(parseFloat(p.pos) || 0) > 0).map(p => p.instId));
      const stateInst = new Set(positions.open.map(p => p.symbol.replace("USDT", "-USDT-SWAP")));

      // (1) 已從 OKX 消失的倉：先去歷史補記實際平倉損益（否則統計漏記），再移除
      const phantom = positions.open.filter(p => !realInst.has(p.symbol.replace("USDT", "-USDT-SWAP")));
      if (phantom.length > 0) {
        log(`[DN][reconcile] OKX 實際持倉 ${realInst.size} 筆｜狀態檔 ${positions.open.length} 筆 → 處理 ${phantom.length} 筆已消失倉: ${phantom.map(p => p.symbol).join(", ")}`);
        for (const ph of phantom) {
          try {
            const instId = ph.symbol.replace("USDT", "-USDT-SWAP");
            const hist = await okxGet(`/api/v5/account/positions-history?instType=SWAP&instId=${instId}&limit=10`);
            // 配對本倉：平倉時間在進場後、開倉時間最接近 state 進場時間者
            const recs = (hist.data || []).filter(h => parseInt(h.uTime) >= (ph.entryTime || 0) - 60000);
            const rec = recs.sort((a, b) => Math.abs(parseInt(a.cTime) - (ph.entryTime || 0)) - Math.abs(parseInt(b.cTime) - (ph.entryTime || 0)))[0];
            if (rec) {
              const exitPx = parseFloat(rec.closeAvgPx) || null;
              const pnl    = parseFloat(rec.realizedPnl ?? rec.pnl) || 0;
              appendCsv(ph, exitPx, pnl, "軌道/止損平倉");
              positions.closed.push({ ...ph, exitTime: parseInt(rec.uTime) || now, exitPrice: exitPx, pnl });
              log(`[DN][reconcile] 補記平倉 ${ph.symbol}: 出場 $${exitPx} 已實現 $${pnl.toFixed(4)}`);
            } else {
              log(`[DN][reconcile] ${ph.symbol} 無可補記的歷史平倉（視為幽靈，不記）`);
            }
          } catch (e) { log(`⚠️ [DN][reconcile] 補記平倉失敗 ${ph.symbol}: ${e.message}`); }
          positions.cooldown[ph.symbol] = now;
        }
        const ghost = new Set(phantom);
        positions.open = positions.open.filter(p => !ghost.has(p));
        savePositions(positions);
      } else {
        log(`[DN][reconcile] 狀態與 OKX 一致（${positions.open.length} 筆）`);
      }

      // (2) 孤兒 OCO：pending 但無真實持倉、也不在狀態檔 → 取消（每次最多 10 筆，分批）
      const orphans = (algoRes.data || [])
        .filter(a => !realInst.has(a.instId) && !stateInst.has(a.instId))
        .map(a => ({ algoId: a.algoId, instId: a.instId }));
      if (orphans.length > 0) {
        const syms = [...new Set(orphans.map(o => o.instId))].join(", ");
        for (let i = 0; i < orphans.length; i += 10) {
          const batch = orphans.slice(i, i + 10);
          const c = await okxPost("/api/v5/trade/cancel-algos", batch);
          if (c.code !== "0") log(`⚠️ [DN][reconcile] 取消孤兒OCO失敗: ${okxErr(c)}`);
        }
        log(`[DN][reconcile] 取消 ${orphans.length} 筆孤兒OCO委託（無對應持倉）: ${syms}`);
      }
    } catch (e) { log(`⚠️ [DN][reconcile] 跳過（查詢失敗，不動倉）: ${e.message}`); }
  }

  // ── Step 1：檢查已關閉的倉位 ─────────────────────────────────────────────
  for (const pos of [...positions.open]) {
    if (CONFIG.paperTrading) {
      // Paper：模擬出場
      const exit = await checkPaperExit(pos);
      if (exit) {
        const sign = pos.side === "short" ? -1 : 1;
        const pnl  = sign * (exit.price - pos.entryPrice) * pos.quantity;
        log(`[DN][PAPER] 出場 ${pos.symbol}(${pos.side}) ${exit.reason} $${exit.price.toFixed(4)} PnL $${pnl.toFixed(2)}`);
        appendCsv(pos, exit.price, pnl, exit.reason);
        positions.closed.push({ ...pos, exitTime: now, exitPrice: exit.price, pnl });
        positions.cooldown[pos.symbol] = now;
        positions.open = positions.open.filter(p => p !== pos);
      }
    } else {
      // Live：查詢 OKX OCO 狀態
      try {
        const instId = pos.symbol.replace("USDT", "-USDT-SWAP");
        const state  = await checkAlgoStatus(pos.algoId, instId);
        if (state === "filled" || state === "cancelled" || state === "stopped") {
          log(`[DN] 出場確認 ${pos.symbol} (algoId ${pos.algoId}) state=${state}`);
          appendCsv(pos, null, null, state);
          positions.closed.push({ ...pos, exitTime: now, exitState: state });
          positions.cooldown[pos.symbol] = now;
          positions.open = positions.open.filter(p => p !== pos);
        }
      } catch(e) { log(`⚠️ 查詢OCO失敗 ${pos.symbol}: ${e.message}`); }
    }
  }

  // ── Step 1.5：一次性 TP 比例遷移（2026-11-18，3:1→2:1）────────────────────
  //   對既有倉重算 2:1 止盈，優先用 amend-algos 原子改 TP（保留 SL、algoId 不變、無空窗），
  //   失敗才退回 updateOCO 取消+重掛。以 tpRatioApplied 標記，每倉只做一次；失敗則下輪重試。
  if (!CONFIG.paperTrading) {
    let tpChanged = false;
    for (const pos of positions.open) {
      if (pos.tpRatioApplied === TP_RATIO) continue;
      const base = pos.signalEntry ?? pos.entryPrice;        // 用訊號價基準（與新倉 TP 算法一致）
      const risk = Math.abs(base - pos.initialSL);
      if (!(risk > 0)) { pos.tpRatioApplied = TP_RATIO; tpChanged = true; continue; }
      const newTp = pos.side === "short" ? base - risk * TP_RATIO : base + risk * TP_RATIO;
      if (!(newTp > 0)) { log(`⚠️ [DN][TP遷移] ${pos.symbol} 新TP<=0，略過`); continue; }
      try {
        const instId = pos.symbol.replace("USDT", "-USDT-SWAP");
        let ok = false;
        if (pos.algoId) {
          const amend = await okxPost("/api/v5/trade/amend-algos", {
            instId, algoId: pos.algoId,
            newTpTriggerPx: newTp.toFixed(8), newTpTriggerPxType: "last",
          });
          if (amend.code === "0") ok = true;
          else log(`⚠️ [DN][TP遷移] amend 失敗 ${pos.symbol}: ${okxErr(amend)} → 取消重掛`);
        }
        if (!ok) { pos.algoId = await updateOCO(pos, pos.currentSL, newTp); }
        log(`[DN][TP遷移] ${pos.symbol}(${pos.side}) TP $${pos.tp.toFixed(6)} → $${newTp.toFixed(6)} (${TP_RATIO}:1)`);
        pos.tp = newTp;
        pos.tpRatioApplied = TP_RATIO;
        tpChanged = true;
      } catch (e) { log(`⚠️ [DN][TP遷移] ${pos.symbol} 失敗，下輪重試: ${e.message}`); }
    }
    if (tpChanged) savePositions(positions);
  }

  // ── Step 2：更新追蹤止損 + 掃描信號（每15分鐘）────────────────────────────
  // Step 2a：更新追蹤止損
  for (const pos of positions.open) {
    try {
      const isShort = pos.side === "short";
      const newSL   = isShort
        ? await calcNewShortSL(pos.symbol, pos.currentSL)
        : await calcNewLongSL(pos.symbol, pos.currentSL);
      const moved = isShort ? newSL < pos.currentSL : newSL > pos.currentSL;
      if (moved) {
        log(`[DN] 追蹤止損移動 ${pos.symbol}(${pos.side}): $${pos.currentSL.toFixed(6)} → $${newSL.toFixed(6)}`);
        if (CONFIG.paperTrading) {
          pos.currentSL = newSL;
        } else {
          const newAlgoId = await updateOCO(pos, newSL);
          pos.currentSL = newSL;
          pos.algoId    = newAlgoId;
          log(`[DN] 新OCO algoId: ${newAlgoId}`);
        }
      }
    } catch(e) { log(`⚠️ 更新止損失敗 ${pos.symbol}: ${e.message}`); }
  }

  // Step 2b：掃描新信號
  if (positions.open.length >= CONFIG.maxOpen) {
    log(`[DN] 已滿倉 (${positions.open.length}/${CONFIG.maxOpen})，跳過掃描`);
    savePositions(positions);
    return;
  }

  // Issue 5: 每日虧損熔斷
  const todayLoss     = getTodayLoss();
  const dailyLossLimit = portfolioValue * CONFIG.dailyLossLimitPct;
  if (todayLoss >= dailyLossLimit) {
    log(`[DN] ⚠️ 每日虧損熔斷 $${todayLoss.toFixed(2)} >= 限額 $${dailyLossLimit.toFixed(2)}（${(CONFIG.dailyLossLimitPct*100).toFixed(0)}%），今日停止開倉`);
    savePositions(positions);
    return;
  }

  // BTC 趨勢判斷
  const bull = await isBtcBull();
  const direction = bull ? "long" : "short";
  const SYMBOLS = loadSymbols();
  log(`[DN] BTC ${bull ? "牛市→做多" : "熊市→做空"}，掃描 ${SYMBOLS.length} 幣種... 今日損失 $${todayLoss.toFixed(2)}/${dailyLossLimit.toFixed(2)}`);

  for (const symbol of SYMBOLS) {
    if (positions.open.length >= CONFIG.maxOpen) break;
    if (positions.open.some(p => p.symbol === symbol)) continue;

    const lastExit = positions.cooldown[symbol];
    if (lastExit && now - lastExit < COOLDOWN_MS) continue;

    // Issue 1: 資產家族相關性限制
    const family = getFamily(symbol);
    const familyCount = positions.open.filter(p => getFamily(p.symbol) === family).length;
    if (familyCount >= MAX_PER_FAMILY) continue;

    try {
      const sig = bull ? await checkLongSignal(symbol) : await checkShortSignal(symbol);
      if (!sig) continue;

      log(`[DN] 信號 ${symbol}(${sig.side}) | 突破 $${sig.level.toFixed(4)} | SL $${sig.sl.toFixed(4)} | TP $${sig.tp.toFixed(4)} | 止損% ${(sig.slPct*100).toFixed(2)}% | 幅度 ${(sig.marginPct*100).toFixed(2)}%`);

      // Issue 2: 使用動態資產規模計算倉位
      const riskUSD  = portfolioValue * CONFIG.riskPct;
      const quantity = Math.min(riskUSD / sig.slPct, CONFIG.maxTradeSizeUSD) / sig.entry;

      const pos = {
        symbol,
        side:       sig.side,
        entryPrice: sig.entry,
        initialSL:  sig.sl,
        currentSL:  sig.sl,
        tp:         sig.tp,
        quantity,
        entryTime:  now,
        tpRatioApplied: TP_RATIO,   // 標記此倉 TP 用的比例（遷移邏輯據此判斷是否需調整）
        marginPct:  sig.marginPct,  // 突破幅度埋點（2026-11-24）：驗證低幅度突破是否較差，不影響交易
      };

      if (CONFIG.paperTrading) {
        pos.orderId = `DONCHIAN-PAPER-${Date.now()}`;
        pos.algoId  = null;
        log(`[DN][PAPER] 開倉 ${symbol}(${sig.side}) | 進場 $${sig.entry.toFixed(4)} | SL $${sig.sl.toFixed(4)} | TP $${sig.tp.toFixed(4)}`);
      } else {
        const { orderId, algoId, entryPx, sz } = await placeEntry(symbol, sig, portfolioValue);
        pos.orderId   = orderId;
        pos.algoId    = algoId;
        pos.sizeUSD   = sz;
        if (entryPx) {
          pos.signalEntry = sig.entry;   // 保留訊號價供滑價稽核
          pos.entryPrice  = entryPx;     // 真實成交均價（誠實記錄；SL/TP/張數仍基於 signalEntry）
        }
        log(`[DN][LIVE] 開倉 ${symbol}(${sig.side}) | orderId ${orderId} | algoId ${algoId} | 進場 $${(entryPx ?? sig.entry).toFixed(6)}`);
      }

      appendCsv(pos, null, null, "開倉");
      positions.open.push(pos);

    } catch(e) {
      log(`⚠️ ${symbol} 處理失敗: ${e.message}`);
    }

    await new Promise(r => setTimeout(r, 200));
  }

  savePositions(positions);
  log(`[DN] 完成 | 開倉數: ${positions.open.length}`);
}

run().catch(e => console.error("[DN] 致命錯誤:", e.message));
