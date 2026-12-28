/**
 * DN 幣池「結構性」審計（每月）—— 只看上市狀態 / 市值 / 流動性 / 歷史長度，NOT 回測績效。
 *   加入候選：CoinGecko 市值前段(排除穩定幣/包裝幣/交易所幣/代幣化美股) + OKX 有 -USDT-SWAP + 4H 歷史≥6月 + 不在池內
 *   移除候選：現有 49 幣 OKX swap 已下架(硬) 或 swap 24h 周轉過低(軟提示，附市值排名脈絡)
 * 只產 universe_audit.json + log，**不**改 bot_donchian.js 的 FALLBACK_SYMBOLS（加入須人工確認結構性、非炒作）。
 * 市值用 CoinGecko 公開免金鑰 API；流動性/下架用 OKX（DN 實際在 swap 上交易）。
 */
import { readFileSync, writeFileSync } from "fs";
const OKX="https://www.okx.com", CG="https://api.coingecko.com/api/v3";
const MCAP_TOP=80;           // 市值前 N 才算「結構性大市值」加入候選
const MIN_HISTORY_BARS=1080; // 4H ≈ 6 個月
const SWAP_TURNOVER_FLOOR=1e6;   // 移除軟提示下限（真的快乾才點名） // swap 24h 周轉(USD)軟下限：低於此→流動性轉弱提示
const ADD_LIMIT=15;
const ADD_SWAP_FLOOR=5e6;        // 加入候選須 swap 周轉≥此（交易得動）
// 排除：穩定幣 / 包裝幣·LST / 交易所幣（結構代理噪音；人工要加這些再說）
const EXCLUDE=new Set("USDT USDC DAI TUSD FDUSD PYUSD USDS USD1 USDF USDD BFUSD USDGO USDE FRAX LUSD GUSD EURC EURT RLUSD OUSD USDO USD0 WBTC WETH STETH WBETH WEETH RETH CBETH WSTETH WBT LEO OKB BGB CRO HT HTX GT KCS BNB SKY".split(/\s+/));
const EXCL_RE=/(USD|EUR|^W[BE]TH?$|BULL|BEAR|[0-9]+L$|[0-9]+S$)/i; // 穩定/包裝/槓桿代幣
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function getJSON(url){ for(let t=0;t<4;t++){ try{ const r=await fetch(url); const j=await r.json(); if(j && (j.code==='0'||Array.isArray(j))) return j.code==='0'?j.data:j; }catch(e){} await sleep(500);} return null; }

