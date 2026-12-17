// 기상청 단기예보 중계 서버 (Cloudflare Worker)
// - 인증키는 Cloudflare의 비밀값 KMA_KEY 에만 두고, 앱에는 보내지 않음
// - 날씨 앱(아래 ALLOWED 주소)에서만 부를 수 있음
// - 사용: GET https://<worker 주소>/?lat=36.355&lon=127.344
// - 응답: { base, nx, ny, items: [{ t: 그 시각(ms), pop: 강수확률%, pcp: 1시간 강수량 mm 또는 null }] }

const ALLOWED = ["https://jjackma-dot.github.io"];
const API = "https://apis.data.go.kr/1360000/VilageFcstInfoService_2.0/getVilageFcst";
const HOUR = 3600000;
const KST = 9 * HOUR;

export default {
  async fetch(req, env, ctx) {
    const origin = req.headers.get("Origin") || "";
    const cors = { "Access-Control-Allow-Origin": ALLOWED.includes(origin) ? origin : ALLOWED[0], "Vary": "Origin" };
    const json = (body, status = 200, extra = {}) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...cors, ...extra } });

    if (req.method === "OPTIONS") return new Response(null, { headers: { ...cors, "Access-Control-Allow-Methods": "GET" } });
    if (req.method !== "GET") return json({ error: "method" }, 405);
    if (!env.KMA_KEY) return json({ error: "KMA_KEY 비밀값이 없어요" }, 500);

    const u = new URL(req.url);
    const lat = Number(u.searchParams.get("lat")), lon = Number(u.searchParams.get("lon"));
    if (!isFinite(lat) || !isFinite(lon) || lat < 32 || lat > 39.5 || lon < 123.5 || lon > 132) return json({ error: "한국 밖 위치" }, 400);

    const { nx, ny } = toGrid(lat, lon);
    const cache = caches.default;
    // 최근 발표분부터 두 번까지 시도 (발표 직후엔 자료가 아직 없을 수 있음)
    for (const base of baseTimes(Date.now())) {
      const key = new Request("https://kma-cache.invalid/" + nx + "/" + ny + "/" + base.date + base.time);
      const hit = await cache.match(key);
      if (hit) return json(await hit.json(), 200, { "X-Cache": "HIT" });

      const k = env.KMA_KEY.includes("%") ? env.KMA_KEY : encodeURIComponent(env.KMA_KEY);
      const url = API + "?serviceKey=" + k + "&pageNo=1&numOfRows=2000&dataType=JSON&base_date=" + base.date +
        "&base_time=" + base.time + "&nx=" + nx + "&ny=" + ny;
      let r;
      try { r = await fetch(url); } catch { return json({ error: "기상청 연결 실패" }, 502); }
      const text = await r.text();
      let body;
      try { body = JSON.parse(text); } catch { return json({ error: "기상청 응답 오류", detail: text.slice(0, 200) }, 502); }
      const head = body?.response?.header;
      if (head?.resultCode === "03") continue; // NO_DATA: 이전 발표분으로
      if (head?.resultCode !== "00") return json({ error: "기상청 오류", code: head?.resultCode, msg: head?.resultMsg }, 502);

      const out = { base: base.date + base.time, nx, ny, items: pick(body.response.body?.items?.item || []) };
      ctx.waitUntil(cache.put(key, new Response(JSON.stringify(out), { headers: { "Cache-Control": "max-age=1800" } })));
      return json(out);
    }
    return json({ error: "기상청 자료 없음" }, 502);
  },
};

// 시각별 강수확률(POP)과 1시간 강수량(PCP)만 추림
function pick(items) {
  const by = new Map();
  for (const it of items) {
    if (it.category !== "POP" && it.category !== "PCP") continue;
    const t = Date.UTC(+it.fcstDate.slice(0, 4), +it.fcstDate.slice(4, 6) - 1, +it.fcstDate.slice(6, 8), +it.fcstTime.slice(0, 2)) - KST;
    const row = by.get(t) || { t, pop: null, pcp: null };
    if (it.category === "POP") row.pop = Number(it.fcstValue);
    else row.pcp = pcp(it.fcstValue);
    by.set(t, row);
  }
  return [...by.values()].sort((a, b) => a.t - b.t);
}

// "강수없음" 0, "1mm 미만" 0.5, "6.0mm" 6, "30.0~50.0mm" 30, "50.0mm 이상" 50, 그 밖의 말(약한 비 등)은 null
function pcp(v) {
  const s = String(v).trim();
  if (s === "강수없음" || s === "0" || s === "-") return 0;
  if (s.includes("미만")) return 0.5;
  const m = s.match(/^(\d+(?:\.\d+)?)/);
  return m ? Number(m[1]) : null;
}

// 단기예보 발표 시각: 02, 05, 08, 11, 14, 17, 20, 23시 (발표 10분 뒤부터 조회)
function baseTimes(nowMs) {
  // 한국 시각을 UTC 필드로 읽는 시간축에서 계산
  const k = nowMs + KST - 10 * 60000;
  const dayStart = Math.floor(k / (24 * HOUR)) * 24 * HOUR;
  const h = Math.floor((k - dayStart) / HOUR);
  // 02시를 0번으로 3시간마다: 지금 이하인 가장 최근 발표 시각
  let latest = dayStart + 2 * HOUR + Math.floor((h - 2) / 3) * 3 * HOUR;
  const fmt = ms => {
    const d = new Date(ms);
    return {
      date: d.getUTCFullYear() + String(d.getUTCMonth() + 1).padStart(2, "0") + String(d.getUTCDate()).padStart(2, "0"),
      time: String(d.getUTCHours()).padStart(2, "0") + "00",
    };
  };
  return [fmt(latest), fmt(latest - 3 * HOUR)];
}

// 위경도 → 기상청 5km 격자 (람베르트 정각원추도법, 기상청 공개 변환식)
function toGrid(lat, lon) {
  const RE = 6371.00877 / 5.0, DEG = Math.PI / 180;
  const slat1 = 30 * DEG, slat2 = 60 * DEG, olon = 126 * DEG, olat = 38 * DEG;
  let sn = Math.tan(Math.PI * 0.25 + slat2 * 0.5) / Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sn = Math.log(Math.cos(slat1) / Math.cos(slat2)) / Math.log(sn);
  let sf = Math.tan(Math.PI * 0.25 + slat1 * 0.5);
  sf = Math.pow(sf, sn) * Math.cos(slat1) / sn;
  let ro = Math.tan(Math.PI * 0.25 + olat * 0.5);
  ro = RE * sf / Math.pow(ro, sn);
  let ra = Math.tan(Math.PI * 0.25 + lat * DEG * 0.5);
  ra = RE * sf / Math.pow(ra, sn);
  let theta = lon * DEG - olon;
  if (theta > Math.PI) theta -= 2 * Math.PI;
  if (theta < -Math.PI) theta += 2 * Math.PI;
  theta *= sn;
  return { nx: Math.floor(ra * Math.sin(theta) + 43 + 0.5), ny: Math.floor(ro - ra * Math.cos(theta) + 136 + 0.5) };
}

export { toGrid, baseTimes, pick, pcp };
