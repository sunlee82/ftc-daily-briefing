// ┌─────────────────────────────────────────────────────────────────────┐
// │  수집 단계 — 네이버 뉴스 검색(search.naver.com, where=news).          │
// │  기관(공정거래위원회) × 키워드 조합마다 최신순 검색 결과 1쪽을 읽어   │
// │  제목·요약(snippet)·원문 URL·매체·게시 시각("N시간 전")을 수집한다.   │
// │  키워드가 빈 문자열이면 기관명 단독으로 검색(=전체 동향).             │
// │  API 키 불필요 — ~/scripts/watch.py처럼 브라우저 UA로 페이지를 읽는다.│
// │                                                                     │
// │  2026-12-14 serper.dev에서 교체: 12/8부터 크레딧이 떨어져             │
// │  "Not enough credits"(400)로 뉴스가 0건이었다.                        │
// │  이전 serper 버전은 ~/ftc/collect.js.bak-1214에 있다.                 │
// └─────────────────────────────────────────────────────────────────────┘
"use strict";

const NAVER_SEARCH_URL = "https://search.naver.com/search.naver";
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36";
// 네이버는 빠르게 연달아 검색하면 403으로 잠깐 막는다(2026-12-14 시험 때 3개씩
// 300ms 간격으로 부르자 회사 축 대부분이 403). 하나씩 간격을 두고 부르고,
// 403·429가 나면 잠시 쉬었다 다시 시도한다. 32개 조합이 1분 남짓 걸린다.
const CONCURRENCY = 1;
const PAUSE_MS = 1500;
const RETRY_WAITS_MS = [5000, 15000, 30000];

// "16분 전"·"3시간 전"·"2일 전"·"2026.12.10."·ISO 일자 → 경과 분(minute). 정렬·창 필터용
function relMinutes(s) {
  if (!s) return Infinity;
  const str = String(s).trim();
  const dot = str.match(/^(\d{4})\.(\d{1,2})\.(\d{1,2})\.?$/);
  if (dot) {
    // 네이버 절대일자는 KST 자정 기준
    const t = Date.UTC(+dot[1], +dot[2] - 1, +dot[3]) - 9 * 3600 * 1000;
    return Math.max(0, (Date.now() - t) / 60000);
  }
  const abs = Date.parse(str);
  if (!isNaN(abs)) return Math.max(0, (Date.now() - abs) / 60000);
  const m = str.match(/(\d+)\s*(min|minute|hour|day|week|month|분|시간|일|주|개월|달)/i);
  if (m) {
    const n = Number(m[1]);
    const u = m[2].toLowerCase();
    if (/min|분/.test(u)) return n;
    if (/hour|시간/.test(u)) return n * 60;
    if (/day|일/.test(u)) return n * 60 * 24;
    if (/week|주/.test(u)) return n * 60 * 24 * 7;
    if (/month|개월|달/.test(u)) return n * 60 * 24 * 30;
  }
  return Infinity; // 파싱 불가 → 뒤로
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function kstDate(offsetDays = 0) {
  const d = new Date(Date.now() + 9 * 3600 * 1000 - offsetDays * 86400000);
  return `${d.getUTCFullYear()}.${String(d.getUTCMonth() + 1).padStart(2, "0")}.${String(d.getUTCDate()).padStart(2, "0")}`;
}

// 수집 창(시간) → 네이버 기간 필터. 24시간 이하는 "1일"(pd=4),
// 그 이상은 직접 입력(pd=3, ds~de 날짜 단위). 날짜 단위라 넉넉히 잡히므로
// 실제 창 밖 기사는 parse 뒤 게시 시각으로 한 번 더 거른다.
function periodParams(windowHours) {
  if (windowHours <= 24) return { pd: "4" };
  const days = Math.ceil(windowHours / 24);
  return { pd: "3", ds: kstDate(days), de: kstDate(0) };
}

function decode(s) {
  return String(s || "")
    .replace(/<[^>]+>/g, "")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
}

const TIME_RE = /^(\d+\s*(분|시간|일|주)\s*전|\d{4}\.\d{1,2}\.\d{1,2}\.?)$/;

// 검색 결과 HTML → 기사 목록. 클래스명은 난독화돼 자주 바뀌므로
// 비교적 안정적인 data-heatmap-target(.tit 제목 / .body 요약 / .prof 매체)을 기준으로 자른다.
function parse(html) {
  const titRe = /<a [^>]*href="([^"]+)"[^>]*data-heatmap-target="\.tit"[^>]*>([\s\S]*?)<\/a>/g;
  const hits = [];
  let m;
  while ((m = titRe.exec(html))) hits.push({ start: m.index, end: titRe.lastIndex, url: m[1], titleHtml: m[2] });
  const out = [];
  for (let i = 0; i < hits.length; i++) {
    const h = hits[i];
    const before = html.slice(i ? hits[i - 1].end : Math.max(0, h.start - 20000), h.start);
    const after = html.slice(h.end, i + 1 < hits.length ? hits[i + 1].start : h.end + 20000);

    // 제목: .tit 앵커 안 첫 span(뒤의 "새 창 열림" 안내 span 제외)
    const span = h.titleHtml.match(/<span[^>]*>([\s\S]*?)<\/span>/);
    const title = decode(span ? span[1] : h.titleHtml);
    if (!title) continue;

    const body = after.match(/data-heatmap-target="\.body"[^>]*>\s*<span[^>]*>([\s\S]*?)<\/span>/);
    let source = "";
    for (const p of before.matchAll(/data-heatmap-target="\.prof"[^>]*>([\s\S]*?)<\/a>/g)) {
      const t = decode(p[1]).replace(/새 창 열림/g, "").trim();
      if (t) source = t;
    }
    let published = "";
    for (const t of before.matchAll(/>([^<>]{2,20})</g)) {
      const v = t[1].trim();
      if (TIME_RE.test(v)) published = v;
    }
    out.push({
      title,
      url: decode(h.url),
      source: source || "네이버뉴스",
      published_at: published,
      snippet: body ? decode(body[1]) : "",
    });
  }
  return out;
}