function loadUniverse(){
  const s=readFileSync(new URL('./bot_donchian.js',import.meta.url),'utf8');
  const m=s.match(/FALLBACK_SYMBOLS\s*=\s*\[([\s\S]*?)\]/);
  return m[1].match(/['"][^'"]+['"]/g).map(x=>x.replace(/['"]/g,''));
}
const base=s=>s.replace('USDT','');
async function historyBars(inst){
  let d=await getJSON(`${OKX}/api/v5/market/candles?instId=${inst}&bar=4H&limit=300`); if(!d) return 0;
  let n=d.length,oldest=d[d.length-1][0],loops=0;
  while(loops<13){ const h=await getJSON(`${OKX}/api/v5/market/history-candles?instId=${inst}&bar=4H&limit=100&after=${oldest}`); if(!h||!h.length)break; n+=h.length; oldest=h[h.length-1][0]; loops++; if(n>MIN_HISTORY_BARS+50)break; await sleep(60);} return n;
}

const universe=loadUniverse(), uniSet=new Set(universe.map(base));

// OKX swap：在架集合 + USD 周轉(last*volCcy24h)
const sw=await getJSON(`${OKX}/api/v5/market/tickers?instType=SWAP`);
const swap={}; // base -> {usd}
for(const t of sw){ if(!t.instId.endsWith('-USDT-SWAP'))continue; const b=t.instId.replace('-USDT-SWAP',''); swap[b]={usd:(+t.volCcy24h)*(+t.last), inst:t.instId}; }

// CoinGecko 市值前 100
const cg=await getJSON(`${CG}/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=100&page=1`);
const mcapRank={}; if(cg) cg.forEach((c,i)=>{ const s=c.symbol.toUpperCase(); if(!(s in mcapRank)) mcapRank[s]=i+1; });

// REMOVE 候選
const removeCands=[];
for(const sym of universe){ const b=base(sym); const s=swap[b];
  if(!s){ removeCands.push({sym,severity:'硬',reason:'OKX 無 -USDT-SWAP（疑下架/改名）'}); continue; }
  if(s.usd<SWAP_TURNOVER_FLOOR){ removeCands.push({sym,severity:'軟',reason:`swap 24h 周轉 $${(s.usd/1e6).toFixed(1)}M < $${SWAP_TURNOVER_FLOOR/1e6}M`, mcapRank:mcapRank[b]??'>100'}); }
}

// ADD 候選：市值前 MCAP_TOP、非池內、非排除、OKX 有 swap、夠歷史
const addCands=[];
if(cg) for(let i=0;i<cg.length;i++){ const b=cg[i].symbol.toUpperCase(); const rank=i+1;
  if(rank>MCAP_TOP) break;
  if(uniSet.has(b)||EXCLUDE.has(b)||EXCL_RE.test(b)) continue;
  const s=swap[b]; if(!s||s.usd<ADD_SWAP_FLOOR) continue;   // OKX 沒 swap 或 perp 沒量→交易不動
  const bars=await historyBars(s.inst);
  addCands.push({sym:`${b}USDT`, mcapRank:rank, swapTurnoverM:+(s.usd/1e6).toFixed(0), historyBars:bars, qualifies:bars>=MIN_HISTORY_BARS, mcapUsdB:+(cg[i].market_cap/1e9).toFixed(1)});
}
const addQ=addCands.filter(a=>a.qualifies).slice(0,ADD_LIMIT);
const addShort=addCands.filter(a=>!a.qualifies);

const report={ generatedAt:new Date().toISOString(),
  criteria:{MCAP_TOP,MIN_HISTORY_BARS,SWAP_TURNOVER_FLOOR,note:'加入=CoinGecko市值前'+MCAP_TOP+'(排除穩定/包裝/交易所幣)+OKX有swap+4H歷史≥'+MIN_HISTORY_BARS+'根；移除=OKX swap下架或周轉過低。非回測績效。'},
  universeSize:universe.length, removeCandidates:removeCands, addCandidates:addQ,
  addShortHistory:addShort.map(a=>({sym:a.sym,mcapRank:a.mcapRank,historyBars:a.historyBars})) };
writeFileSync(new URL('./universe_audit.json',import.meta.url), JSON.stringify(report,null,2));

console.log(`\n===== DN 幣池結構性審計 ${report.generatedAt.slice(0,10)} =====`);
console.log(`現池 ${universe.length} 幣 | 加入=市值前${MCAP_TOP}+OKX有swap+歷史≥6月; 移除=下架/swap周轉<$${SWAP_TURNOVER_FLOOR/1e6}M`);
console.log(`\n[移除候選] ${removeCands.length}`);
removeCands.length?removeCands.forEach(r=>console.log(`  - ${r.sym} [${r.severity}]: ${r.reason}${r.mcapRank?` (市值#${r.mcapRank})`:''}`)):console.log('  (無 — 全部仍在架且達流動性下限 ✅)');
console.log(`\n[加入候選] ${addQ.length}（市值前${MCAP_TOP}、非池內、夠歷史）`);
addQ.length?addQ.forEach(a=>console.log(`  + ${a.sym}: 市值#${a.mcapRank} ($${a.mcapUsdB}B), swap周轉 $${a.swapTurnoverM}M, 歷史~${a.historyBars}根`)):console.log('  (無 — 市值前段的大幣你都已納入 ✅)');
if(addShort.length) console.log(`\n[歷史不足暫緩] ${addShort.map(a=>`${a.sym}(市值#${a.mcapRank},${a.historyBars}根)`).join(', ')}`);
console.log(`\n⚠️ 僅候選、供人工審核；不自動改 FALLBACK_SYMBOLS。市值用 symbol 比對可能有同名碰撞，加入前請人工確認。`);