// 조합 하나에 대한 네이버 뉴스 검색. keyword가 빈 문자열이면 기관명만으로 검색.
// excludeTerms(예: "-담합 -가맹점")가 있으면 쿼리 끝에 덧붙인다(네이버도 -단어 제외 연산자 지원).
async function fetchPair(agency, keyword, { num, windowHours, excludeTerms }) {
  const base = keyword ? `${agency} ${keyword}` : agency;
  const q = excludeTerms ? `${base} ${excludeTerms}` : base;
  const params = new URLSearchParams({ where: "news", query: q, sort: "1", ...periodParams(windowHours) });
  let res;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${NAVER_SEARCH_URL}?${params}`, {
      headers: { "User-Agent": UA, "Accept-Language": "ko-KR,ko;q=0.9" },
      signal: AbortSignal.timeout(25000),
    });
    if ((res.status === 403 || res.status === 429) && attempt < RETRY_WAITS_MS.length) {
      await sleep(RETRY_WAITS_MS[attempt]);
      continue;
    }
    break;
  }
  if (!res.ok) throw new Error(`naver ${res.status} (${q})`);
  const html = await res.text();
  const limitMin = windowHours * 60;
  return parse(html)
    .filter((n) => relMinutes(n.published_at) === Infinity || relMinutes(n.published_at) <= limitMin)
    .slice(0, num)
    .map((n) => ({
      competitor: agency,
      keyword: keyword || "전체동향",
      title: n.title,
      url: n.url,
      published_at: n.published_at, // "3시간 전" 등 네이버 원본 표기
      source: n.source,             // 매체명
      snippet: n.snippet,           // 요약 원재료
    }));
}

/**
 * 기관 × 키워드 조합을 네이버 뉴스에서 검색해 raw 항목 배열을 반환한다.
 * keywords에 빈 문자열("")이 포함되면 그 조합은 기관명 단독으로 검색한다.
 * opts.excludeKeywords가 있으면 검색어에서 해당 단어가 포함된 결과를 제외한다.
 * @returns {Array<{competitor,keyword,title,url,published_at,source,snippet}>}
 */
async function collect(competitors, keywords, opts = {}) {
  const excludeTerms = (opts.excludeKeywords || [])
    .map((k) => String(k).trim())
    .filter(Boolean)
    .map((k) => `-${k}`)
    .join(" ");
  const cfg = {
    num: Math.min(Number(opts.maxPerPair) || 10, 10), // 검색 결과 1쪽 = 10건
    windowHours: Number(opts.windowHours) || 24,
    excludeTerms,
  };

  const pairs = [];
  for (const c of competitors) for (const k of keywords) pairs.push([c, k]);

  // 조합별로 몇 개씩 나눠 호출 — 일부 실패해도 나머지는 진행(부분 성공)
  const settled = new Array(pairs.length);
  let next = 0;
  async function worker() {
    while (next < pairs.length) {
      const i = next++;
      try {
        settled[i] = { status: "fulfilled", value: await fetchPair(pairs[i][0], pairs[i][1], cfg) };
      } catch (e) {
        settled[i] = { status: "rejected", reason: e };
      }
      await sleep(PAUSE_MS);
    }
  }
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, pairs.length) }, worker));

  const raw = [];
  const errors = [];
  settled.forEach((r, i) => {
    if (r.status === "fulfilled") raw.push(...r.value);
    else errors.push(`${pairs[i][0]}/${pairs[i][1]}: ${r.reason.message}`);
  });

  // 전부 실패했다면 오류를 올려 UI에 표시
  if (raw.length === 0 && errors.length) {
    throw new Error("검색에 모두 실패했습니다 — " + errors[0]);
  }
  if (errors.length) console.warn("[collect] 일부 조합 실패:\n  " + errors.join("\n  "));
  return raw;
}

/** URL(우선) 또는 제목 기준 중복 제거 후 최신순 정렬 */
function dedupeAndSort(items) {
  const seen = new Set();
  const out = [];
  for (const it of items) {
    const key = (it.url || "").trim() || it.title.trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(it);
  }
  out.sort((a, b) => relMinutes(a.published_at) - relMinutes(b.published_at));
  return out;
}

module.exports = { collect, dedupeAndSort, parse };
